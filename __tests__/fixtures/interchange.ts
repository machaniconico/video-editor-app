import type { TimelineClip, TimelineTrack, VideoProject } from "../../lib/editor-context";

export function project(partial: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "編集テスト",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 1,
    trimEnd: 4,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...partial,
  };
}

export function clip(name: string, partial: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id: name,
    name,
    sourceUri: `file:///${name}`,
    duration: 20,
    trimStart: 0,
    trimEnd: 2,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...partial,
  };
}

export function track(
  type: TimelineTrack["type"],
  clips: TimelineClip[],
  partial: Partial<TimelineTrack> = {},
): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "", ...partial };
}
