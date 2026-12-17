import { deflateSync, constants } from "node:zlib";
import { describe, expect, it } from "vitest";
import { decodePngToRgba } from "../lib/png-decode";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(name: string, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  const contents = Buffer.concat([Buffer.from(name), payload]);
  let crc = 0xffffffff;
  for (const byte of contents) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  const length = Buffer.alloc(4);
  length.writeUInt32BE(payload.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, contents, checksum]);
}

function header(width: number, height: number, type: number, depth = 8, interlace = 0): Buffer {
  const bytes = Buffer.alloc(13);
  bytes.writeUInt32BE(width, 0);
  bytes.writeUInt32BE(height, 4);
  bytes.set([depth, type, 0, 0, interlace], 8);
  return chunk("IHDR", bytes);
}

function png(ihdr: Buffer, compressed: Buffer, beforeData: Buffer[] = []) {
  const split = Math.floor(compressed.length / 2);
  return Buffer.concat([
    signature, ihdr, ...beforeData, chunk("IDAT", compressed.subarray(0, split)),
    chunk("IDAT", compressed.subarray(split)), chunk("IEND"),
  ]);
}

function encodedRows(source: Uint8Array, width: number, height: number, channels: number) {
  const stride = width * channels;
  const rows = Buffer.alloc(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    rows[y * (stride + 1)] = filter;
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const left = x >= channels ? source[i - channels] : 0;
      const above = y > 0 ? source[i - stride] : 0;
      const corner = y > 0 && x >= channels ? source[i - stride - channels] : 0;
      const predictors = [left, above, corner];
      const estimate = left + above - corner;
      predictors.sort((a, b) => Math.abs(a - estimate) - Math.abs(b - estimate));
      const prediction = [0, left, above, Math.floor((left + above) / 2), predictors[0]][filter];
      rows[y * (stride + 1) + x + 1] = source[i] - prediction;
    }
  }
  return rows;
}

describe("portable PNG decoding", () => {
  const width = 257;
  const height = 92;
  it.each([
    { type: 0, channels: 1, compression: { level: 0 }, block: 0 },
    { type: 2, channels: 3, compression: { strategy: constants.Z_FIXED }, block: 1 },
    { type: 6, channels: 4, compression: { level: 6 }, block: 2 },
  ])("decodes color type $type and actual DEFLATE block type $block with all filters", ({ type, channels, compression, block }) => {
    const source = Uint8Array.from({ length: width * height * channels }, (_, i) => {
      const row = Math.floor(i / (width * channels));
      return (i % 43) * (i % 7) + row * 2 + (row % 4) * 11;
    });
    const compressed = deflateSync(encodedRows(source, width, height, channels), compression);
    expect((compressed[2] >>> 1) & 3).toBe(block);
    const encoded = png(header(width, height, type), compressed, [chunk("tEXt", Buffer.from("Key\0Value"))]);
    // Non-zero byte offset also exercises the underlying typed-array view.
    const view = Buffer.concat([Buffer.alloc(5), encoded]).subarray(5);
    const decoded = decodePngToRgba(view);
    expect(decoded).toMatchObject({ width, height });
    const expected = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const start = i * channels;
      const r = source[start];
      expected.set([r, channels === 1 ? r : source[start + 1], channels === 1 ? r : source[start + 2],
        channels === 4 ? source[start + 3] : 255], i * 4);
    }
    expect(Buffer.from(decoded.rgba).equals(Buffer.from(expected))).toBe(true);
  });

  it("applies keyed transparency for grayscale and RGB", () => {
    const gray = png(header(2, 1, 0), deflateSync(Buffer.from([0, 17, 18])), [chunk("tRNS", Buffer.from([0, 17]))]);
    const rgb = png(header(2, 1, 2), deflateSync(Buffer.from([0, 1, 2, 3, 1, 3, 2])), [chunk("tRNS", Buffer.from([0, 1, 0, 2, 0, 3]))]);
    expect([...decodePngToRgba(gray).rgba]).toEqual([17, 17, 17, 0, 18, 18, 18, 255]);
    expect([...decodePngToRgba(rgb).rgba]).toEqual([1, 2, 3, 0, 1, 3, 2, 255]);
  });

  it("rejects malformed signatures, chunk bounds, CRC, zlib header and Adler checksum", () => {
    const ihdr = header(1, 1, 0);
    const compressed = deflateSync(Buffer.from([0, 42]));
    const encoded = png(ihdr, compressed);
    const corruptChunk = Buffer.from(encoded);
    corruptChunk[32] ^= 1;
    const invalidHeader = Buffer.from(compressed);
    invalidHeader[0] ^= 1;
    const invalidChecksum = Buffer.from(compressed);
    invalidChecksum[invalidChecksum.length - 1] ^= 1;
    expect(() => decodePngToRgba(encoded.subarray(1))).toThrow(/signature/);
    expect(() => decodePngToRgba(encoded.subarray(0, -1))).toThrow(/truncated chunk/);
    expect(() => decodePngToRgba(corruptChunk)).toThrow(/CRC/);
    expect(() => decodePngToRgba(png(ihdr, invalidHeader))).toThrow(/zlib header/);
    expect(() => decodePngToRgba(png(ihdr, invalidChecksum))).toThrow(/Adler-32/);
  });

  it("rejects corrupt or truncated DEFLATE blocks and unexpected inflated size", () => {
    const ihdr = header(1, 1, 0);
    const stored = deflateSync(Buffer.from([0, 42]), { level: 0 });
    const invalidLength = Buffer.from(stored);
    invalidLength[5] ^= 1;
    const truncated = Buffer.concat([stored.subarray(0, 7), stored.subarray(-4)]);
    expect(() => decodePngToRgba(png(ihdr, invalidLength))).toThrow(/stored block length/);
    expect(() => decodePngToRgba(png(ihdr, truncated))).toThrow(/truncated DEFLATE/);
    expect(() => decodePngToRgba(png(ihdr, deflateSync(Buffer.from([0]))))).toThrow(/does not match/);
    expect(() => decodePngToRgba(png(ihdr, deflateSync(Buffer.from([0, 0, 0]))))).toThrow(/exceeds/);
    expect(() => decodePngToRgba(png(ihdr, deflateSync(Buffer.from([5, 42]))))).toThrow(/scanline filter/);
  });

  it("rejects unsupported formats, oversized dimensions and unknown critical chunks", () => {
    const data = deflateSync(Buffer.from([0, 42]));
    expect(() => decodePngToRgba(png(header(1, 1, 3), data))).toThrow(/color type/);
    expect(() => decodePngToRgba(png(header(1, 1, 0, 16), data))).toThrow(/bit depth/);
    expect(() => decodePngToRgba(png(header(1, 1, 0, 8, 1), data))).toThrow(/interlaced/);
    expect(() => decodePngToRgba(png(header(4097, 1, 0), data))).toThrow(/dimensions/);
    expect(() => decodePngToRgba(png(header(0, 1, 0), data))).toThrow(/dimensions/);
    expect(() => decodePngToRgba(png(header(1, 1, 0), data, [chunk("ABCD")]))).toThrow(/critical chunk/);
  });
});
