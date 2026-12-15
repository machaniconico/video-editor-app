import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

const MAX_CUBE_BYTES = 16 * 1024 * 1024;
const MIN_SIZE = 2;
const MAX_SIZE = 65;
const MAX_TITLE_LENGTH = 80;
const OUTPUT_SIZE = 33;
const OUTPUT_LAST_INDEX = OUTPUT_SIZE - 1;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const MAX_NUMBER_TOKEN_LENGTH = 64;
// The fraction digits require a literal ".", so no two digit runs can split the same input (no ReDoS).
const NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u;
const INTEGER_PATTERN = /^\d+$/;

const BASE64_LOOKUP = (() => {
  const lookup = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64.length; index++) {
    lookup[BASE64.charCodeAt(index)] = index;
  }
  return lookup;
})();

export interface ParsedCubeLut {
  title?: string;
  size: number;
  domainMin: readonly [number, number, number];
  domainMax: readonly [number, number, number];
  table: Float32Array;
}

export class CubeLutError extends Error {
  constructor(
    readonly code:
      | "EMPTY"
      | "UNSUPPORTED_1D"
      | "INVALID_SIZE"
      | "INVALID_DOMAIN"
      | "MALFORMED_LINE"
      | "ENTRY_COUNT_MISMATCH"
      | "TOO_LARGE",
    message: string,
  ) {
    super(message);
    this.name = "CubeLutError";
  }
}

function parseFiniteNumber(token: string): number | undefined {
  if (token.length > MAX_NUMBER_TOKEN_LENGTH || !NUMBER_PATTERN.test(token)) return undefined;
  const value = Number(token);
  return Number.isFinite(value) ? value : undefined;
}

function parseTriple(tokens: readonly string[]): [number, number, number] | undefined {
  if (tokens.length !== 3) return undefined;
  const r = parseFiniteNumber(tokens[0] ?? "");
  const g = parseFiniteNumber(tokens[1] ?? "");
  const b = parseFiniteNumber(tokens[2] ?? "");
  if (r === undefined || g === undefined || b === undefined) return undefined;
  return [r, g, b];
}

/** True once the UTF-8 encoding of `text` is longer than `limit` bytes; exits early. */
function utf8ByteLengthExceeds(text: string, limit: number): boolean {
  if (text.length > limit) return true;
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
    } else bytes += 3;
    if (bytes > limit) return true;
  }
  return false;
}

/** Removes a `#` comment, ignoring `#` inside double quotes. */
function stripComment(line: string): string {
  let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === "#" && !quoted) return line.slice(0, index);
  }
  return line;
}

export function parseCubeLut(text: string): ParsedCubeLut {
  if (typeof text !== "string") throw new CubeLutError("EMPTY", "CUBE LUT input must be text.");
  if (utf8ByteLengthExceeds(text, MAX_CUBE_BYTES)) {
    throw new CubeLutError("TOO_LARGE", "CUBE LUT input exceeds 16 MB.");
  }
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.trim().length === 0) throw new CubeLutError("EMPTY", "CUBE LUT input is empty.");

  let size: number | undefined;
  let title: string | undefined;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];
  let sawContent = false;

  for (const rawLine of source.split(/\r\n|\r|\n/)) {
    const line = stripComment(rawLine).trim();
    if (line.length === 0) continue;
    sawContent = true;
    const tokens = line.split(/\s+/);
    const keyword = tokens[0];

    if (keyword === "TITLE") {
      const match = /^TITLE\s+"(.*)"$/u.exec(line);
      if (!match) throw new CubeLutError("MALFORMED_LINE", "TITLE must be a quoted string.");
      const trimmed = Array.from((match[1] ?? "").trim()).slice(0, MAX_TITLE_LENGTH).join("").trim();
      title = trimmed;
      continue;
    }

    if (keyword === "LUT_1D_SIZE") {
      throw new CubeLutError("UNSUPPORTED_1D", "1D LUTs are not supported.");
    }

    if (keyword === "LUT_3D_SIZE") {
      if (tokens.length !== 2 || size !== undefined) {
        throw new CubeLutError("INVALID_SIZE", "LUT_3D_SIZE must appear once with a single integer.");
      }
      const token = tokens[1] ?? "";
      if (!INTEGER_PATTERN.test(token)) {
        throw new CubeLutError("INVALID_SIZE", "LUT_3D_SIZE must be an integer.");
      }
      const parsedSize = Number(token);
      if (!Number.isInteger(parsedSize) || parsedSize < MIN_SIZE || parsedSize > MAX_SIZE) {
        throw new CubeLutError("INVALID_SIZE", `LUT_3D_SIZE must be between ${MIN_SIZE} and ${MAX_SIZE}.`);
      }
      size = parsedSize;
      continue;
    }

    if (keyword === "DOMAIN_MIN" || keyword === "DOMAIN_MAX") {
      const triple = parseTriple(tokens.slice(1));
      if (!triple) throw new CubeLutError("INVALID_DOMAIN", `${keyword} must be three finite numbers.`);
      if (keyword === "DOMAIN_MIN") domainMin = triple;
      else domainMax = triple;
      continue;
    }

    const triple = parseTriple(tokens);
    if (!triple) throw new CubeLutError("MALFORMED_LINE", "Each LUT entry must be three finite numbers.");
    values.push(triple[0], triple[1], triple[2]);
  }

  if (!sawContent) throw new CubeLutError("EMPTY", "CUBE LUT input is empty.");
  if (size === undefined) throw new CubeLutError("INVALID_SIZE", "LUT_3D_SIZE is missing.");
  for (let channel = 0; channel < 3; channel++) {
    if (!(domainMin[channel] < domainMax[channel])) {
      throw new CubeLutError("INVALID_DOMAIN", "DOMAIN_MIN must be less than DOMAIN_MAX for every channel.");
    }
  }
  const entryCount = size ** 3;
  if (values.length !== entryCount * 3) {
    throw new CubeLutError(
      "ENTRY_COUNT_MISMATCH",
      `Expected ${entryCount} LUT entries but found ${values.length / 3}.`,
    );
  }

  const table = new Float32Array(values.length);
  for (let index = 0; index < values.length; index++) table[index] = clampUnit(values[index]);
  return {
    ...(title !== undefined ? { title } : {}),
    size,
    domainMin,
    domainMax,
    table,
  };
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function gridCoordinate(value: number, min: number, max: number, lastIndex: number): number {
  const span = max - min;
  const raw = Number.isFinite(span) ? (value - min) / span : (value / 2 - min / 2) / (max / 2 - min / 2);
  const normalized = Number.isNaN(raw) ? 0 : clampUnit(raw);
  return normalized * lastIndex;
}

export function sampleCubeLut(
  lut: ParsedCubeLut,
  rgb: readonly [number, number, number],
): readonly [number, number, number] {
  const size = lut.size;
  const lastIndex = size - 1;
  const rCoord = gridCoordinate(rgb[0], lut.domainMin[0], lut.domainMax[0], lastIndex);
  const gCoord = gridCoordinate(rgb[1], lut.domainMin[1], lut.domainMax[1], lastIndex);
  const bCoord = gridCoordinate(rgb[2], lut.domainMin[2], lut.domainMax[2], lastIndex);

  const r0 = Math.min(Math.floor(rCoord), lastIndex);
  const g0 = Math.min(Math.floor(gCoord), lastIndex);
  const b0 = Math.min(Math.floor(bCoord), lastIndex);
  const r1 = Math.min(r0 + 1, lastIndex);
  const g1 = Math.min(g0 + 1, lastIndex);
  const b1 = Math.min(b0 + 1, lastIndex);
  const fr = rCoord - r0;
  const fg = gCoord - g0;
  const fb = bCoord - b0;

  const strideR = 3;
  const strideG = size * 3;
  const strideB = size * size * 3;
  const i000 = b0 * strideB + g0 * strideG + r0 * strideR;
  const i100 = b0 * strideB + g0 * strideG + r1 * strideR;
  const i010 = b0 * strideB + g1 * strideG + r0 * strideR;
  const i110 = b0 * strideB + g1 * strideG + r1 * strideR;
  const i001 = b1 * strideB + g0 * strideG + r0 * strideR;
  const i101 = b1 * strideB + g0 * strideG + r1 * strideR;
  const i011 = b1 * strideB + g1 * strideG + r0 * strideR;
  const i111 = b1 * strideB + g1 * strideG + r1 * strideR;
  const table = lut.table;

  const out: [number, number, number] = [0, 0, 0];
  for (let channel = 0; channel < 3; channel++) {
    const c000 = table[i000 + channel];
    const c100 = table[i100 + channel];
    const c010 = table[i010 + channel];
    const c110 = table[i110 + channel];
    const c001 = table[i001 + channel];
    const c101 = table[i101 + channel];
    const c011 = table[i011 + channel];
    const c111 = table[i111 + channel];

    const c00 = c000 + (c100 - c000) * fr;
    const c10 = c010 + (c110 - c010) * fr;
    const c01 = c001 + (c101 - c001) * fr;
    const c11 = c011 + (c111 - c011) * fr;
    const c0 = c00 + (c10 - c00) * fg;
    const c1 = c01 + (c11 - c01) * fg;
    out[channel] = clampUnit(c0 + (c1 - c0) * fb);
  }
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  let encoded = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const triplet = (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
    encoded += BASE64[triplet >> 18] + BASE64[(triplet >> 12) & 63] +
      BASE64[(triplet >> 6) & 63] + BASE64[triplet & 63];
  }
  return encoded;
}

function base64Value(code: number): number {
  return code >= 0 && code < BASE64_LOOKUP.length ? BASE64_LOOKUP[code] : -1;
}

function decodeBase64(data: string, byteLength: number): Uint8Array | null {
  if (data.length !== (byteLength / 3) * 4) return null;
  const bytes = new Uint8Array(byteLength);
  let out = 0;
  for (let index = 0; index < data.length; index += 4) {
    const a = base64Value(data.charCodeAt(index));
    const b = base64Value(data.charCodeAt(index + 1));
    const c = base64Value(data.charCodeAt(index + 2));
    const d = base64Value(data.charCodeAt(index + 3));
    if (a < 0 || b < 0 || c < 0 || d < 0) return null;
    bytes[out++] = (a << 2) | (b >> 4);
    bytes[out++] = ((b & 15) << 4) | (c >> 2);
    bytes[out++] = ((c & 3) << 6) | d;
  }
  return bytes;
}

export function bakeCubeLutToU8RgbBase64(lut: ParsedCubeLut): { size: 33; data: string; lutId: string } {
  const bytes = new Uint8Array(OUTPUT_SIZE ** 3 * 3);
  let index = 0;
  for (let b = 0; b < OUTPUT_SIZE; b++) {
    for (let g = 0; g < OUTPUT_SIZE; g++) {
      for (let r = 0; r < OUTPUT_SIZE; r++) {
        const [red, green, blue] = sampleCubeLut(lut, [
          r / OUTPUT_LAST_INDEX,
          g / OUTPUT_LAST_INDEX,
          b / OUTPUT_LAST_INDEX,
        ]);
        bytes[index++] = Math.round(red * 255);
        bytes[index++] = Math.round(green * 255);
        bytes[index++] = Math.round(blue * 255);
      }
    }
  }
  return {
    size: 33,
    data: encodeBase64(bytes),
    lutId: bytesToHex(sha256(bytes)),
  };
}

/** Decodes the baked 33^3 RGB payload to its raw bytes, or null when malformed. */
export function decodeU8RgbBase64Bytes(data: string, size = 33): Uint8Array | null {
  if (typeof data !== "string" || data.length !== size ** 3 * 4) return null;
  return decodeBase64(data, size ** 3 * 3);
}

export function decodeU8RgbBase64ToCubeLut(data: string, size = 33): ParsedCubeLut | null {
  if (typeof data !== "string") return null;
  if (!Number.isInteger(size) || size < MIN_SIZE || size > MAX_SIZE) return null;
  if (data.length !== size ** 3 * 4) return null;
  const byteLength = size ** 3 * 3;
  const bytes = decodeBase64(data, byteLength);
  if (!bytes) return null;
  const table = new Float32Array(byteLength);
  for (let index = 0; index < byteLength; index++) {
    table[index] = bytes[index] / 255;
  }
  return {
    size,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    table,
  };
}
