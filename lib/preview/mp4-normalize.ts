/**
 * Zeroes the creation_time and modification_time fields of the `moov/mvhd`, `moov/trak/tkhd` and
 * `moov/trak/mdia/mdhd` boxes of an MP4 (ISO/IEC 14496-12), so two exports of the same plan can be compared byte
 * for byte (SPEC 13.2 DV-A-9, Android only). The box hierarchy is enforced: a timed box at any other position is left
 * untouched.
 * Every other byte is copied unchanged. Malformed box headers throw.
 */

export interface NormalizedMp4 {
  bytes: Uint8Array;
  /** How many mvhd / tkhd / mdhd boxes had their times zeroed. */
  boxes: number;
}

/** Strict parent -> child hierarchy: `null` is the file's top level. */
const CONTAINERS: Record<string, readonly string[]> = {
  top: ["moov"],
  moov: ["trak"],
  trak: ["mdia"],
};
/** The only parent each timed box is zeroed under (mvhd in moov, tkhd in trak, mdhd in mdia). */
const TIMED_PARENT: Record<string, string> = {
  mvhd: "moov",
  tkhd: "trak",
  mdhd: "mdia",
};

export class Mp4FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Mp4FormatError";
  }
}

function boxType(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
}

export function normalizeMp4Times(input: Uint8Array): NormalizedMp4 {
  const bytes = new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let boxes = 0;

  const walk = (start: number, end: number, parent: string | null) => {
    let at = start;
    while (at < end) {
      if (end - at < 8) throw new Mp4FormatError(`Truncated box header at ${at}`);
      const size32 = view.getUint32(at);
      const type = boxType(bytes, at + 4);
      let header = 8;
      let size: number;
      if (size32 === 1) {
        if (end - at < 16) throw new Mp4FormatError(`Truncated largesize header at ${at}`);
        const large = view.getBigUint64(at + 8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) throw new Mp4FormatError(`Box ${type} at ${at} is too large`);
        size = Number(large);
        header = 16;
      } else if (size32 === 0) {
        size = end - at;
      } else {
        size = size32;
      }
      if (size < header || size > end - at) throw new Mp4FormatError(`Box ${type} at ${at} has invalid size ${size}`);
      const payload = at + header;
      const boxEnd = at + size;
      if (CONTAINERS[parent ?? "top"]?.includes(type)) {
        walk(payload, boxEnd, type);
      } else if (parent !== null && TIMED_PARENT[type] === parent) {
        if (boxEnd - payload < 4) throw new Mp4FormatError(`Box ${type} at ${at} has no version`);
        const version = bytes[payload]!;
        if (version > 1) throw new Mp4FormatError(`Box ${type} at ${at} has unknown version ${version}`);
        const fieldBytes = version === 1 ? 16 : 8;
        if (boxEnd - payload < 4 + fieldBytes) throw new Mp4FormatError(`Box ${type} at ${at} is truncated`);
        bytes.fill(0, payload + 4, payload + 4 + fieldBytes);
        boxes++;
      }
      at = boxEnd;
    }
  };

  walk(0, bytes.length, null);
  return { bytes, boxes };
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
