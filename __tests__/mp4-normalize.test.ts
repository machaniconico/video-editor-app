import { describe, expect, it } from "vitest";
import { bytesEqual, Mp4FormatError, normalizeMp4Times } from "../lib/preview/mp4-normalize";

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function u64(value: number): number[] {
  return [...u32(Math.floor(value / 2 ** 32)), ...u32(value >>> 0)];
}

function box(type: string, payload: number[]): number[] {
  return [...u32(8 + payload.length), ...[...type].map((c) => c.charCodeAt(0)), ...payload];
}

function largeBox(type: string, payload: number[]): number[] {
  return [...u32(1), ...[...type].map((c) => c.charCodeAt(0)), ...u64(16 + payload.length), ...payload];
}

/** A full box with creation/modification times, then a timescale and duration-like tail. */
function timed(type: string, version: 0 | 1, created: number, modified: number, tail = [0, 0, 0x75, 0x30, 0, 0, 0, 9]): number[] {
  const times = version === 1 ? [...u64(created), ...u64(modified)] : [...u32(created), ...u32(modified)];
  return box(type, [version, 0, 0, 0, ...times, ...tail]);
}

/** ftyp, moov { mvhd, trak { tkhd, mdia { mdhd } } x2 }, mdat. */
function mp4(times: { created: number; modified: number }, opts: { version?: 0 | 1; mdat?: number[]; tail?: number[] } = {}) {
  const v = opts.version ?? 0;
  const { created, modified } = times;
  const trak = (id: number) =>
    box("trak", [
      ...timed("tkhd", v, created, modified, [0, 0, 0, id]),
      ...box("mdia", [...timed("mdhd", v, created + id, modified + id, opts.tail), ...box("hdlr", [0, 0, 0, 0, 1, 2, 3, 4])]),
    ]);
  return new Uint8Array([
    ...box("ftyp", [0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]),
    ...box("moov", [...timed("mvhd", v, created, modified, opts.tail), ...trak(1), ...trak(2)]),
    ...box("mdat", opts.mdat ?? [1, 2, 3, 4, 5, 6]),
  ]);
}

const T1 = { created: 0x7b000001, modified: 0x7b000002 };
const T2 = { created: 0x7b000041, modified: 0x7b000044 };

describe("normalizeMp4Times", () => {
  it("makes v0 files that differ only in the times equal, and normalizes 5 boxes for two tracks", () => {
    const a = mp4(T1);
    const b = mp4(T2);
    expect(bytesEqual(a, b)).toBe(false);
    const na = normalizeMp4Times(a);
    const nb = normalizeMp4Times(b);
    expect(na.boxes).toBe(5);
    expect(nb.boxes).toBe(5);
    expect(bytesEqual(na.bytes, nb.bytes)).toBe(true);
    expect(na.bytes.length).toBe(a.length);
  });

  it("handles v1 (64-bit) times", () => {
    const a = mp4({ created: 2 ** 40 + 1, modified: 2 ** 40 + 2 }, { version: 1 });
    const b = mp4({ created: 2 ** 41 + 7, modified: 2 ** 41 + 9 }, { version: 1 });
    const na = normalizeMp4Times(a);
    expect(na.boxes).toBe(5);
    expect(bytesEqual(na.bytes, normalizeMp4Times(b).bytes)).toBe(true);
  });

  it("zeroes only the time fields and leaves the input untouched", () => {
    const a = mp4(T1);
    const copy = new Uint8Array(a);
    const { bytes } = normalizeMp4Times(a);
    expect(bytesEqual(a, copy)).toBe(true);
    const diff = [...a].flatMap((value, i) => (value !== bytes[i] ? [i] : []));
    // Each of the 5 boxes changes at most 8 bytes, all inside its time fields.
    expect(diff.length).toBeGreaterThan(0);
    expect(diff.length).toBeLessThanOrEqual(40);
    diff.forEach((i) => expect(bytes[i]).toBe(0));
  });

  it("keeps a difference in mdat", () => {
    const a = normalizeMp4Times(mp4(T1, { mdat: [1, 2, 3, 4, 5, 6] })).bytes;
    const b = normalizeMp4Times(mp4(T2, { mdat: [1, 2, 3, 4, 5, 7] })).bytes;
    expect(bytesEqual(a, b)).toBe(false);
  });

  it("keeps a difference in the timescale / duration right after the times", () => {
    const a = normalizeMp4Times(mp4(T1, { tail: [0, 0, 0x75, 0x30, 0, 0, 0, 9] })).bytes;
    const b = normalizeMp4Times(mp4(T2, { tail: [0, 0, 0x75, 0x30, 0, 0, 0, 10] })).bytes;
    expect(bytesEqual(a, b)).toBe(false);
  });

  it("walks 64-bit largesize and size 0 (to end) boxes", () => {
    const moov = largeBox("moov", [...timed("mvhd", 0, 5, 6), ...box("trak", timed("tkhd", 1, 7, 8))]);
    const toEnd = [...u32(0), ...[..."mdat"].map((c) => c.charCodeAt(0)), 9, 9, 9];
    const result = normalizeMp4Times(new Uint8Array([...moov, ...toEnd]));
    expect(result.boxes).toBe(2);
    expect([...result.bytes.slice(-3)]).toEqual([9, 9, 9]);
  });

  it("does not zero or match a misplaced mdhd directly under moov", () => {
    const file = (t: { created: number; modified: number }) =>
      new Uint8Array(box("moov", [...timed("mvhd", 0, 1, 2), ...timed("mdhd", 0, t.created, t.modified)]));
    const a = normalizeMp4Times(file(T1));
    const b = normalizeMp4Times(file(T2));
    expect(a.boxes).toBe(1); // only the mvhd
    expect(bytesEqual(a.bytes, b.bytes)).toBe(false);
  });

  it("does not zero or match a misplaced mdhd / mvhd / tkhd at the top level", () => {
    for (const type of ["mdhd", "mvhd", "tkhd"]) {
      const file = (t: { created: number; modified: number }) => new Uint8Array(timed(type, 0, t.created, t.modified));
      const a = normalizeMp4Times(file(T1));
      const b = normalizeMp4Times(file(T2));
      expect(a.boxes).toBe(0);
      expect(bytesEqual(a.bytes, file(T1))).toBe(true);
      expect(bytesEqual(a.bytes, b.bytes)).toBe(false);
    }
  });

  it("zeroes each timed box only under its own parent", () => {
    const misplaced = (parents: string[], type: string, t: { created: number; modified: number }) => {
      // parents: outermost first; the timed box sits directly under the last one.
      let inner = timed(type, 0, t.created, t.modified);
      for (const parent of [...parents].reverse()) inner = box(parent, inner);
      return new Uint8Array(inner);
    };
    const cases: [string[], string][] = [
      [["moov"], "tkhd"],
      [["moov", "trak"], "mvhd"],
      [["moov", "trak"], "mdhd"],
      [["moov", "trak", "mdia"], "mvhd"],
      [["moov", "trak", "mdia"], "tkhd"],
    ];
    for (const [parents, type] of cases) {
      const a = normalizeMp4Times(misplaced(parents, type, T1));
      const b = normalizeMp4Times(misplaced(parents, type, T2));
      expect(a.boxes).toBe(0);
      expect(bytesEqual(a.bytes, b.bytes)).toBe(false);
    }
  });

  it("throws on truncated or malformed boxes", () => {
    const good = mp4(T1);
    expect(() => normalizeMp4Times(good.slice(0, good.length - 1))).toThrow(Mp4FormatError);
    expect(() => normalizeMp4Times(new Uint8Array([0, 0, 0, 4, 0x66, 0x72, 0x65, 0x65]))).toThrow(Mp4FormatError);
    expect(() => normalizeMp4Times(new Uint8Array([0, 0, 0, 8, 0x66]))).toThrow(Mp4FormatError);
    expect(() => normalizeMp4Times(new Uint8Array(box("moov", box("mvhd", [0, 0, 0, 0, 1, 2]))))).toThrow(Mp4FormatError);
    expect(() => normalizeMp4Times(new Uint8Array(box("moov", box("mvhd", [2, 0, 0, 0, ...u32(0), ...u32(0)]))))).toThrow(
      Mp4FormatError,
    );
    expect(() => normalizeMp4Times(new Uint8Array([...u32(1), 0x6d, 0x6f, 0x6f, 0x76, ...u64(8)]))).toThrow(Mp4FormatError);
  });
});
