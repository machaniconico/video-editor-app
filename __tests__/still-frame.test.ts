import { describe, expect, it, vi } from "vitest";
import type { TimelineTrack } from "../lib/editor-context";
import { buildStillFrameFilename, captureStillFrameToLibrary, resolveStillFrameFallbackSource } from "../lib/still-frame";

describe("buildStillFrameFilename", () => {
  it("normalizes Unicode, strips illegal characters and uses timeline frames", () => {
    expect(buildStillFrameFilename(' ..旅/行\\:*?"<>|\x00\n🎞', 4.5)).toBe("旅行🎞_00m04s15f.png");
    expect(buildStillFrameFilename("e\u0301", 61 + 1 / 30, "jpg")).toBe("é_01m01s01f.jpg");
    expect(buildStillFrameFilename(".../\t", 0)).toBe("frame_00m00s00f.png");
  });

  it.each([-1, NaN, Infinity, -Infinity])("handles empty titles and %s", time => {
    expect(buildStillFrameFilename("", time)).toBe("frame_00m00s00f.png");
  });

  it("keeps the 40th code point intact", () => {
    const title = "旅".repeat(39) + "📷";
    expect(buildStillFrameFilename(title + "末尾", 60)).toBe(title + "_01m00s00f.png");
  });
});

describe("resolveStillFrameFallbackSource", () => {
  const clip = { sourceUri: "clip", trimStart: 2, trimEnd: 10, speed: 2, timelineOffset: 5 };
  const tracks = [{ type: "video", clips: [clip] }] as TimelineTrack[];
  it("maps trim, speed, offset and reversal to source milliseconds", () => {
    expect(resolveStillFrameFallbackSource(tracks, 6.25, "main")).toEqual({ uri: "clip", timeMs: 4500 });
    const reversed = [{ ...tracks[0], clips: [{ ...tracks[0].clips[0], isReversed: true }] }];
    expect(resolveStillFrameFallbackSource(reversed, 6.25, "main")).toEqual({ uri: "clip", timeMs: 7500 });
  });
  it("does not seek to the nearest edge in gaps or use hidden tracks", () => {
    expect(resolveStillFrameFallbackSource(tracks, 4.1236, "main")).toEqual({ uri: "main", timeMs: 4124 });
    expect(resolveStillFrameFallbackSource(tracks, 10, "")).toBeNull();
    expect(resolveStillFrameFallbackSource([{ ...tracks[0], isHidden: true }], 6, " ")).toBeNull();
    expect(resolveStillFrameFallbackSource([], NaN, "main")).toEqual({ uri: "main", timeMs: 0 });
  });
});

function dependencies() {
  return {
    requestPermission: vi.fn(async () => true),
    getThumbnailAsync: vi.fn(async () => ({ uri: "temp.jpg" })),
    newCacheUri: vi.fn((filename: string) => "cache/" + filename),
    copyFile: vi.fn(async () => {}),
    deleteFile: vi.fn(async () => {}),
    saveToLibrary: vi.fn(async () => ({ assetUri: "photos/saved" })),
  };
}

describe("captureStillFrameToLibrary", () => {
  const params = { projectTitle: "旅", currentTime: 4.5, fallbackSource: { uri: "video", timeMs: 9000 } };
  const rendered = { ...params, pausedImageUri: "preview.png" };
  const copy = "cache/旅_00m04s15f.png";

  it("saves a named copy without deleting the rendered preview", async () => {
    const deps = dependencies();
    expect(await captureStillFrameToLibrary(rendered, deps)).toEqual({
      ok: true, assetUri: "photos/saved", usedRenderedFrame: true, filename: "旅_00m04s15f.png",
    });
    expect(deps.getThumbnailAsync).not.toHaveBeenCalled();
    expect(deps.copyFile).toHaveBeenCalledWith("preview.png", copy);
    expect(deps.saveToLibrary).toHaveBeenCalledWith(copy);
    expect(deps.deleteFile.mock.calls).toEqual([[copy]]);
  });

  it("requests maximum quality at the mapped source time and cleans up both JPEGs", async () => {
    const deps = dependencies();
    expect(await captureStillFrameToLibrary(params, deps)).toMatchObject({
      ok: true, usedRenderedFrame: false, filename: "旅_00m04s15f.jpg",
    });
    expect(deps.getThumbnailAsync).toHaveBeenCalledWith("video", { time: 9000, quality: 1 });
    expect(deps.copyFile).toHaveBeenCalledWith("temp.jpg", "cache/旅_00m04s15f.jpg");
    expect(deps.deleteFile.mock.calls).toEqual([["temp.jpg"], ["cache/旅_00m04s15f.jpg"]]);
  });

  it("does no file work without a source or permission", async () => {
    const deps = dependencies();
    expect(await captureStillFrameToLibrary({ ...params, fallbackSource: null }, deps))
      .toMatchObject({ ok: false, reason: "no-source" });
    expect(deps.requestPermission).not.toHaveBeenCalled();
    deps.requestPermission.mockResolvedValue(false);
    expect(await captureStillFrameToLibrary(params, deps)).toMatchObject({ ok: false, reason: "permission" });
    expect(deps.getThumbnailAsync).not.toHaveBeenCalled();
    expect(deps.copyFile).not.toHaveBeenCalled();
    expect(deps.saveToLibrary).not.toHaveBeenCalled();
  });

  it.each(["copyFile", "saveToLibrary"] as const)("cleans only the copy after %s fails", async operation => {
    const deps = dependencies();
    deps[operation].mockRejectedValue(new Error("failed"));
    expect(await captureStillFrameToLibrary(rendered, deps)).toMatchObject({ ok: false, reason: "error" });
    expect(deps.deleteFile.mock.calls).toEqual([[copy]]);
  });

  it("refuses a cache path identical to the preview", async () => {
    const deps = dependencies();
    deps.newCacheUri.mockReturnValue(rendered.pausedImageUri);
    expect(await captureStillFrameToLibrary(rendered, deps)).toMatchObject({ ok: false, reason: "error" });
    expect(deps.copyFile).not.toHaveBeenCalled();
    expect(deps.deleteFile).not.toHaveBeenCalled();
  });

  it("reports unavailable browser downloads", async () => {
    expect(await captureStillFrameToLibrary(params, { platform: "web" })).toMatchObject({ ok: false, reason: "unsupported" });
  });
});
