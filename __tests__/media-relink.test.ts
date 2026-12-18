import { afterEach, describe, expect, it, vi } from "vitest";
import { editorReducer, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { deriveEditorState, editFirstVideoClip } from "../lib/editor-sync";
import {
  buildRelinkSyncPayload,
  collectProjectMediaRefs,
  defaultCheckMediaExists,
  detectMissingMedia,
  relinkProjectMedia,
  relinkTracks,
} from "../lib/media-relink";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));

const clip = (id: string, sourceUri: string, extra: Partial<TimelineClip> = {}): TimelineClip => ({
  id, sourceUri, name: id, duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1, ...extra,
});
const track = (id: string, type: TimelineTrack["type"], clips: TimelineClip[]): TimelineTrack => ({
  id, type, label: id, clips, isMuted: false, isSolo: false, volume: 1, color: "#000",
});

function makeProject(): VideoProject {
  return {
    id: "p", title: "t", videoUri: "file:///main.mp4", thumbnailUri: null, duration: 10,
    createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [],
    bgmTrack: { id: "b", title: "bgm", category: "c", uri: "file:///bgm.mp3", duration: 30, volume: 1 },
    speed: 1, frameLayout: "single", frameSlots: [],
    voiceOvers: [{ uri: "file:///vo.m4a", startTime: 0, duration: 3, volume: 1 }],
    tracks: [
      track("V1", "video", [
        clip("main", "file:///main.mp4"),
        clip("cmp", "file:///cmp-outer.mp4", {
          compound: { label: "c", clips: [clip("inner", "file:///inner.mp4"), clip("inner-main", "file:///main.mp4")] },
        }),
      ]),
      track("A1", "audio", [clip("sfx", "file:///sfx.wav"), clip("blank", "  ")]),
      track("B1", "bgm", [clip("song", "file:///bgm.mp3")]),
    ],
  };
}

describe("collectProjectMediaRefs", () => {
  it("collects deduplicated refs from every location with kinds and usages", () => {
    const refs = collectProjectMediaRefs(makeProject());
    const uris = refs.map((r) => r.uri);
    expect(uris).toEqual([
      "file:///main.mp4", "file:///cmp-outer.mp4", "file:///inner.mp4", "file:///sfx.wav", "file:///bgm.mp3", "file:///vo.m4a",
    ]);
    const byUri = Object.fromEntries(refs.map((r) => [r.uri, r]));
    expect(byUri["file:///main.mp4"].kind).toBe("video");
    expect(byUri["file:///main.mp4"].usages[0]).toBe("メイン動画");
    expect(byUri["file:///main.mp4"].usages.length).toBeGreaterThan(1);
    expect(byUri["file:///inner.mp4"].kind).toBe("video");
    expect(byUri["file:///sfx.wav"].kind).toBe("audio");
    expect(byUri["file:///bgm.mp3"].kind).toBe("audio");
    expect(byUri["file:///bgm.mp3"].usages).toContain("BGM");
    expect(byUri["file:///vo.m4a"].usages).toEqual(["ナレーション"]);
  });

  it("tolerates missing optional fields and empty uris", () => {
    const project = { ...makeProject(), videoUri: "", bgmTrack: null, voiceOvers: undefined, tracks: [] } as VideoProject;
    expect(collectProjectMediaRefs(project)).toEqual([]);
  });

  it("reads nested compound.tracks defensively", () => {
    const base = makeProject();
    const nested = clip("n", "file:///x.mp4", { compound: { label: "c", clips: [], tracks: [track("T", "video", [clip("deep", "file:///deep.mp4")])] } as never });
    const refs = collectProjectMediaRefs({ ...base, tracks: [track("V", "video", [nested])] });
    expect(refs.map((r) => r.uri)).toContain("file:///deep.mp4");
  });
});

describe("frameSlots", () => {
  const withSlots = (): VideoProject => ({
    ...makeProject(),
    frameSlots: [
      { id: "s1", videoUri: "file:///slot1.mp4", thumbnailUri: null, duration: 4 },
      { id: "s2", videoUri: "file:///main.mp4", thumbnailUri: null, duration: 4 },
    ],
  });

  it("collects frame slot videos with kind and usage", () => {
    const refs = collectProjectMediaRefs(withSlots());
    const slot = refs.find((r) => r.uri === "file:///slot1.mp4");
    expect(slot).toEqual({ uri: "file:///slot1.mp4", usages: ["フレームスロット"], kind: "video" });
    expect(refs.find((r) => r.uri === "file:///main.mp4")?.usages).toContain("フレームスロット");
  });

  it("relinks frame slot videos immutably", () => {
    const project = withSlots();
    const snapshot = JSON.stringify(project);
    const { project: next, replacedCount } = relinkProjectMedia(project, "file:///slot1.mp4", "file:///new.mp4");
    expect(replacedCount).toBe(1);
    expect(JSON.stringify(project)).toBe(snapshot);
    expect(next.frameSlots[0].videoUri).toBe("file:///new.mp4");
    expect(next.frameSlots[1]).toBe(project.frameSlots[1]);
    const shared = relinkProjectMedia(project, "file:///main.mp4", "file:///new.mp4");
    expect(shared.replacedCount).toBe(4); // videoUri + V1 main + compound child + slot s2
    expect(shared.project.frameSlots[1].videoUri).toBe("file:///new.mp4");
  });
});

describe("detectMissingMedia", () => {
  it("returns only missing refs in stable order for a sync checker", async () => {
    const missing = await detectMissingMedia(makeProject(), (uri) => !uri.includes("inner") && !uri.includes("sfx"));
    expect(missing.map((r) => r.uri)).toEqual(["file:///inner.mp4", "file:///sfx.wav"]);
  });

  it("supports async checkers and treats thrown / rejected errors as missing", async () => {
    const missing = await detectMissingMedia(makeProject(), async (uri) => {
      if (uri.endsWith("bgm.mp3")) throw new Error("boom");
      if (uri.endsWith("vo.m4a")) return Promise.reject(new Error("nope"));
      return true;
    });
    expect(missing.map((r) => r.uri)).toEqual(["file:///bgm.mp3", "file:///vo.m4a"]);
    const syncThrow = await detectMissingMedia(makeProject(), () => {
      throw new Error("sync");
    });
    expect(syncThrow).toHaveLength(6);
  });

  it("returns an empty list when everything exists", async () => {
    expect(await detectMissingMedia(makeProject(), () => true)).toEqual([]);
  });
});

describe("relinkProjectMedia", () => {
  it("replaces every exact match immutably across all locations", () => {
    const project = makeProject();
    const snapshot = JSON.stringify(project);
    const { project: next, replacedCount } = relinkProjectMedia(project, "file:///main.mp4", "file:///new.mp4");
    expect(replacedCount).toBe(3); // videoUri + V1 main clip + compound child
    expect(JSON.stringify(project)).toBe(snapshot);
    expect(next).not.toBe(project);
    expect(next.videoUri).toBe("file:///new.mp4");
    expect(next.tracks[0].clips[0].sourceUri).toBe("file:///new.mp4");
    expect(next.tracks[0].clips[1].compound?.clips[1].sourceUri).toBe("file:///new.mp4");
    expect(next.tracks[0].clips[1].compound?.clips[0].sourceUri).toBe("file:///inner.mp4");
    // untouched branches keep their references
    expect(next.tracks[1]).toBe(project.tracks[1]);
    expect(next.tracks[2]).toBe(project.tracks[2]);
    expect(next.voiceOvers).toBe(project.voiceOvers);
    expect(next.bgmTrack).toBe(project.bgmTrack);
  });

  it("relinks bgm and voice overs", () => {
    const project = makeProject();
    const bgm = relinkProjectMedia(project, "file:///bgm.mp3", "file:///new.mp3");
    expect(bgm.replacedCount).toBe(2); // bgmTrack + B1 clip
    expect(bgm.project.bgmTrack?.uri).toBe("file:///new.mp3");
    expect(bgm.project.tracks[2].clips[0].sourceUri).toBe("file:///new.mp3");
    const vo = relinkProjectMedia(project, "file:///vo.m4a", "file:///new.m4a");
    expect(vo.replacedCount).toBe(1);
    expect(vo.project.voiceOvers?.[0].uri).toBe("file:///new.m4a");
    expect(project.voiceOvers?.[0].uri).toBe("file:///vo.m4a");
  });

  it("relinks nested compound.tracks", () => {
    const base = makeProject();
    const nested = clip("n", "file:///x.mp4", { compound: { label: "c", clips: [], tracks: [track("T", "video", [clip("deep", "file:///deep.mp4")])] } as never });
    const project = { ...base, tracks: [track("V", "video", [nested])] };
    const { project: next, replacedCount } = relinkProjectMedia(project, "file:///deep.mp4", "file:///deep2.mp4");
    expect(replacedCount).toBe(1);
    const deep = (next.tracks[0].clips[0].compound as unknown as { tracks: TimelineTrack[] }).tracks[0].clips[0];
    expect(deep.sourceUri).toBe("file:///deep2.mp4");
  });

  it("returns the original project reference for no-op requests", () => {
    const project = makeProject();
    expect(relinkProjectMedia(project, "file:///main.mp4", "file:///main.mp4")).toEqual({ project, replacedCount: 0 });
    expect(relinkProjectMedia(project, "file:///main.mp4", "   ").project).toBe(project);
    expect(relinkProjectMedia(project, "file:///main.mp4", "").replacedCount).toBe(0);
    const none = relinkProjectMedia(project, "file:///unknown.mp4", "file:///new.mp4");
    expect(none.project).toBe(project);
    expect(none.replacedCount).toBe(0);
  });
});

describe("defaultCheckMediaExists (web runtime)", () => {
  it("accepts remote/data/blob and rejects local file paths", async () => {
    expect(await defaultCheckMediaExists("https://example.com/a.mp4")).toBe(true);
    expect(await defaultCheckMediaExists("http://example.com/a.mp4")).toBe(true);
    expect(await defaultCheckMediaExists("data:video/mp4;base64,AAAA")).toBe(true);
    expect(await defaultCheckMediaExists("file:///videos/a.mp4")).toBe(false);
    expect(await defaultCheckMediaExists("")).toBe(false);
    expect(await defaultCheckMediaExists("data:")).toBe(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("probes blob: urls and treats expired / unreachable ones as missing", async () => {
    const cancel = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => ({ ok: true, body: { cancel } }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await defaultCheckMediaExists("blob:http://localhost/abc")).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("blob:http://localhost/abc");
    expect(cancel).toHaveBeenCalled();

    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, body: null })));
    expect(await defaultCheckMediaExists("blob:http://localhost/abc")).toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }));
    expect(await defaultCheckMediaExists("blob:http://localhost/expired")).toBe(false);
  });
});

describe("relinkTracks", () => {
  it("relinks clip and compound child uris and keeps identity when nothing matches", () => {
    const tracks = makeProject().tracks!;
    const next = relinkTracks(tracks, "file:///main.mp4", "file:///new.mp4");
    expect(next).not.toBe(tracks);
    expect(JSON.stringify(next)).not.toContain("file:///main.mp4");
    expect(next[0].clips[0].sourceUri).toBe("file:///new.mp4");
    expect(next[0].clips[1].compound?.clips[1].sourceUri).toBe("file:///new.mp4");
    expect(next[1]).toBe(tracks[1]);
    expect(relinkTracks(tracks, "file:///absent.mp4", "file:///new.mp4")).toBe(tracks);
    expect(relinkTracks(tracks, "file:///main.mp4", "  ")).toBe(tracks);
  });
});

describe("buildRelinkSyncPayload", () => {
  it("includes relinked frameSlots in the payload (blocker 1)", () => {
    const project = {
      ...makeProject(),
      frameSlots: [
        { id: "s1", videoUri: "file:///slot.mp4", thumbnailUri: null, duration: 4 },
        { id: "s2", videoUri: "file:///other.mp4", thumbnailUri: null, duration: 4 },
      ],
    };
    expect(collectProjectMediaRefs(project).map((r) => r.uri)).toContain("file:///slot.mp4");
    const { payload, replacedCount } = buildRelinkSyncPayload(project, undefined, "file:///slot.mp4", "file:///slot-new.mp4");
    expect(replacedCount).toBe(1);
    expect(payload.frameSlots?.map((s) => s.videoUri)).toEqual(["file:///slot-new.mp4", "file:///other.mp4"]);
    expect(Object.keys(payload)).toEqual(["frameSlots"]);
  });

  it("returns an empty payload when the uri is not referenced", () => {
    const { payload, replacedCount } = buildRelinkSyncPayload(makeProject(), undefined, "file:///absent.mp4", "file:///x.mp4");
    expect(replacedCount).toBe(0);
    expect(payload).toEqual({});
  });

  it("legacy project: relinks the derived fallback tracks so a later speed edit keeps the new uri (blocker 4)", () => {
    const { tracks: _omit, ...rest } = makeProject();
    const legacy = { ...rest, speed: 1.5, trimStart: 1, trimEnd: 8 } as unknown as VideoProject;
    const fallbackTracks = deriveEditorState(legacy).tracks;
    expect(JSON.stringify(fallbackTracks)).toContain("file:///main.mp4");

    const { payload, replacedCount } = buildRelinkSyncPayload(legacy, fallbackTracks, "file:///main.mp4", "file:///new.mp4");
    expect(replacedCount).toBeGreaterThanOrEqual(2);
    expect(payload.videoUri).toBe("file:///new.mp4");
    expect(payload.tracks).toBeDefined();
    expect(JSON.stringify(payload.tracks)).not.toContain("file:///main.mp4");

    // Reducer round trip: the relink sync, then a speed change that still passes the stale derived fallback.
    type State = Parameters<typeof editorReducer>[0];
    let s = editorReducer(
      { projects: [legacy], currentProject: null, isLoading: false, activePanel: "none", past: [], future: [],
        historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null } as State,
      { type: "SET_CURRENT_PROJECT", payload: legacy },
    );
    s = editorReducer(s, { type: "SYNC_CURRENT_PROJECT", payload });
    expect(s.currentProject?.speed).toBe(1.5);
    s = editorReducer(s, { type: "UPDATE_TRACKS", updater: (prev) => editFirstVideoClip(prev, { speed: 2 }), fallbackTracks });
    expect(s.currentProject?.videoUri).toBe("file:///new.mp4");
    expect(s.currentProject?.tracks?.[0].clips[0].speed).toBe(2);
    expect(JSON.stringify(s.currentProject?.tracks)).not.toContain("file:///main.mp4");
  });

  it("does not touch fallback tracks when the project already has tracks", () => {
    const project = makeProject();
    const stale = [track("X", "video", [clip("x", "file:///main.mp4")])];
    const { payload } = buildRelinkSyncPayload(project, stale, "file:///main.mp4", "file:///new.mp4");
    expect(payload.tracks).not.toBe(stale);
    expect(payload.tracks?.[0].id).toBe("V1");
  });
});
