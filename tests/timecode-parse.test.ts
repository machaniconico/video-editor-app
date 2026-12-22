import { describe, expect, it } from "vitest";
import { formatSecondsAsTimecode, parseTimecodeInput } from "../lib/timecode-parse";

const options = { currentSec: 100, maxSec: 10000 };

describe("formatSecondsAsTimecode", () => {
  it("shows the current timeline grid frame", () => {
    expect(formatSecondsAsTimecode(59.99)).toBe("00:00:59:29");
    expect(formatSecondsAsTimecode(100.25)).toBe("00:01:40:07");
    expect(formatSecondsAsTimecode(12.5)).toBe("00:00:12:15");
    expect(formatSecondsAsTimecode(360000.5, 24)).toBe("100:00:00:12");
    for (const input of [-1, NaN, Infinity]) expect(formatSecondsAsTimecode(input)).toBe("00:00:00:00");
  });
});

describe("parseTimecodeInput", () => {
  it.each([
    ["00:01:23:15", 83.5], ["1:02:03", 3723], ["1:02:03.25", 3723.25],
    ["1:30", 90], ["01:23.5", 83.5], ["60:59", 3659], ["0:59:59:29", 3599 + 29 / 30],
    ["45", 45], ["12.5", 12.5], ["12.5s", 12.5], ["120f", 4], ["1f", 1 / 30],
    ["　０１：２３．５　", 83.5], ["３０Ｆ", 1], ["１５ｆ", 0.5], ["２Ｓ", 2],
  ] as const)("reads absolute %s", (input, targetSec) => {
    expect(parseTimecodeInput(input, options)).toEqual({
      ok: true, targetSec, unclampedSec: targetSec, isRelative: false, clamped: false,
      timecode: formatSecondsAsTimecode(targetSec),
    });
  });

  it.each([
    ["+5", 105], ["-2.5s", 97.5], ["+0:10", 110], ["-1:30", 10],
    ["+15f", 100.5], ["-30f", 99], ["+00:01:00:00", 160], ["-00:00:01:15", 98.5],
    ["＋５ｓ", 105], ["－１５Ｆ", 99.5], ["+0:01:02.25", 162.25], ["−5", 95], ["ー5", 95],
  ] as const)("reads relative %s", (input, targetSec) => {
    expect(parseTimecodeInput(input, options)).toMatchObject({ ok: true, isRelative: true, targetSec, clamped: false });
  });

  it("previews a relative frame jump from an off-grid position", () => {
    expect(parseTimecodeInput("+1f", { currentSec: 10.02, maxSec: 100 })).toMatchObject({
      ok: true, timecode: "00:00:10:01",
    });
  });

  it("uses the requested frame rate for validation, conversion and preview", () => {
    const opts = { ...options, fps: 24 };
    expect(parseTimecodeInput("0:0:0:23", opts)).toMatchObject({ targetSec: 23 / 24, timecode: "00:00:00:23" });
    expect(parseTimecodeInput("0:0:0:24", opts).ok).toBe(false);
    expect(parseTimecodeInput("12f", opts)).toMatchObject({ targetSec: 0.5, timecode: "00:00:00:12" });
  });

  it("keeps the requested time and previews the bounded position", () => {
    expect(parseTimecodeInput("-101", options)).toMatchObject({
      targetSec: 0, unclampedSec: -1, clamped: true, timecode: "00:00:00:00",
    });
    expect(parseTimecodeInput("101", { ...options, maxSec: 100.25 })).toMatchObject({
      targetSec: 100.25, unclampedSec: 101, clamped: true, timecode: "00:01:40:07",
    });
    for (const maxSec of [-1, Infinity, NaN, 0]) {
      expect(parseTimecodeInput("1", { ...options, maxSec })).toMatchObject({ targetSec: 0, clamped: true });
    }
  });

  it.each([
    "", " ", "NaN", "Infinity", "abc", "1e3", "--1", "+-2", "1:-2", "1::2", "1:2:3:4:5",
    "1.5f", "1.5:00", "01:60", "01:99", "1:60:00", "1:00:60", "00:00:60:00", "00:00:00:30",
    "00:00:00:45", "00:00:01:2.5", "9".repeat(400), "9".repeat(400) + "f",
  ])("rejects malformed or overflowing input %s", input => {
    expect(parseTimecodeInput(input, options)).toEqual({ ok: false, error: expect.stringMatching(/[ぁ-んァ-ン一-龯]/) });
  });

  it("rejects non-finite relative origins and invalid frame rates", () => {
    expect(parseTimecodeInput("+1", { ...options, currentSec: NaN }).ok).toBe(false);
    expect(parseTimecodeInput("1f", { ...options, fps: 0 }).ok).toBe(false);
  });
});
