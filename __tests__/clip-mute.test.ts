import { describe, expect, it, vi } from "vitest";
import { interchangeTracks, type ClipAudioEffects, type InterchangeClip } from "../lib/interchange-timeline";
import { evaluatePreviewAudioVolume } from "../lib/preview/preview-audio-volume";
import { buildRenderPlan } from "../lib/render-plan/build";
import { splitAllTracksAtPlayhead } from "../lib/split-all-tracks";
import {
  clipMuteKey, DEFAULT_RESTORED_CLIP_VOLUME, isClipAudioMuted, isClipMuted, rememberClipVolumes,
  resolveClipMuteTargets, toggleClipMute, unmuteAllClips,
} from "../lib/clip-mute";
import { createDefaultTracks, editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function track(volume = 0.65, overrides: Partial<TimelineClip> = {}): TimelineTrack {
  return {
    id: "video", type: "video", label: "Video", isMuted: false, isSolo: false, volume: 1, color: "#ffffff",
    clips: [{ id: "v", name: "v", sourceUri: "file:///v.mp4", duration: 5, trimStart: 0, trimEnd: 5,
      timelineOffset: 0, speed: 1, volume, ...overrides }],
  };
}

function nonMixerTrack(type: "text" | "adjustment"): TimelineTrack {
  return { ...track(0), id: type, type: type as TimelineTrack["type"] };
}

function project(tracks: TimelineTrack[]): VideoProject {
  return { id: "p", title: "test", videoUri: "file:///v.mp4", thumbnailUri: null, duration: 5,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 5, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks };
}


describe("unmuteAllClips", () => {
  it("unmutes zero, negative, and NaN volumes on mixer tracks only", () => {
    const video = track(0);
    const audible = { ...video.clips[0], id: "audible", volume: 0.65 };
    video.clips.push(audible);
    const audio: TimelineTrack = { ...track(-0.5), id: "audio", type: "audio" };
    audio.clips.push(track(NaN, { id: "invalid-audio" }).clips[0]);
    const bgm: TimelineTrack = { ...track(0), id: "bgm", type: "bgm" };
    const text = nonMixerTrack("text");
    const adjustment = { ...nonMixerTrack("adjustment"), isLocked: true };
    const tracks = [video, audio, bgm, text, adjustment];

    const result = unmuteAllClips(tracks);

    expect(result).toMatchObject({ count: 4, skippedLocked: 0 });
    expect(result.tracks).not.toBe(tracks);
    expect(result.tracks.slice(0, 3).flatMap(row => row.clips.map(clip => clip.volume))).toEqual([1, 0.65, 1, 1, 1]);
    expect(result.tracks[0].clips[1]).toBe(audible);
    expect(result.tracks[3]).toBe(text);
    expect(result.tracks[4]).toBe(adjustment);
    expect(tracks.flatMap(row => row.clips.map(clip => clip.volume))).toEqual([0, 0.65, -0.5, NaN, 0, 0, 0]);
  });

  it.each([
    [undefined, DEFAULT_RESTORED_CLIP_VOLUME],
    [0, DEFAULT_RESTORED_CLIP_VOLUME],
    [-1, DEFAULT_RESTORED_CLIP_VOLUME],
    [NaN, DEFAULT_RESTORED_CLIP_VOLUME],
    [Infinity, DEFAULT_RESTORED_CLIP_VOLUME],
    [2.01, DEFAULT_RESTORED_CLIP_VOLUME],
    [0.35, 0.35],
    [2, 2],
  ])("restores remembered volume %s to %s", (saved, expected) => {
    const video = track(0);
    const key = clipMuteKey(video.id, video.clips[0].id);
    const remembered = new Map<string, number>([[clipMuteKey("other", video.clips[0].id), 0.25]]);
    if (saved !== undefined) remembered.set(key, saved);

    expect(unmuteAllClips([video], remembered).tracks[0].clips[0].volume).toBe(expected);
  });

  it("unmutes the compound and muted descendants while preserving audible clips", () => {
    const leaf = track(NaN, { id: "leaf" }).clips[0];
    const inner = track(0.6, { id: "inner", compound: { label: "Inner", clips: [leaf] } }).clips[0];
    const mutedChild = track(-1, { id: "muted-child" }).clips[0];
    const audible = track(0.8, { id: "audible" }).clips[0];
    const video = track(0, { compound: { label: "Outer", clips: [inner, mutedChild, audible] } });
    const remembered = new Map([
      [clipMuteKey(video.id, "v"), 1.5],
      [clipMuteKey(video.id, leaf.id), 0.25],
      [clipMuteKey(video.id, mutedChild.id), 0.25],
    ]);

    const result = unmuteAllClips([video], remembered);
    const outer = result.tracks[0].clips[0];

    expect(result).toMatchObject({ count: 3, skippedLocked: 0 });
    expect(outer.volume).toBe(1.5);
    expect(outer.compound?.label).toBe("Outer");
    expect(outer.compound?.clips.map(clip => clip.volume)).toEqual([0.6, 1, 0.8]);
    expect(outer.compound?.clips[0].compound?.clips[0].volume).toBe(DEFAULT_RESTORED_CLIP_VOLUME);
    expect(outer.compound?.clips[2]).toBe(audible);
    expect(leaf.volume).toBeNaN();
  });

  it("counts muted locked clips at every depth without modifying the locked track", () => {
    const leaf = track(-1, { id: "leaf" }).clips[0];
    const inner = track(0, { id: "inner", compound: { label: "Inner", clips: [leaf] } }).clips[0];
    const audible = track(0.8, { id: "audible" }).clips[0];
    const locked = {
      ...track(NaN, { compound: { label: "Outer", clips: [inner, audible] } }), isLocked: true,
    };
    const unlocked = { ...track(0), id: "unlocked" };
    const tracks = [locked];

    const skipped = unmuteAllClips(tracks);
    expect(skipped).toMatchObject({ count: 0, skippedLocked: 3 });
    expect(skipped.tracks).toBe(tracks);

    const updated = unmuteAllClips([locked, unlocked]);
    expect(updated).toMatchObject({ count: 1, skippedLocked: 3 });
    expect(updated.tracks[0]).toBe(locked);
  });

  it("preserves the tracks array when there are no muted mixer clips", () => {
    const child = track(0.5).clips[0];
    const audible = track(0.65, { compound: { label: "Outer", clips: [child] } });
    const tracks = [audible, nonMixerTrack("text")];

    expect(unmuteAllClips(tracks)).toStrictEqual({ tracks, count: 0, skippedLocked: 0 });
    expect(unmuteAllClips(tracks).tracks).toBe(tracks);
    expect(unmuteAllClips([audible, { ...track(0), id: "muted" }]).tracks[0]).toBe(audible);
  });
});

describe("selected clip audio", () => {
  it.each([0, -0.1, NaN, Infinity, 0.5, 1])("classifies volume %s", volume => {
    expect(isClipMuted({ volume })).toBe(![0.5, 1].includes(volume));
  });

  it("mutes only the resolved clip and restores its previous level without mutating inputs", () => {
    const tracks = [{ ...track(1), id: "other" }, track()];
    const muted = toggleClipMute(tracks, "v", undefined, "video");
    expect(muted).toMatchObject({ changed: true, muted: true, nextVolume: 0, rememberedVolume: 0.65 });
    expect(muted.tracks[0]).toBe(tracks[0]);
    expect(muted.tracks[1].clips[0].volume).toBe(0);
    expect(tracks[1].clips[0].volume).toBe(0.65);
    const restored = toggleClipMute(muted.tracks, "v", muted.rememberedVolume, "video");
    expect(restored).toStrictEqual({ changed: true, muted: false, nextVolume: 0.65, tracks });
    expect(muted.tracks[1].clips[0].volume).toBe(0);
  });

  it.each([undefined, 0, -1, NaN, Infinity, 2.01])("falls back to unity for %s", remembered => {
    expect(toggleClipMute([track(0)], "v", remembered).tracks[0].clips[0].volume).toBe(1);
  });

  it("allows the upper restore limit", () => {
    expect(toggleClipMute([track(0)], "v", 2).nextVolume).toBe(2);
  });

  it.each([
    { reason: "locked", tracks: [{ ...track(), isLocked: true }] },
    { reason: "compound", tracks: [track(1, { compound: { label: "Group", clips: [] } })] },
    { reason: "not-found", tracks: [track(1, { id: "other" })] },
  ])("preserves the original tracks when blocked ($reason)", ({ reason, tracks }) => {
    const result = toggleClipMute(tracks, "v");
    expect(result).toMatchObject({ changed: false, reason });
    expect(result.tracks).toBe(tracks);
  });

  it("silences and restores default project audio in both preview and export", () => {
    const tracks = createDefaultTracks("file:///v.mp4", 5);
    const video = tracks[0];
    const id = video.clips[0].id;
    function levels(rows: TimelineTrack[]) {
      const plan = buildRenderPlan(project(rows), { quality: "high", fps: 30, codec: "h264" });
      // Export omits silent linked segments entirely.
      const gains = plan.audioLayers.flatMap(layer => layer.segments.map(segment => segment.gain));
      return [evaluatePreviewAudioVolume(rows, 1).volume, Math.max(0, ...gains)];
    }
    expect(levels(tracks)).toEqual([1, 1]);
    const muted = toggleClipMute(tracks, id, undefined, video.id);
    expect(muted.tracks.map(row => row.clips[0].volume)).toEqual([0, 0]);
    expect(levels(muted.tracks)).toEqual([0, 0]);
    const restored = toggleClipMute(muted.tracks, id, new Map(muted.rememberedEntries), video.id);
    expect(levels(restored.tracks)).toEqual([1, 1]);
    expect(restored.tracks).toEqual(tracks);
  });

  it.each([1, 0])("mutes only split video piece %i in preview and export", index => {
    const split = splitAllTracksAtPlayhead(createDefaultTracks("file:///v.mp4", 5), 2).tracks;
    const muted = toggleClipMute(split, split[0].clips[index].id, undefined, split[0].id).tracks;
    expect(evaluatePreviewAudioVolume(muted, index === 1 ? 3 : 1).volume).toBe(0);
    expect(evaluatePreviewAudioVolume(muted, index === 1 ? 1 : 3).volume).toBeGreaterThan(0);
    const plan = buildRenderPlan(project(muted), { quality: "high", fps: 30, codec: "h264" });
    const segments = plan.audioLayers.flatMap(layer => layer.segments);
    expect(segments.map(({ start, end }) => [start, end])).toEqual([[0, 2], [2, 5]]);
    expect(segments[index].gain).toBe(0);
    expect(segments[1 - index].gain).toBeGreaterThan(0);
  });

  it.each([1, 0])("mutes only split video piece %i in interchange with matching effects", index => {
    const split = splitAllTracksAtPlayhead(createDefaultTracks("file:///v.mp4", 5), 2).tracks;
    split[1].clips.forEach((clip, i) => { clip.audioFadeIn = i + 1; });
    const muted = toggleClipMute(split, split[0].clips[index].id, undefined, split[0].id).tracks;
    const effects = new WeakMap<InterchangeClip, ClipAudioEffects>();
    const result = interchangeTracks(project(muted), 30, effects);
    expect(result).toHaveLength(1);
    // 0..2 s and 2..5 s at 30 fps.
    expect(result[0].clips.map(({ offset, length, audio }) => ({ offset, length, audio }))).toEqual([
      { offset: 0, length: 60, audio: index !== 0 },
      { offset: 60, length: 90, audio: index !== 1 },
    ]);
    expect(result[0].clips.map(clip => effects.get(clip)?.audioFadeIn)).toEqual([1, 2]);
  });

  it.each([
    { name: "non-overlapping", offset: 0.5, audioOffset: 0, audioLength: 0.2 },
    { name: "floating-point touching", offset: 0.3, audioOffset: 0.1, audioLength: 0.2 },
  ])("keeps a muted video piece silent in interchange with $name audio", ({ offset, audioOffset, audioLength }) => {
    const video = track(0, { timelineOffset: offset, trimEnd: 1 });
    const audio: TimelineTrack = {
      ...track(1, { id: "a1", timelineOffset: audioOffset, trimEnd: audioLength }), type: "audio", id: "audio",
    };
    audio.clips[0].audioFadeIn = 1;
    const effects = new WeakMap<InterchangeClip, ClipAudioEffects>();
    const result = interchangeTracks(project([video, audio]), 30, effects);
    expect(result).toHaveLength(1);
    expect(result[0].clips[0].audio).toBe(false);
    expect(effects.get(result[0].clips[0])?.audioFadeIn).toBeUndefined();
  });

  it("falls back to the first link in interchange for an audible unmatched video piece", () => {
    const video = track(1, { timelineOffset: 2, trimEnd: 1 });
    const audio: TimelineTrack = { ...track(0.4, { id: "a1", trimEnd: 1 }), type: "audio", id: "audio" };
    expect(interchangeTracks(project([video, audio]), 30)[0].clips[0].volume).toBeCloseTo(0.4);
  });

  it("matches linked audio against the legacy video window in interchange", () => {
    const audio: TimelineTrack = {
      ...track(), type: "audio", id: "audio", clips: [
        track(0.3, { id: "late", timelineOffset: 3, trimEnd: 2 }).clips[0],
        track(0.7, { id: "window", trimEnd: 3, audioFadeIn: 2 }).clips[0],
      ],
    };
    const effects = new WeakMap<InterchangeClip, ClipAudioEffects>();
    const result = interchangeTracks({ ...project([audio]), trimStart: 2 }, 30, effects);
    expect(result[0].clips[0].volume).toBeCloseTo(0.7);
    expect(effects.get(result[0].clips[0])?.audioFadeIn).toBe(2);
  });

  it("keeps a muted video clip silent in export when its only same-source audio ends at the cut", () => {
    const video = track(1, { id: "v1", duration: 10 });
    video.clips.push({
      ...video.clips[0], id: "v2", trimStart: 5, trimEnd: 10, timelineOffset: 5,
    });
    const audio: TimelineTrack = { ...track(1, { id: "a1", duration: 10 }), type: "audio", id: "audio" };
    const muted = toggleClipMute([video, audio], "v2", undefined, video.id);
    expect(muted).toMatchObject({ changed: true, muted: true, nextVolume: 0 });
    expect(muted.tracks[1].clips[0].volume).toBe(1);

    const plan = buildRenderPlan({ ...project(muted.tracks), duration: 10, trimEnd: 10 }, {
      quality: "high", fps: 30, codec: "h264",
    });
    const audible = plan.audioLayers.flatMap(layer => layer.segments).filter(segment => segment.gain > 0);
    expect(audible.some(({ start, end }) => start < 10 && end > 5)).toBe(false);
    expect(audible).toEqual(expect.arrayContaining([expect.objectContaining({ start: 0, end: 5 })]));
  });

  it("keeps v2 silent when floating-point drift makes touching audio appear to overlap", () => {
    const video = track(1, { id: "v2", timelineOffset: 0.3, trimStart: 0, trimEnd: 1 });
    const audio: TimelineTrack = {
      ...track(1, { id: "a1", timelineOffset: 0.1, trimStart: 0, trimEnd: 0.2 }),
      type: "audio", id: "audio",
    };
    const muted = toggleClipMute([video, audio], "v2", undefined, video.id);
    expect(muted).toMatchObject({ changed: true, muted: true, nextVolume: 0 });
    expect(muted.tracks[1].clips[0].volume).toBe(1);

    const plan = buildRenderPlan(project(muted.tracks), { quality: "high", fps: 30, codec: "h264" });
    const audible = plan.audioLayers.flatMap(layer => layer.segments)
      .filter(({ gain, start, end }) => gain > 0 && start < 1.3 && end > 0.3);
    expect(audible).toEqual([]);
  });

  it.each([
    { intervals: [[0, 5], [2, 5]], expected: 0.7 },
    { intervals: [[1, 3], [3, 5]], expected: 0.7 },
    { intervals: [[0, 1], [1, 2]], expected: 0.3 },
  ])("prefers exact, then largest overlap, then first link for $intervals", ({ intervals, expected }) => {
    const video = track(1, { timelineOffset: 2, trimStart: 2 });
    const audio: TimelineTrack = {
      ...track(), type: "audio", id: "audio",
      clips: intervals.map(([start, end], i) => track(i ? 0.7 : 0.3, {
        id: String(i), timelineOffset: start, trimEnd: end - start,
      }).clips[0]),
    };
    const plan = buildRenderPlan(project([video, audio]), { quality: "high", fps: 30, codec: "h264" });
    expect(plan.audioLayers[0].segments[0].gain).toBeCloseTo(expected);
  });

  it.each([1, 0])("blocks muting video piece %i when audio spans both pieces", index => {
    const [video, audio] = createDefaultTracks("file:///v.mp4", 5);
    const tracks = [...splitAllTracksAtPlayhead([video], 2).tracks, audio];
    const id = tracks[0].clips[index].id;
    expect(resolveClipMuteTargets(tracks, id).reason).toBe("partial-audio-overlap");
    const result = toggleClipMute(tracks, id);
    expect(result).toMatchObject({ changed: false, reason: "partial-audio-overlap" });
    expect(result.tracks).toBe(tracks);
    expect(evaluatePreviewAudioVolume(tracks, 1).volume).toBeGreaterThan(0);
    expect(evaluatePreviewAudioVolume(tracks, 3).volume).toBeGreaterThan(0);
  });

  it("syncs overlapping audio pieces, excluding touching clips, other sources and BGM", () => {
    const video = track(0.65, { timelineOffset: 2, trimEnd: 3 });
    const audio: TimelineTrack = { ...track(), type: "audio", id: "a", clips: [
      track(0.2, { id: "before", trimEnd: 2 }).clips[0],
      track(0.3, { id: "first", timelineOffset: 2, trimEnd: 1 }).clips[0],
      track(0.4, { id: "second", timelineOffset: 3, trimStart: 1, trimEnd: 3 }).clips[0],
      track(0.5, { id: "after", timelineOffset: 5 }).clips[0],
      track(0.6, { id: "other", sourceUri: "other" }).clips[0],
    ] };
    const tracks: TimelineTrack[] = [video, audio, { ...audio, id: "music", type: "bgm", isLocked: true }];
    const muted = toggleClipMute(tracks, "v");
    expect(muted.tracks[1].clips.map(c => c.volume)).toEqual([0.2, 0, 0, 0.5, 0.6]);
    expect(muted.tracks[2]).toBe(tracks[2]);
    expect(isClipAudioMuted([video, muted.tracks[1]], "v")).toBe(true);
    expect(isClipAudioMuted([muted.tracks[0], audio], "v")).toBe(false);
    expect(toggleClipMute(muted.tracks, "v", new Map(muted.rememberedEntries)).tracks).toEqual(tracks);
  });

  it("blocks the whole operation for locked or compound linked audio", () => {
    const [video, audio] = createDefaultTracks("file:///v.mp4", 5);
    const id = video.clips[0].id;
    audio.isLocked = true;
    const tracks = [video, audio];
    expect(toggleClipMute(tracks, id)).toEqual({ tracks, changed: false, reason: "locked" });
    audio.isLocked = false;
    audio.clips[0].compound = { label: "Group", clips: [] };
    expect(toggleClipMute(tracks, id)).toEqual({ tracks, changed: false, reason: "compound" });
    expect(video.clips[0].volume).toBe(1);
  });

  it("restores duplicate clip IDs independently by track", () => {
    const tracks = [{ ...track(), id: "A" }, { ...track(0.3), id: "B" }];
    const a = toggleClipMute(tracks, "v", undefined, "A");
    const b = toggleClipMute(a.tracks, "v", undefined, "B");
    const saved = new Map([...(a.rememberedEntries ?? []), ...(b.rememberedEntries ?? [])]);
    expect(saved.get(clipMuteKey("A", "v"))).toBe(0.65);
    expect(saved.get(clipMuteKey("B", "v"))).toBe(0.3);
    const first = toggleClipMute(b.tracks, "v", saved, "A");
    expect(first.tracks[1].clips[0].volume).toBe(0);
    expect(toggleClipMute(first.tracks, "v", saved, "B").tracks).toEqual(tracks);
  });

  it("undoes each toggle in one step and restores 0.65 again after undoing unmute", () => {
    const input = project([track()]);
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [input], currentProject: input, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const result = toggleClipMute(input.tracks!, "v");
    const saved = rememberClipVolumes(new Map(), result);
    const muted = editorReducer(state, { type: "UPDATE_TRACKS", updater: () => result.tracks });
    const unmute = toggleClipMute(muted.currentProject!.tracks!, "v", saved);
    const afterUnmute = rememberClipVolumes(saved, unmute);
    const restored = editorReducer(muted, { type: "UPDATE_TRACKS", updater: () => unmute.tracks });
    expect(restored.past).toHaveLength(2);
    expect(restored.currentProject?.tracks).toStrictEqual(input.tracks);
    const undone = editorReducer(restored, { type: "UNDO" });
    expect(undone.currentProject?.tracks?.[0].clips[0].volume).toBe(0);
    expect(toggleClipMute(undone.currentProject!.tracks!, "v", afterUnmute).nextVolume).toBe(0.65);
    expect(editorReducer(undone, { type: "UNDO" }).currentProject?.tracks).toStrictEqual(input.tracks);
  });
});
