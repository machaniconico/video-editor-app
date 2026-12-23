import { describe, expect, it, vi } from "vitest";
import { copySelectedClips, cutSelectedClips, pasteClipsAtPlayhead, type ClipClipboardPayload } from "../lib/clip-clipboard";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
vi.mock("expo-audio", () => ({}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

function clip(id: string, timelineOffset = 0, duration = 2): TimelineClip {
  return { id, name: id, sourceUri: "source.mp4", duration, trimStart: 0, trimEnd: duration, timelineOffset, speed: 1, volume: 1 };
}

function track(id: string, type: TimelineTrack["type"], clips: TimelineClip[] = [], isLocked = false): TimelineTrack {
  return { id, type, label: id, clips, isLocked, isMuted: false, isSolo: false, volume: 1, color: "#fff" };
}

function compoundClip(id: string, child: TimelineClip): TimelineClip {
  return { ...clip(id), compound: { label: id, clips: [child] } };
}

describe("copySelectedClips", () => {
  it("copies a single locked clip without sharing nested data", () => {
    const child = { ...clip("child"), crop: { top: 1, right: 0, bottom: 0, left: 0 } };
    const original = { ...compoundClip("compound", child), timelineOffset: 4 };
    const tracks = [track("locked", "video", [original], true)];
    const result = copySelectedClips(tracks, new Map([["locked", new Set(["compound"])]]));

    expect(result).toEqual({
      operation: "copy",
      entries: [{ sourceTrackId: "locked", trackType: "video", clip: original, relativeOffset: 0 }],
    });
    expect(result?.entries[0].clip).not.toBe(original);
    child.crop.top = 10;
    original.compound?.clips.pop();
    expect(result?.entries[0].clip.compound?.clips[0].crop?.top).toBe(1);
  });

  it("preserves spacing across tracks using the earliest selected clip", () => {
    const tracks = [
      track("video", "video", [clip("later", 7), clip("unselected", 0), clip("middle", 5)]),
      track("audio", "audio", [clip("earliest", 3)], true),
    ];
    const result = copySelectedClips(tracks, new Map([
      ["video", new Set(["later", "middle"])], ["audio", new Set(["earliest"])],
    ]));
    expect(result?.entries.map(({ clip, relativeOffset }) => [clip.id, relativeOffset])).toEqual([
      ["later", 4], ["middle", 2], ["earliest", 0],
    ]);
    expect(copySelectedClips(tracks, new Map([["video", new Set(["missing"])]]))).toBeNull();
  });
});

describe("cutSelectedClips", () => {
  it("cuts a single unlocked clip and leaves the original tracks intact", () => {
    const original = clip("cut", 5);
    const keep = clip("keep", 8);
    const tracks = [track("video", "video", [original, keep])];
    const result = cutSelectedClips(tracks, new Map([["video", new Set(["cut"])]]));

    expect(result).toMatchObject({ cutCount: 1, skippedLockedCount: 0, clipboard: { operation: "cut" } });
    expect(result.clipboard?.entries[0]).toEqual({ sourceTrackId: "video", trackType: "video", clip: original, relativeOffset: 0 });
    expect(result.clipboard?.entries[0].clip).not.toBe(original);
    expect(result.tracks[0].clips).toEqual([keep]);
    expect(tracks[0].clips).toEqual([original, keep]);
  });

  it("cuts across unlocked tracks while counting locked clips and excluding them from the offsets", () => {
    const tracks = [
      track("video", "video", [clip("shared", 6)]),
      track("locked", "video", [clip("shared", 0), clip("second-locked", 1)], true),
      track("audio", "audio", [clip("sound", 2)]),
    ];
    const result = cutSelectedClips(tracks, new Map([
      ["video", new Set(["shared"])],
      ["locked", new Set(["shared", "second-locked", "missing"])],
      ["audio", new Set(["sound"])],
    ]));

    expect(result).toMatchObject({ cutCount: 2, skippedLockedCount: 2, clipboard: { operation: "cut" } });
    expect(result.clipboard?.entries.map(entry => [entry.sourceTrackId, entry.relativeOffset])).toEqual([
      ["video", 4], ["audio", 0],
    ]);
    expect(result.tracks.map(row => row.clips.length)).toEqual([0, 2, 0]);
    expect(result.tracks[1]).toBe(tracks[1]);
  });

  it("keeps the track reference when only locked or missing clips are selected", () => {
    const tracks = [track("locked", "video", [clip("locked-clip")], true)];
    const result = cutSelectedClips(tracks, new Map([["locked", new Set(["locked-clip", "missing"])]]));
    expect(result.tracks).toBe(tracks);
    expect(result).toMatchObject({ clipboard: null, cutCount: 0, skippedLockedCount: 1 });
    expect(cutSelectedClips(tracks, null).tracks).toBe(tracks);
  });
});

describe("pasteClipsAtPlayhead", () => {
  it("pastes a single clip at the playhead onto the preferred compatible track", () => {
    const tracks = [track("audio", "audio", [clip("voice", 9)]), track("music", "bgm")];
    const clipboard = copySelectedClips(tracks, new Map([["audio", new Set(["voice"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 12, "music", index => `new-${index}`);

    expect(result.pastedCount).toBe(1);
    expect(result.skippedCount).toBe(0);
    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[1].clips).toMatchObject([{ id: "new-0", timelineOffset: 12 }]);
    expect(tracks[1].clips).toEqual([]);
    expect(result.firstPasted).toEqual({ trackId: "music", clipId: "new-0" });
    expect(result.pastedSelection).toEqual(new Map([["music", new Set(["new-0"])]]));
  });

  it("preserves separate source tracks and shares the playhead origin for a multi-track selection", () => {
    const tracks = [
      track("first", "video", [clip("later", 5)]),
      track("second", "video", [clip("earlier", 1)]),
      track("preferred", "video"),
    ];
    const clipboard = copySelectedClips(tracks, new Map([
      ["first", new Set(["later"])], ["second", new Set(["earlier"])],
    ]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 10, "preferred", index => `new-${index}`);

    expect(result.pastedCount).toBe(2);
    expect(result.tracks.map(row => row.clips.map(item => item.timelineOffset))).toEqual([[5, 14], [1, 10], []]);
    expect(result.pastedSelection).toEqual(new Map([
      ["first", new Set(["new-0"])], ["second", new Set(["new-1"])],
    ]));
  });

  it.each(["deleted", "locked", "replaced"] as const)("falls back to the first unlocked compatible track when the source is %s", status => {
    const source = track("source", "video", [clip("clip")]);
    const clipboard = copySelectedClips([source], new Map([["source", new Set(["clip"])]]));
    const tracks = [track("audio", "audio"), track("locked", "video", [], true), track("first", "video"), track("second", "video")];
    if (status === "locked") tracks.unshift({ ...source, isLocked: true });
    if (status === "replaced") tracks.unshift(track("source", "audio"));

    const result = pasteClipsAtPlayhead(tracks, clipboard, 6, "locked");
    expect(result.pastedCount).toBe(1);
    expect(result.firstPasted?.trackId).toBe("first");
    expect(result.tracks.find(row => row.id === "first")?.clips[0].timelineOffset).toBe(6);
  });

  it("skips incompatible entries and leaves tracks unchanged when no destination exists", () => {
    const source = [track("video", "video", [clip("visual", 2)]), track("audio", "audio", [clip("sound", 5)])];
    const clipboard = copySelectedClips(source, new Map([["video", new Set(["visual"])], ["audio", new Set(["sound"])]]));
    const audioOnly = [track("audio", "audio")];
    const partial = pasteClipsAtPlayhead(audioOnly, clipboard, 4, "audio");
    expect(partial).toMatchObject({ pastedCount: 1, skippedCount: 1 });
    expect(partial.tracks[0].clips).toMatchObject([{ name: "sound", timelineOffset: 7 }]);

    const locked = [track("video", "video", [], true), track("audio", "audio", [], true)];
    const none = pasteClipsAtPlayhead(locked, clipboard, 4);
    expect(none.tracks).toBe(locked);
    expect(none).toMatchObject({ pastedCount: 0, skippedCount: 2, firstPasted: null });
    expect(none.pastedSelection.size).toBe(0);
  });

  it.each([-3, NaN, Infinity])("clamps playhead %s to zero", playhead => {
    const tracks = [track("video", "video", [clip("first", 8), clip("second", 11)])];
    const clipboard = copySelectedClips(tracks, new Map([["video", new Set(["first", "second"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, playhead);
    expect(result.tracks[0].clips.map(item => item.timelineOffset)).toEqual([0, 3, 8, 11]);
  });

  it("moves an overlapping video paste to the end of the existing clip", () => {
    const tracks = [track("video", "video", [clip("original")])];
    const clipboard = copySelectedClips(tracks, new Map([["video", new Set(["original"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0, null, () => "pasted");

    expect(result.tracks[0].clips).toMatchObject([
      { id: "original", timelineOffset: 0 }, { id: "pasted", timelineOffset: 2 },
    ]);
  });

  it("places unsorted video clips in chronological order after the originals", () => {
    const tracks = [track("video", "video", [
      { ...clip("A", 2), sourceUri: "A.mp4" }, { ...clip("B", 0), sourceUri: "B.mp4" },
    ])];
    const clipboard = copySelectedClips(tracks, new Map([["video", new Set(["A", "B"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0);

    expect(result.tracks[0].clips.slice(2)).toMatchObject([
      { name: "B", sourceUri: "B.mp4", timelineOffset: 4 },
      { name: "A", sourceUri: "A.mp4", timelineOffset: 6 },
    ]);
  });

  it("keeps a shorter video after its predecessor even when it fits in an earlier gap", () => {
    const source = track("video", "video", [clip("B", 100, 4), clip("A", 104, 1)]);
    const clipboard = copySelectedClips([source], new Map([["video", new Set(["B", "A"])]]));
    const tracks = [track("video", "video", [clip("first", 1, 1), clip("second", 5.5, 3.5)])];
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0);

    expect(result.tracks[0].clips.slice(2)).toMatchObject([
      { name: "B", timelineOffset: 9 }, { name: "A", timelineOffset: 13 },
    ]);
  });

  it("preserves start order across video tracks when the first cut clip is delayed", () => {
    const tracks = [
      track("v1", "video", [clip("A", 0, 2), clip("X", 2, 8)]),
      track("v2", "video", [clip("Y", 0, 3), clip("B", 4, 2)]),
    ];
    const cut = cutSelectedClips(tracks, new Map([["v1", new Set(["A"])], ["v2", new Set(["B"])]]));
    const result = pasteClipsAtPlayhead(cut.tracks, cut.clipboard, 2);

    expect(result.tracks).toMatchObject([
      { id: "v1", clips: [{ name: "X", timelineOffset: 2 }, { name: "A", timelineOffset: 10 }] },
      { id: "v2", clips: [{ name: "Y", timelineOffset: 0 }, { name: "B", timelineOffset: 10 }] },
    ]);
    const [x, a] = result.tracks[0].clips;
    const [y, b] = result.tracks[1].clips;
    expect(a.timelineOffset).toBeLessThanOrEqual(b.timelineOffset);
    expect(a.timelineOffset).toBeGreaterThanOrEqual(x.timelineOffset + x.duration);
    expect(b.timelineOffset).toBeGreaterThanOrEqual(y.timelineOffset + y.duration);
  });

  it("uses a free unlocked video track at the playhead before shifting the paste", () => {
    const tracks = [track("v1", "video", [clip("original")]), track("locked", "video", [], true), track("v2", "video")];
    const clipboard = copySelectedClips(tracks, new Map([["v1", new Set(["original"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0, "v1", () => "pasted");

    expect(result.tracks[0]).toBe(tracks[0]);
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(result.tracks[2].clips).toMatchObject([{ id: "pasted", timelineOffset: 0 }]);
    expect(result.firstPasted).toEqual({ trackId: "v2", clipId: "pasted" });
    expect(result.pastedSelection).toEqual(new Map([["v2", new Set(["pasted"])]]));
  });

  it("keeps parallel video pastes at the playhead when the first takes the second's track", () => {
    const tracks = [
      track("v1", "video", [clip("A", 0, 2), clip("X", 2, 8)]),
      track("v2", "video", [clip("Y", 0, 2)]),
      track("v3", "video"),
    ];
    const clipboard = copySelectedClips(tracks, new Map([["v1", new Set(["A"])], ["v2", new Set(["Y"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 2);

    expect(result.tracks).toMatchObject([
      { id: "v1", clips: [{ name: "A", timelineOffset: 0 }, { name: "X", timelineOffset: 2 }] },
      { id: "v2", clips: [{ name: "Y", timelineOffset: 0 }, { name: "A", timelineOffset: 2 }] },
      { id: "v3", clips: [{ name: "Y", timelineOffset: 2 }] },
    ]);
    const [y, pastedA] = result.tracks[1].clips;
    expect(pastedA.timelineOffset).toBeGreaterThanOrEqual(y.timelineOffset + y.duration);
  });

  it("allows a video paste to touch an existing clip on the resolved track", () => {
    const tracks = [track("v1", "video", [clip("original")]), track("v2", "video")];
    const clipboard = copySelectedClips(tracks, new Map([["v1", new Set(["original"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 2, null, () => "pasted");

    expect(result.tracks[0].clips[1]).toMatchObject({ id: "pasted", timelineOffset: 2 });
    expect(result.tracks[1]).toBe(tracks[1]);
  });

  it("fits a video paste into the first available gap using clip playback speed", () => {
    const tracks = [track("video", "video", [clip("later", 4.5), { ...clip("fast"), speed: 2 }, clip("middle", 1)])];
    const clipboard = copySelectedClips(tracks, new Map([["video", new Set(["fast"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0, null, () => "pasted");

    expect(result.tracks[0].clips.map(({ id, timelineOffset }) => [id, timelineOffset])).toEqual([
      ["fast", 0], ["middle", 1], ["pasted", 3], ["later", 4.5],
    ]);
  });

  it.each(["locked", "removed"] as const)("keeps simultaneous video pastes separate when the second source is %s", status => {
    const first = track("v1", "video", [clip("first")]);
    const second = track("v2", "video", [clip("second")]);
    const clipboard = copySelectedClips([first, second], new Map([
      ["v1", new Set(["first"])], ["v2", new Set(["second"])],
    ]));
    const tracks = status === "locked" ? [first, { ...second, isLocked: true }] : [first];
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0, null, index => `pasted-${index}`);

    expect(result).toMatchObject({ pastedCount: 2, skippedCount: 0 });
    expect(result.tracks[0].clips).toMatchObject([
      { id: "first", timelineOffset: 0 }, { id: "pasted-0", timelineOffset: 2 }, { id: "pasted-1", timelineOffset: 4 },
    ]);
    expect(result.tracks[1]).toBe(tracks[1]);
  });

  it.each(["audio", "bgm"] as const)("allows overlapping pastes on a %s track", type => {
    const tracks = [track("sound", type, [clip("original")])];
    const clipboard = copySelectedClips(tracks, new Map([["sound", new Set(["original"])]]));
    const result = pasteClipsAtPlayhead(tracks, clipboard, 0, null, () => "pasted");

    expect(result.tracks[0].clips).toMatchObject([
      { id: "original", timelineOffset: 0 }, { id: "pasted", timelineOffset: 0 },
    ]);
  });

  it("allocates unique IDs and independent data for each paste, including nested compound clips", () => {
    const child = { ...clip("child", 1), crop: { top: 1, right: 0, bottom: 0, left: 0 } };
    const original = compoundClip("root", compoundClip("middle", child));
    const tracks = [
      track("video", "video", [original]),
      track("other", "video", [compoundClip("existing", clip("taken"))], true),
    ];
    const clipboard = copySelectedClips(tracks, new Map([["video", new Set(["root"])]]));
    const first = pasteClipsAtPlayhead(tracks, clipboard, 5, null, () => "taken");
    const second = pasteClipsAtPlayhead(first.tracks, clipboard, 8, null, () => "taken");
    const pastedFirst = second.tracks[0].clips[1];
    const pastedSecond = second.tracks[0].clips[2];
    const firstChild = pastedFirst.compound!.clips[0].compound!.clips[0];
    const secondChild = pastedSecond.compound!.clips[0].compound!.clips[0];

    expect([pastedFirst.id, pastedFirst.compound?.clips[0].id, firstChild.id]).toEqual(["taken_1", "taken_2", "taken_3"]);
    expect([pastedSecond.id, pastedSecond.compound?.clips[0].id, secondChild.id]).toEqual(["taken_4", "taken_5", "taken_6"]);
    expect(secondChild.timelineOffset).toBe(1);
    firstChild.crop!.top = 30;
    expect(secondChild.crop?.top).toBe(1);
    expect(child.crop.top).toBe(1);
    expect(clipboard?.entries[0].clip.compound?.clips[0].compound?.clips[0]).toMatchObject({ id: "child", crop: { top: 1 } });
  });

  it("keeps the track reference for an absent or empty clipboard", () => {
    const tracks = [track("video", "video")];
    const cases: (ClipClipboardPayload | null | undefined)[] = [null, undefined, { operation: "copy", entries: [] }];
    for (const clipboard of cases) {
      const result = pasteClipsAtPlayhead(tracks, clipboard, 7);
      expect(result.tracks).toBe(tracks);
      expect(result).toMatchObject({ pastedCount: 0, skippedCount: 0, firstPasted: null });
      expect(result.pastedSelection.size).toBe(0);
    }
  });

  it("records cut and paste as separate undo steps in the editor reducer", () => {
    const tracks = [track("video", "video", [clip("original", 2)])];
    const project: VideoProject = {
      id: "project", title: "test", videoUri: "source.mp4", thumbnailUri: null, duration: 2,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 2, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const selection = new Map([["video", new Set(["original"])]]);
    const { clipboard } = cutSelectedClips(tracks, selection);
    const cut = editorReducer(state, { type: "UPDATE_TRACKS", updater: rows => cutSelectedClips(rows, selection).tracks });
    const pasted = editorReducer(cut, {
      type: "UPDATE_TRACKS", updater: rows => pasteClipsAtPlayhead(rows, clipboard, 6, null, () => "original").tracks,
    });
    expect(cut.currentProject?.tracks?.[0].clips).toEqual([]);
    expect(pasted.currentProject?.tracks?.[0].clips).toMatchObject([{ id: "original_1", timelineOffset: 6 }]);
    expect(pasted.past).toHaveLength(2);
    const undoPaste = editorReducer(pasted, { type: "UNDO" });
    expect(undoPaste.currentProject?.tracks).toEqual(cut.currentProject?.tracks);
    expect(editorReducer(undoPaste, { type: "UNDO" }).currentProject?.tracks).toEqual(tracks);
    expect(editorReducer(undoPaste, { type: "REDO" }).currentProject?.tracks).toEqual(pasted.currentProject?.tracks);
  });
});
