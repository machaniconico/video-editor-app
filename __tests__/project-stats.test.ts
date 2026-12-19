import { describe, expect, it } from "vitest";

import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { computeProjectStats } from "../lib/project-stats";

const clip: TimelineClip = {
  id: "clip", name: "映像素材", sourceUri: "file:///clip.mp4",
  duration: 12, trimStart: 2, trimEnd: 10, timelineOffset: 3, speed: 2, volume: 1,
};
const track: TimelineTrack = {
  id: "video", type: "video", label: "映像", clips: [clip],
  isMuted: false, isSolo: false, volume: 1, color: "#123456",
};
const text: TextOverlay = {
  id: "text", text: "タイトル", startTime: 0, endTime: 2, position: "center",
  fontSize: 20, color: "#fff", bold: false, italic: false, x: 50, y: 50, rotation: 0,
};
const project: VideoProject = {
  id: "project", title: "テスト", videoUri: "", thumbnailUri: null, duration: 0,
  createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 0, speed: 1, filter: null,
  textOverlay: null, textOverlays: [], bgmTrack: null, frameLayout: "single", frameSlots: [], tracks: [],
};

describe("computeProjectStats", () => {
  it("counts timeline tracks, top-level clips and overlay elements", () => {
    const stats = computeProjectStats({
      ...project, duration: 30, aspectRatio: "9:16",
      tracks: [
        { ...track, isLocked: true, clips: [clip, {
          ...clip, id: "compound", isDisabled: true, compound: { label: "複合", clips: [clip] },
        }] },
        { ...track, id: "hidden", isHidden: true, clips: [] },
        { ...track, id: "audio", type: "audio", isMuted: true, clips: [{ ...clip, timelineOffset: 9 }] },
        { ...track, id: "bgm", type: "bgm", clips: [] },
      ],
      textOverlays: [text, { ...text, id: "caption", isCaption: true }],
      textOverlay: text,
      stickers: [{ id: "s", emoji: "★", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 2 }],
      markers: [{ id: "m", time: 2, color: "#fff", label: "目印" }],
      adjustmentLayers: [{
        id: "color", label: "調整", startTime: 0, endTime: 2, isVisible: false, filter: null,
        colorAdjustments: { brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
          highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0 },
      }],
    });

    expect(stats.totalDurationSec).toBe(13);
    expect(stats.aspectRatio).toBe("9:16");
    expect(stats.trackCounts).toEqual({ total: 4, video: 2, audio: 1, bgm: 1, locked: 1, muted: 1, hidden: 1 });
    expect(stats.clipCounts).toEqual({ total: 3, enabled: 2, disabled: 1, compound: 1 });
    expect(stats.overlayCounts).toEqual({ text: 2, stickers: 1, markers: 1, adjustmentLayers: 1 });
    expect(stats.diagnostics.map(({ id }) => id)).toEqual(["disabled-clips", "locked-tracks"]);
  });

  it("orders diagnostics by severity and reports counts and the normalized range", () => {
    const disabled = { ...clip, isDisabled: true };
    const stats = computeProjectStats({
      ...project,
      tracks: [{ ...track, isLocked: true, clips: [disabled, { ...disabled, id: "second" }] }],
      workArea: { inPoint: 2, outPoint: 100 },
    }, { missingMediaCount: 3 });

    expect(stats.missingMediaCount).toBe(3);
    expect(stats.hasWorkArea).toBe(true);
    expect(stats.diagnostics.map(({ severity }) => severity)).toEqual(["error", "warning", "info", "info", "info"]);
    expect(stats.diagnostics.map(({ detail }) => detail)).toEqual([
      expect.stringMatching(/3 件.*再リンク/),
      expect.stringMatching(/表示.*有効/),
      expect.stringMatching(/2 件.*書き出しから除外/),
      expect.stringMatching(/1 件/),
      expect.stringMatching(/IN 0:02.*OUT 0:07.*5\.0秒/),
    ]);
  });

  it.each([true, false])("warns when enabled video is hidden (visible disabled clip: %s)", includeDisabled => {
    const hiddenTrack = { ...track, isHidden: true };
    const visibleTrack = { ...track, id: "visible", clips: [{ ...clip, isDisabled: true }] };
    const audioTrack: TimelineTrack = { ...track, id: "audio", type: "audio" };
    const tracks = [hiddenTrack, audioTrack, ...(includeDisabled ? [visibleTrack] : [])];
    const stats = computeProjectStats({ ...project, tracks });

    expect(stats.clipCounts.enabled).toBe(2);
    expect(stats.diagnostics[0]).toMatchObject({ severity: "warning", title: "有効な映像クリップがありません" });
  });

  it("does not warn when there are no video clips to enable", () => {
    const tracks: TimelineTrack[] = [{ ...track, clips: [] }, { ...track, id: "audio", type: "audio" }];
    expect(computeProjectStats({ ...project, tracks }).diagnostics).toEqual([]);
  });

  it("counts legacy text when there are no text overlay entries", () => {
    expect(computeProjectStats({ ...project, textOverlay: text }).overlayCounts.text).toBe(1);
  });

  it("uses ruler timing for slow clips and saved duration for clipless projects", () => {
    const tracks = [{ ...track, clips: [{ ...clip, speed: 0.0002 }] }];
    expect(computeProjectStats({ ...project, tracks }).totalDurationSec).toBe(40003);
    expect(computeProjectStats({ ...project, duration: 8 }).totalDurationSec).toBe(8);
  });

  it("uses derived tracks for a legacy project without saved tracks", () => {
    const legacyProject = { ...project, tracks: undefined, duration: 30 } as unknown as VideoProject;
    const stats = computeProjectStats(legacyProject, { tracks: [track] });

    expect(stats.trackCounts.video).toBe(1);
    expect(stats.clipCounts).toEqual({ total: 1, enabled: 1, disabled: 0, compound: 0 });
    expect(stats.totalDurationSec).toBe(7);
  });

  it("counts tracks with unknown types without adding invalid type counts", () => {
    const unknownTrack = { ...track, id: "unknown", type: "unknown" as TimelineTrack["type"] };
    const stats = computeProjectStats({ ...project, tracks: [track, unknownTrack] });

    expect(stats.trackCounts).toEqual({ total: 2, video: 1, audio: 0, bgm: 0, locked: 0, muted: 0, hidden: 0 });
    expect(stats.clipCounts.total).toBe(2);
  });

  it.each([null, undefined, { ...project, workArea: { inPoint: 0, outPoint: 3 } }])(
    "returns zero counts for an absent or empty project",
    input => {
      expect(computeProjectStats(input)).toEqual({
        totalDurationSec: 0, aspectRatio: "",
        trackCounts: { total: 0, video: 0, audio: 0, bgm: 0, locked: 0, muted: 0, hidden: 0 },
        clipCounts: { total: 0, enabled: 0, disabled: 0, compound: 0 },
        overlayCounts: { text: 0, stickers: 0, markers: 0, adjustmentLayers: 0 },
        hasWorkArea: false, missingMediaCount: 0, diagnostics: [],
      });
    },
  );

  it("ignores a stale missing media count without a project and rejects invalid counts", () => {
    expect(computeProjectStats(null, { missingMediaCount: 3 }).missingMediaCount).toBe(0);
    for (const missingMediaCount of [-2, NaN, Infinity]) {
      expect(computeProjectStats(project, { missingMediaCount }).diagnostics).toEqual([]);
    }
  });
});
