import { describe, expect, it, vi } from "vitest";

const { readWaveform } = vi.hoisted(() => ({ readWaveform: vi.fn() }));
vi.mock("../modules/native-export", () => ({ default: { readWaveform } }));

import { getWaveformBars, loadAudioWaveform } from "../lib/audio-waveform";
import { pickedVideoDuration } from "../lib/media-duration";

describe("audio waveform", () => {
  const waveform = { duration: 4, peaks: [0, 0.25, 0.75, 0.5] };

  it("takes channel peaks from the requested source-time interval", () => {
    expect(getWaveformBars(waveform, 0, 4, 2)).toEqual([0.25, 0.75]);
    expect(getWaveformBars(waveform, 1, 3, 2)).toEqual([0.25, 0.75]);
    expect(getWaveformBars(waveform, 2, 3, 4)).toEqual([0.75, 0.75, 0.75, 0.75]);
  });

  it("displays silence past the decoded audio without stretching it", () => {
    expect(getWaveformBars(waveform, 2, 6, 4)).toEqual([0.75, 0.5, 0, 0]);
    expect(getWaveformBars(waveform, 4, 6, 2)).toEqual([0, 0]);
    expect(getWaveformBars(waveform, 2, 2, 4)).toEqual([]);
  });

  it("shares decoding across clips by source URI and permits retries on unavailable media", async () => {
    readWaveform.mockResolvedValueOnce(waveform);
    const original = loadAudioWaveform("file:///shared.mp4");
    const copy = loadAudioWaveform("file:///shared.mp4");
    expect(copy).toBe(original);
    await expect(original).resolves.toEqual(waveform);
    await expect(loadAudioWaveform("file:///shared.mp4")).resolves.toBe(waveform);
    expect(readWaveform).toHaveBeenCalledTimes(1);

    readWaveform.mockRejectedValueOnce(new Error("Temporarily unavailable"));
    await expect(loadAudioWaveform("file:///retry.mp4")).resolves.toBeNull();
    readWaveform.mockResolvedValueOnce(waveform);
    await expect(loadAudioWaveform("file:///retry.mp4")).resolves.toBe(waveform);
    expect(readWaveform).toHaveBeenCalledTimes(3);
  });
});

it("uses the browser picker’s seconds and converts the native picker’s milliseconds", () => {
  expect(pickedVideoDuration(12.5, "web")).toBe(12.5);
  expect(pickedVideoDuration(12_500, "ios")).toBe(12.5);
  expect(pickedVideoDuration(12_500, "android")).toBe(12.5);
  expect(pickedVideoDuration(Infinity, "web")).toBe(0);
});
