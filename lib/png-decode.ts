const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_DIMENSION = 4096;
const ADLER_MODULUS = 65_521;

function malformed(reason: string): never {
  throw new Error(`Malformed PNG: ${reason}`);
}

function unsupported(reason: string): never {
  throw new Error(`Unsupported PNG: ${reason}`);
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  return crc;
});

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

class Bits {
  private position = 0;

  constructor(private readonly bytes: Uint8Array) {}

  read(count: number): number {
    if (this.position + count > this.bytes.length * 8) malformed("truncated DEFLATE stream");
    let result = 0;
    for (let shift = 0; shift < count; shift++, this.position++) {
      result |= ((this.bytes[Math.floor(this.position / 8)] >>> (this.position & 7)) & 1) << shift;
    }
    return result;
  }

  align() {
    this.position += (8 - (this.position & 7)) & 7;
  }

  get consumedBytes() {
    return Math.ceil(this.position / 8);
  }
}

interface Huffman {
  counts: Uint16Array;
  symbols: Uint16Array;
  maxBits: number;
}

function huffman(lengths: ArrayLike<number>, kind: "lengths" | "literal" | "distance"): Huffman {
  const counts = new Uint16Array(16);
  let maxBits = 0;
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const bits = lengths[symbol];
    if (bits > 0) {
      counts[bits]++;
      maxBits = Math.max(maxBits, bits);
    }
  }
  let available = 1;
  for (let bits = 1; bits <= maxBits; bits++) {
    available = available * 2 - counts[bits];
    if (available < 0) malformed("oversubscribed DEFLATE Huffman tree");
  }
  if (available && !(maxBits === 1 && kind !== "lengths") && !(maxBits === 0 && kind === "distance")) {
    malformed("incomplete DEFLATE Huffman tree");
  }
  const offsets = new Uint16Array(16);
  for (let bits = 1; bits < 15; bits++) offsets[bits + 1] = offsets[bits] + counts[bits];
  const symbols = new Uint16Array(lengths.length);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const bits = lengths[symbol];
    if (bits) symbols[offsets[bits]++] = symbol;
  }
  return { counts, symbols, maxBits };
}

function symbolAt(bits: Bits, tree: Huffman): number {
  let code = 0;
  let first = 0;
  let offset = 0;
  for (let size = 1; size <= tree.maxBits; size++) {
    code = code * 2 + bits.read(1);
    const count = tree.counts[size];
    if (code - first < count) return tree.symbols[offset + code - first];
    first = (first + count) * 2;
    offset += count;
  }
  return malformed("invalid DEFLATE Huffman code");
}

const FIXED_TREES = [
  huffman(Uint8Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8), "literal"),
  huffman(new Uint8Array(32).fill(5), "distance"),
] as const;
const LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];

function dynamicTrees(bits: Bits): readonly [Huffman, Huffman] {
  const literals = bits.read(5) + 257;
  const distances = bits.read(5) + 1;
  const codeCount = bits.read(4) + 4;
  if (literals > 286) malformed("invalid DEFLATE literal count");
  const codeLengths = new Uint8Array(19);
  for (let i = 0; i < codeCount; i++) codeLengths[LENGTH_ORDER[i]] = bits.read(3);
  const codes = huffman(codeLengths, "lengths");
  const lengths = new Uint8Array(literals + distances);
  let i = 0;
  while (i < lengths.length) {
    const code = symbolAt(bits, codes);
    if (code < 16) {
      lengths[i++] = code;
      continue;
    }
    if (code === 16 && i === 0) malformed("DEFLATE repeats a missing code length");
    const repeat = code === 16 ? 3 + bits.read(2) : code === 17 ? 3 + bits.read(3) : 11 + bits.read(7);
    if (i + repeat > lengths.length) malformed("DEFLATE code length repeat is out of bounds");
    if (code === 16) lengths.fill(lengths[i - 1], i, i + repeat);
    i += repeat;
  }
  if (!lengths[256]) malformed("DEFLATE is missing the end-of-block code");
  return [huffman(lengths.subarray(0, literals), "literal"), huffman(lengths.subarray(literals), "distance")];
}

function inflate(zlib: Uint8Array, size: number): Uint8Array {
  if (zlib.length < 6) malformed("truncated zlib stream");
  const [method, flags] = zlib;
  if ((method & 15) !== 8 || (method >>> 4) > 7 || ((method << 8) + flags) % 31 !== 0) {
    malformed("invalid zlib header");
  }
  if (flags & 32) malformed("zlib dictionaries are forbidden in PNG");
  const windowSize = 1 << ((method >>> 4) + 8);
  const compressed = zlib.subarray(2, zlib.length - 4);
  const bits = new Bits(compressed);
  const data = new Uint8Array(size);
  let offset = 0;
  let final: number;
  do {
    final = bits.read(1);
    const block = bits.read(2);
    if (block === 0) {
      bits.align();
      const length = bits.read(16);
      if ((length ^ 0xffff) !== bits.read(16)) malformed("invalid DEFLATE stored block length");
      if (offset + length > size) malformed("inflated data exceeds the PNG dimensions");
      for (let i = 0; i < length; i++) data[offset++] = bits.read(8);
      continue;
    }
    if (block === 3) malformed("reserved DEFLATE block type");
    const [literal, distance] = block === 1 ? FIXED_TREES : dynamicTrees(bits);
    while (true) {
      const code = symbolAt(bits, literal);
      if (code === 256) break;
      if (code < 256) {
        if (offset >= size) malformed("inflated data exceeds the PNG dimensions");
        data[offset++] = code;
        continue;
      }
      const lengthIndex = code - 257;
      if (lengthIndex >= LENGTH_BASE.length) malformed("reserved DEFLATE length code");
      const lengthBits = lengthIndex < 8 || lengthIndex === 28 ? 0 : (lengthIndex >>> 2) - 1;
      const length = LENGTH_BASE[lengthIndex] + bits.read(lengthBits);
      const distanceIndex = symbolAt(bits, distance);
      if (distanceIndex >= DISTANCE_BASE.length) malformed("reserved DEFLATE distance code");
      const distanceBits = distanceIndex < 4 ? 0 : (distanceIndex >>> 1) - 1;
      const back = DISTANCE_BASE[distanceIndex] + bits.read(distanceBits);
      if (back > offset || back > windowSize) malformed("DEFLATE distance is out of bounds");
      if (offset + length > size) malformed("inflated data exceeds the PNG dimensions");
      for (let i = 0; i < length; i++, offset++) data[offset] = data[offset - back];
    }
  } while (!final);

  if (offset !== size) malformed("inflated data does not match the PNG dimensions");
  if (bits.consumedBytes !== compressed.length) malformed("extra bytes after the DEFLATE stream");
  let a = 1;
  let b = 0;
  for (const byte of data) {
    a += byte;
    if (a >= ADLER_MODULUS) a -= ADLER_MODULUS;
    b += a;
    if (b >= ADLER_MODULUS) b -= ADLER_MODULUS;
  }
  const expected = new DataView(zlib.buffer, zlib.byteOffset, zlib.byteLength).getUint32(zlib.length - 4);
  if (b * 65_536 + a !== expected) malformed("zlib Adler-32 checksum mismatch");
  return data;
}

function paeth(left: number, up: number, corner: number): number {
  const estimate = left + up - corner;
  const dl = Math.abs(estimate - left);
  const du = Math.abs(estimate - up);
  const dc = Math.abs(estimate - corner);
  return dl <= du && dl <= dc ? left : du <= dc ? up : corner;
}

function toRgba(data: Uint8Array, width: number, height: number, channels: number, transparency?: number[]) {
  const rowBytes = width * channels;
  const rgba = new Uint8Array(width * height * 4);
  let src = 0;
  let dst = 0;
  for (let y = 0; y < height; y++) {
    const filter = data[src++];
    if (filter > 4) malformed(`invalid scanline filter ${filter}`);
    const previousRow = src - rowBytes - 1;
    for (let x = 0; x < rowBytes && filter !== 0; x++) {
      const left = x < channels ? 0 : data[src + x - channels];
      const up = y === 0 ? 0 : data[previousRow + x];
      const corner = y === 0 || x < channels ? 0 : data[previousRow + x - channels];
      switch (filter) {
        case 1: data[src + x] += left; break;
        case 2: data[src + x] += up; break;
        case 3: data[src + x] += (left + up) >>> 1; break;
        case 4: data[src + x] += paeth(left, up, corner); break;
      }
    }
    const rowEnd = src + rowBytes;
    while (src < rowEnd) {
      const r = data[src++];
      const g = channels === 1 ? r : data[src++];
      const b = channels === 1 ? r : data[src++];
      const transparent = transparency?.[0] === r &&
        (channels === 1 || (transparency[1] === g && transparency[2] === b));
      rgba[dst++] = r;
      rgba[dst++] = g;
      rgba[dst++] = b;
      rgba[dst++] = channels === 4 ? data[src++] : transparent ? 0 : 255;
    }
  }
  return rgba;
}

/** Decode a noninterlaced 8-bit grayscale, RGB or RGBA PNG using typed arrays only. */
export function decodePngToRgba(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (!SIGNATURE.every((byte, i) => bytes[i] === byte)) malformed("invalid signature");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: Uint8Array[] = [];
  let total = 0;
  let width = 0;
  let height = 0;
  let channels = 0;
  let dataEnded = false;
  let paletteSeen = false;
  let transparency: number[] | undefined;
  for (let offset = SIGNATURE.length; offset < bytes.length;) {
    if (bytes.length - offset < 12) malformed("truncated chunk");
    const length = view.getUint32(offset);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > bytes.length) malformed("truncated chunk payload");
    const name = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(name)) malformed("invalid chunk type");
    if (crc32(bytes, offset + 4, end) !== view.getUint32(end)) malformed(`${name} CRC mismatch`);
    if (offset === SIGNATURE.length && name !== "IHDR") malformed("IHDR must be the first chunk");
    if (name !== "IDAT" && chunks.length) dataEnded = true;
    switch (name) {
      case "IHDR": {
        if (width || length !== 13) malformed("invalid IHDR chunk");
        width = view.getUint32(start);
        height = view.getUint32(start + 4);
        if (!width || width > MAX_DIMENSION || !height || height > MAX_DIMENSION) {
          unsupported(`dimensions ${width}x${height} outside 1..4096`);
        }
        if (bytes[start + 8] !== 8) unsupported(`bit depth ${bytes[start + 8]}`);
        const type = bytes[start + 9];
        channels = type === 0 ? 1 : type === 2 ? 3 : type === 6 ? 4 : 0;
        if (!channels) unsupported(`color type ${type}`);
        if (bytes[start + 10] || bytes[start + 11]) unsupported("compression or filter method");
        if (bytes[start + 12]) unsupported("interlaced image");
        break;
      }
      case "PLTE":
        if (paletteSeen || transparency || dataEnded || channels === 1 || !length || length > 768 || length % 3) {
          malformed("invalid PLTE chunk");
        }
        paletteSeen = true;
        break;
      case "tRNS":
        if (transparency || dataEnded || channels === 4 || length !== channels * 2) malformed("invalid tRNS chunk");
        transparency = Array.from({ length: channels }, (_, i) => view.getUint16(start + i * 2));
        if (transparency.some((sample) => sample > 255)) malformed("tRNS sample exceeds the bit depth");
        break;
      case "IDAT":
        if (dataEnded) malformed("nonconsecutive IDAT chunks");
        chunks.push(bytes.subarray(start, end));
        total += length;
        break;
      case "IEND": {
        if (length || !chunks.length || end + 4 !== bytes.length) malformed("invalid IEND chunk");
        const zlib = new Uint8Array(total);
        let position = 0;
        for (const part of chunks) {
          zlib.set(part, position);
          position += part.length;
        }
        return { width, height, rgba: toRgba(inflate(zlib, height * (width * channels + 1)), width, height, channels, transparency) };
      }
      default:
        if (!(bytes[offset + 4] & 32)) unsupported(`critical chunk ${name}`);
    }
    offset = end + 4;
  }
  return malformed("missing IEND chunk");
}
