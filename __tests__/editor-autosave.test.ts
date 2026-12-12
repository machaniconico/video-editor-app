import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const store = new Map<string, string>();
const getItem = vi.fn(async (k: string) => store.get(k) ?? null);
const setItem = vi.fn(async (k: string, v: string) => {
  store.set(k, v);
});
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: (k: string) => getItem(k), setItem: (k: string, v: string) => setItem(k, v) },
}));

import { createAutosaver, newProjectId, shouldAutosave, STORAGE_KEY } from "../lib/autosave";
import { applySilenceCutToTracks } from "../lib/audio-analysis";
import { editorReducer } from "../lib/editor-context";
import { buildApplyUpdates, buildSyncPayload, deriveEditorState, deriveForKey, editFirstVideoClip, legacyFromTracks, nudgeFirstClipTrim, pickSyncFields, presetFirstClipTrim, transitionPanelState, trimSteps } from "../lib/editor-sync";

type P = { id: string; title: string; trimEnd?: number };
const read = (): P[] => JSON.parse(store.get(STORAGE_KEY) ?? "[]");

beforeEach(() => {
  store.clear();
  getItem.mockClear();
  setItem.mockClear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("autosave", () => {
  it("AS-01: edit is written under STORAGE_KEY and reload returns edited fields", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "old", trimEnd: 30 }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "new", trimEnd: 12 });
    await vi.advanceTimersByTimeAsync(500);
    await s.flush();
    expect(read()).toEqual([{ id: "a", title: "new", trimEnd: 12 }]);
  });

  it("AS-02: rapid edits debounce into one write with the last edit", async () => {
    const s = createAutosaver<P>(500);
    for (let i = 1; i <= 5; i++) {
      s.schedule({ id: "a", title: `t${i}` });
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(500);
    await s.flush();
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(read()[0].title).toBe("t5");
  });

  it("AS-03: flush writes pending edit immediately (unmount / background)", async () => {
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "pending" });
    expect(setItem).not.toHaveBeenCalled();
    await s.flush();
    expect(read()[0].title).toBe("pending");
    await vi.advanceTimersByTimeAsync(1000);
    expect(setItem).toHaveBeenCalledTimes(1); // timer cancelled, no duplicate
    await s.flush(); // nothing pending
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  it("AS-04: saving one project keeps other projects intact", async () => {
    const others = [
      { id: "a", title: "A" },
      { id: "b", title: "B", trimEnd: 5 },
      { id: "c", title: "C" },
    ];
    store.set(STORAGE_KEY, JSON.stringify(others));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "b", title: "B2", trimEnd: 9 });
    await s.flush();
    expect(read()).toEqual([others[0], { id: "b", title: "B2", trimEnd: 9 }, others[2]]);
  });

  it("AS-05: setItem failure does not throw, warns, and leaves storage untouched", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const original = JSON.stringify([{ id: "a", title: "keep" }]);
    store.set(STORAGE_KEY, original);
    setItem.mockRejectedValueOnce(new Error("disk full"));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "x" });
    await expect(s.flush()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
    expect(store.get(STORAGE_KEY)).toBe(original);
    // later saves still work
    s.schedule({ id: "a", title: "y" });
    await s.flush();
    expect(read()[0].title).toBe("y");
    warn.mockRestore();
  });

  it("AS-06: delete during in-flight autosave does not resurrect the project", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }, { id: "b", title: "B" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "A edited" });
    const flushing = s.flush(); // in flight
    const removing = s.remove("b");
    await Promise.all([flushing, removing]);
    expect(read()).toEqual([{ id: "a", title: "A edited" }]);
    const removingA = s.remove("a");
    s.schedule({ id: "a", title: "late" });
    await Promise.all([removingA, s.flush()]);
    expect(read()).toEqual([]);
  });

  it("AS-07: pending edit to a deleted id is dropped", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }, { id: "b", title: "B" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "b", title: "B edited" });
    await s.remove("b");
    await vi.advanceTimersByTimeAsync(1000);
    await s.flush();
    await s.upsert({ id: "b", title: "B again" });
    expect(read()).toEqual([{ id: "a", title: "A" }]);
  });

  it("AS-08: stale whole-list callers cannot erase edits (remove/upsert read latest list)", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "A edited", trimEnd: 7 });
    await s.flush();
    await s.remove("zzz");
    await s.upsert({ id: "c", title: "C" });
    expect(read()).toEqual([{ id: "c", title: "C" }, { id: "a", title: "A edited", trimEnd: 7 }]);
    await s.remove("c");
    expect(read()).toEqual([{ id: "a", title: "A edited", trimEnd: 7 }]);
  });

  it("AS-09: per-id debounce, A and B scheduled within the window are both saved", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }, { id: "b", title: "B" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "A2" });
    await vi.advanceTimersByTimeAsync(100);
    s.schedule({ id: "b", title: "B2" });
    await s.flush();
    expect(read()).toEqual([{ id: "a", title: "A2" }, { id: "b", title: "B2" }]);
  });

  it("AS-10: first edit right after creation is persisted", async () => {
    const created: P = { id: "n", title: "new" };
    const s = createAutosaver<P>(500);
    await s.upsert(created);
    const edited = { ...created, trimEnd: 3 };
    expect(shouldAutosave(null, "n", 1)).toBe(true); // create + preset batched
    expect(shouldAutosave(null, "n", 0)).toBe(false); // plain open is not an edit
    expect(shouldAutosave("n", "n", 0)).toBe(true); // undo back to origin of same project
    s.schedule(edited);
    await s.flush();
    expect(read()).toEqual([edited]);
  });

  it("AS-11: SYNC_CURRENT_PROJECT commits local-only edits (apply-to-all tracks) as one undo entry", () => {
    const base: any = { id: "p", title: "t", tracks: [{ id: "t1", clips: [{ id: "c1" }, { id: "c2" }] }], markers: undefined };
    const state: any = { projects: [base], currentProject: base, past: [], future: [] };
    const same = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload: { markers: [], tracks: base.tracks } } as any);
    expect(same).toBe(state);
    const tracks = [{ id: "t1", clips: [{ id: "c1" }, { id: "c2", transition: { type: "fade", duration: 0.5 } }] }];
    const next: any = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload: { tracks } } as any);
    expect(next.currentProject.tracks).toEqual(tracks);
    expect(next.projects[0]).toBe(next.currentProject);
    expect(next.past).toEqual([base]); // pre-edit snapshot is undoable
  });

  const proj = (over: any = {}): any => ({
    id: "p", title: "t", videoUri: "v.mp4", thumbnailUri: null, duration: 30,
    createdAt: "c", updatedAt: "u", trimStart: 0, trimEnd: 30, filter: null, textOverlay: null,
    textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [],
    tracks: [
      { id: "v1", type: "video", label: "V", isMuted: false, isSolo: false, volume: 1, color: "#000",
        clips: [{ id: "c1", sourceUri: "v.mp4", name: "m", duration: 30, trimStart: 0, trimEnd: 30, timelineOffset: 0, speed: 1, volume: 1 }] },
    ],
    ...over,
  });
  const lookup = { filterName: () => "", bgm: () => undefined };
  const withSpeed = (tracks: any[], speed: number) =>
    tracks.map((t, i) => (i === 0 ? { ...t, clips: [{ ...t.clips[0], speed }] } : t));

  it("AS-12: staged speed (written into tracks) is persisted consistently with project.speed", () => {
    const base = proj();
    const state: any = { projects: [base], currentProject: base, past: [], future: [], historyRevision: 0 };
    const d = deriveEditorState(base);
    const baseline = pickSyncFields(d);
    // speed panel: setSpeed(2) + syncToVideoTrack({ speed: 2 }) -> tracks change, no Apply yet
    const local = { ...baseline, tracks: withSpeed(d.tracks, 2) };
    const payload = buildSyncPayload(local, baseline)!;
    const next: any = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload } as any);
    expect(next.currentProject.tracks[0].clips[0].speed).toBe(2);
    expect(next.currentProject.speed).toBe(2);
    // reopen: derived editor speed agrees with the stored project
    const reopened = deriveEditorState(JSON.parse(JSON.stringify(next.currentProject)));
    expect(reopened.speed).toBe(2);
    // Apply with a stale local `speed` still commits the track-derived value
    const upd = buildApplyUpdates({ ...reopened, speed: 1 }, lookup);
    expect(upd.speed).toBe(2);
  });

  it("AS-13: Apply uses latest panel values incl. effects, color & loudness", () => {
    const d = deriveEditorState(proj());
    const latest = {
      ...d,
      colorAdj: { ...d.colorAdj, brightness: 40 },
      effects: [{ type: "vhs" as const, intensity: 70 }],
      loudnessTarget: "broadcast" as const,
      selectedFilter: "mono",
      filterIntensity: 55,
    };
    const upd = buildApplyUpdates(latest, { filterName: (id) => (id === "mono" ? "モノクロ" : ""), bgm: () => undefined });
    expect(upd.colorAdjustments!.brightness).toBe(40);
    expect(upd.effects).toEqual([{ type: "vhs", intensity: 70 }]);
    expect(upd.loudnessSettings).toEqual({ target: "broadcast", targetLUFS: -24, truePeakLimit: -2 });
    expect(upd.filter).toEqual({ id: "mono", name: "モノクロ", intensity: 55 });
  });

  it("AS-14: undo then an unrelated edit does not resurrect undone data", () => {
    const A = proj({ markers: [{ id: "m1", time: 1, color: "#f00", label: "" }] });
    const B = { ...A, markers: [...A.markers, { id: "m2", time: 2, color: "#f00", label: "" }] };
    let state: any = { projects: [B], currentProject: B, past: [A], future: [], historyRevision: 0 };
    state = editorReducer(state, { type: "UNDO" } as any);
    expect(state.historyRevision).toBe(1); // editor re-derives local state on this signal
    const d = deriveEditorState(state.currentProject);
    expect(d.markers.map((m: any) => m.id)).toEqual(["m1"]);
    const baseline = pickSyncFields(d);
    const local = { ...baseline, tracks: withSpeed(d.tracks, 1.5) }; // unrelated edit
    const payload = buildSyncPayload(local, baseline)!;
    expect(payload).not.toHaveProperty("markers");
    state = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload } as any);
    expect(state.currentProject.markers.map((m: any) => m.id)).toEqual(["m1"]);
    expect(state.currentProject.tracks[0].clips[0].speed).toBe(1.5);
  });

  it("AS-15: a new edit after undo clears redo", () => {
    const A = proj();
    const B = proj({ title: "B" });
    let state: any = { projects: [B], currentProject: B, past: [A], future: [], historyRevision: 0 };
    state = editorReducer(state, { type: "UNDO" } as any);
    expect(state.future).toHaveLength(1);
    state = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload: { markers: [{ id: "x", time: 3, color: "#fff", label: "" }] } } as any);
    expect(state.future).toEqual([]);
    const edited = state.currentProject;
    const after = editorReducer(state, { type: "REDO" } as any);
    expect(after).toBe(state);
    expect(after.currentProject).toBe(edited);
  });

  it("AS-16: failed remove does not tombstone; later saves still work", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "pending edit" });
    setItem.mockRejectedValueOnce(new Error("disk full"));
    await s.remove("a");
    expect(read()).toEqual([{ id: "a", title: "A" }]);
    expect(s.isRemoved("a")).toBe(false);
    await s.flush(); // pending edit was not discarded
    expect(read()).toEqual([{ id: "a", title: "pending edit" }]);
    await s.upsert({ id: "a", title: "later" });
    expect(read()).toEqual([{ id: "a", title: "later" }]);
    warn.mockRestore();
  });

  it("AS-17: a load resolved after a delete does not show the deleted project", async () => {
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "A" }, { id: "b", title: "B" }]));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    getItem.mockImplementationOnce(async (k: string) => {
      const v = store.get(k) ?? null; // read happens before the delete
      await gate;
      return v;
    });
    const s = createAutosaver<P>(500);
    const loading = s.load();
    const removing = s.remove("a");
    release();
    const loaded = await loading;
    await removing;
    expect(loaded).toEqual([{ id: "b", title: "B" }]);
    expect(await s.load()).toEqual([{ id: "b", title: "B" }]);
  });

  it("AS-19: opening a legacy project (no tracks) causes no write", () => {
    const legacy = proj({ tracks: undefined, speed: 1.5, trimStart: 2, trimEnd: 20 });
    const state: any = { projects: [legacy], currentProject: legacy, past: [], future: [], historyRevision: 0 };
    expect(shouldAutosave(null, legacy.id, 0)).toBe(false);
    const d = deriveEditorState(legacy);
    expect(d.tracks.length).toBeGreaterThan(0);
    expect(d.speed).toBe(1.5); // default tracks honor legacy speed/trim
    expect(d.trimStart).toBe(2);
    // first sync run (before derivation) and runs after derivation produce nothing
    expect(buildSyncPayload(pickSyncFields(d), null)).toBeNull();
    const baseline = pickSyncFields(d);
    expect(buildSyncPayload({ ...baseline }, baseline)).toBeNull();
    // a SYNC carrying only empty-equivalent values is a no-op
    expect(editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload: { markers: [] } } as any)).toBe(state);
    expect(legacy.tracks).toBeUndefined();
  });

  it("AS-22: any sync (e.g. adding a marker) derives project speed/trim from the first clip", () => {
    const base = proj({ speed: 1 });
    base.tracks = withSpeed(base.tracks, 2);
    const state: any = { projects: [base], currentProject: base, past: [], future: [], historyRevision: 0 };
    const d = deriveEditorState(base);
    const baseline = pickSyncFields(d);
    const local = { ...baseline, markers: [{ id: "m", time: 1, color: "#fff", label: "" }] };
    const payload = buildSyncPayload(local, baseline)!;
    expect(payload).not.toHaveProperty("tracks");
    const next: any = editorReducer(state, { type: "SYNC_CURRENT_PROJECT", payload } as any);
    expect(next.currentProject.speed).toBe(2);
    expect(next.currentProject.markers).toHaveLength(1);
  });

  it("AS-23: deselecting a saved BGM and pressing Apply clears it", () => {
    const saved = proj({ bgmTrack: { id: "pop1", title: "Happy Vibes", category: "ポップ", uri: "", duration: 120, volume: 0.7 } });
    const d = deriveEditorState(saved);
    expect(d.selectedBgm).toBe("pop1");
    const upd = buildApplyUpdates({ ...d, selectedBgm: null }, lookup);
    expect(upd).toHaveProperty("bgmTrack", null);
  });

  it("AS-24: trim control reads and writes the same (first) clip, clamped trimStart <= trimEnd", () => {
    const clip = (id: string, trimStart: number, trimEnd: number) =>
      ({ id, sourceUri: "v", name: id, duration: 10, trimStart, trimEnd, timelineOffset: 0, speed: 1, volume: 1 });
    const tracks: any[] = [
      { id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: true, clips: [clip("c1", 0, 2)] },
      { id: "v2", type: "video", label: "V2", isMuted: false, isSolo: false, volume: 1, color: "#000", clips: [clip("c2", 8, 10)] },
    ];
    // panel reads the first clip of the first video track (not the visible one)
    const read0 = legacyFromTracks(tracks);
    expect(read0).toEqual({ speed: 1, trimStart: 0, trimEnd: 2 });
    // "+0.5s trim start" computed from that clip
    const next = editFirstVideoClip(tracks, { trimStart: Math.min(read0.trimEnd! - 0.5, read0.trimStart! + 0.5) });
    expect(legacyFromTracks(next)).toMatchObject({ trimStart: 0.5, trimEnd: 2 });
    expect(next[1]).toBe(tracks[1]);
    // a stale/out-of-range value is clamped instead of producing [8.5, 2]
    expect(legacyFromTracks(editFirstVideoClip(tracks, { trimStart: 8.5 }))).toMatchObject({ trimStart: 2, trimEnd: 2 });
    expect(legacyFromTracks(editFirstVideoClip(tracks, { trimEnd: -1 }))).toMatchObject({ trimStart: 0, trimEnd: 0 });
    expect(legacyFromTracks(editFirstVideoClip(tracks, { trimEnd: 99 }))).toMatchObject({ trimEnd: 10 });
  });

  it("AS-20': duplicate ids repaired on load (first kept, later get new unique ids, persisted, contents unchanged otherwise)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stored = [
      { id: "a", title: "first", trimEnd: 1 },
      { id: "b", title: "B" },
      { id: "a", title: "second", trimEnd: 2 },
      { id: "a", title: "third" },
    ];
    store.set(STORAGE_KEY, JSON.stringify(stored));
    const s = createAutosaver<P>(500);
    const loaded = (await s.load())!;
    expect(loaded.slice(0, 2)).toEqual(stored.slice(0, 2));
    const ids = loaded.map((p) => p.id);
    expect(new Set(ids).size).toBe(4);
    expect(ids[2]).toMatch(/^proj_/);
    expect(ids[3]).toMatch(/^proj_/);
    expect(loaded.map(({ id, ...rest }) => rest)).toEqual(stored.map(({ id, ...rest }) => rest));
    expect(read()).toEqual(loaded); // persisted
    expect(warn).toHaveBeenCalled();
    // repaired once: a second load does not write again
    setItem.mockClear();
    expect(await s.load()).toEqual(loaded);
    expect(setItem).not.toHaveBeenCalled();
    // upsert is replace-by-id: editing the repaired card touches only it
    await s.upsert({ ...loaded[2], title: "second edited" });
    expect(read()[0]).toEqual(stored[0]);
    expect(read()[2].title).toBe("second edited");
    warn.mockRestore();
  });

  const zeroClipTracks = (trimStart: number, trimEnd: number, duration = 0): any[] => [
    { id: "v1", type: "video", label: "V", isMuted: false, isSolo: false, volume: 1, color: "#000",
      clips: [{ id: "c", sourceUri: "v", name: "c", duration, trimStart, trimEnd, timelineOffset: 0, speed: 1, volume: 1 }] },
  ];

  it("AS-25: zero/unknown clip duration is not treated as infinite when trimming", () => {
    for (const duration of [0, -1, NaN, Infinity]) {
      const tracks = zeroClipTracks(0, 0, duration);
      expect(legacyFromTracks(editFirstVideoClip(tracks, { trimEnd: 5 }))).toMatchObject({ trimStart: 0, trimEnd: 0 });
      expect(legacyFromTracks(editFirstVideoClip(tracks, { trimStart: 0.5 }))).toMatchObject({ trimStart: 0, trimEnd: 0 });
    }
    // known extent from the current trim bounds the end
    const t = zeroClipTracks(1, 3);
    expect(legacyFromTracks(editFirstVideoClip(t, { trimEnd: 10 }))).toMatchObject({ trimStart: 1, trimEnd: 3 });
    expect(legacyFromTracks(editFirstVideoClip(t, { trimEnd: 2 }))).toMatchObject({ trimStart: 1, trimEnd: 2 });
    expect(legacyFromTracks(editFirstVideoClip(t, { trimEnd: 0 }))).toMatchObject({ trimStart: 1, trimEnd: 1 });
  });

  it("AS-26: trim panel shows the clamped value stored on the clip, not the requested one", () => {
    const tracks = zeroClipTracks(0, 2, 10);
    // panel shows legacyFromTracks(tracks) — the clip's stored values
    const requested = 7; // e.g. stale "+step" beyond trimEnd
    const next = editFirstVideoClip(tracks, { trimStart: requested });
    const shown = legacyFromTracks(next);
    expect(shown.trimStart).toBe(2);
    expect(shown.trimStart).toBe(next[0].clips[0].trimStart);
    expect(shown.trimStart).not.toBe(requested);
    const shownEnd = legacyFromTracks(editFirstVideoClip(tracks, { trimEnd: 40 })).trimEnd;
    expect(shownEnd).toBe(10);
  });

  it("AS-27: opening a legacy project never produces a sync, even with effect replay (Strict Mode)", () => {
    const legacy = proj({ tracks: undefined, speed: 2 });
    const key = "1:0"; // openRevision:historyRevision
    // render: initial useState values come from the derivation for this key
    const first = deriveForKey(null, legacy, key);
    const initialLocal = pickSyncFields(first.state);
    // effect run 1 and Strict Mode replay re-read the same key: same derivation (same refs)
    const run1 = deriveForKey(first, legacy, key);
    const replay = deriveForKey(run1, legacy, key);
    expect(replay).toBe(first);
    expect(buildSyncPayload(initialLocal, pickSyncFields(run1.state))).toBeNull();
    expect(buildSyncPayload(initialLocal, pickSyncFields(replay.state))).toBeNull();
    expect(legacyFromTracks(first.state.tracks).speed).toBe(2);
    // a new open/undo key re-derives
    expect(deriveForKey(first, legacy, "2:0")).not.toBe(first);
  });

  it("AS-28: trim end +step with unknown duration never shortens the clip (button handler path)", () => {
    const tracks = zeroClipTracks(1, 3, 0);
    // the "+0.5s end" button: setTracks((prev) => nudgeFirstClipTrim(prev, "end", 0.5))
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "end", 0.5))).toMatchObject({ trimStart: 1, trimEnd: 3 });
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "end", 2))).toMatchObject({ trimStart: 1, trimEnd: 3 });
    // known duration: increase extends up to the duration
    expect(legacyFromTracks(nudgeFirstClipTrim(zeroClipTracks(1, 3, 10), "end", 0.5))).toMatchObject({ trimEnd: 3.5 });
    expect(legacyFromTracks(nudgeFirstClipTrim(zeroClipTracks(1, 9.8, 10), "end", 2))).toMatchObject({ trimEnd: 10 });
    // known duration smaller than stored end: increase does not shorten
    expect(legacyFromTracks(nudgeFirstClipTrim(zeroClipTracks(1, 12, 10), "end", 0.5))).toMatchObject({ trimEnd: 12 });
    // other buttons
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "end", -0.5))).toMatchObject({ trimStart: 1, trimEnd: 2.5 });
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "end", -5))).toMatchObject({ trimEnd: 1.5 });
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "start", 0.5))).toMatchObject({ trimStart: 1.5, trimEnd: 3 });
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "start", 5))).toMatchObject({ trimStart: 2.5, trimEnd: 3 });
    expect(legacyFromTracks(nudgeFirstClipTrim(tracks, "start", -5))).toMatchObject({ trimStart: 0, trimEnd: 3 });
    // increase of start never moves it backwards when the gap is already < 0.5
    expect(legacyFromTracks(nudgeFirstClipTrim(zeroClipTracks(2.8, 3, 10), "start", 0.5))).toMatchObject({ trimStart: 2.8 });
  });

  it("AS-29: a stale load does not drop a project created while it was in flight", () => {
    const A = proj({ id: "A" });
    const B = proj({ id: "B" });
    let st: any = { projects: [A], currentProject: null, past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0 };
    const basedOn = st.projectsRevision; // load starts (storage read returns [] / [A] later)
    st = editorReducer(st, { type: "ADD_PROJECT", payload: B } as any);
    expect(st.projectsRevision).toBe(1);
    st = editorReducer(st, { type: "SET_PROJECTS", payload: [], basedOn } as any);
    expect(st.projects.map((p: any) => p.id)).toEqual(["B", "A"]);
    // loaded-only projects are added, local versions win
    const A2 = { ...A, title: "local edit" };
    let st2: any = { projects: [A2], currentProject: null, past: [], future: [], projectsRevision: 1 }; // A edited locally after the load started at 0
    st2 = editorReducer(st2, { type: "SET_PROJECTS", payload: [A, proj({ id: "C" })], basedOn: 0 } as any);
    expect(st2.projects.map((p: any) => [p.id, p.title])).toEqual([["A", "local edit"], ["C", "t"]]);
    // a fresh load (no mutation since start) replaces the list
    const st3 = editorReducer(st2, { type: "SET_PROJECTS", payload: [B], basedOn: st2.projectsRevision } as any);
    expect(st3.projects).toEqual([B]);
  });

  it("AS-30: id repair and newProjectId never produce duplicates within one millisecond", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rnd = vi.spyOn(Math, "random").mockReturnValue(0.123456789); // equal random parts
    // fake timers: Date.now() is frozen
    const ids = Array.from({ length: 50 }, () => newProjectId());
    expect(new Set(ids).size).toBe(50);
    expect(ids.every((id) => id.startsWith("proj_"))).toBe(true);
    store.set(STORAGE_KEY, JSON.stringify([{ id: "A", title: "1" }, { id: "A", title: "2" }, { id: "A", title: "3" }]));
    const s = createAutosaver<P>(500);
    const loaded = (await s.load())!;
    expect(new Set(loaded.map((p) => p.id)).size).toBe(3);
    expect(new Set(read().map((p) => p.id)).size).toBe(3);
    rnd.mockRestore();
    warn.mockRestore();
  });

  it("AS-31: Apply keeps the saved BGM when its selection is unchanged; new selection rebuilt; deselection clears", () => {
    const saved = { id: "pop1", title: "Saved Title", category: "ポップ", uri: "file:///music.m4a", duration: 45, volume: 0.7 };
    const catalog = (id: string) =>
      ({ pop1: { id: "pop1", title: "Happy Vibes", category: "ポップ", duration: 120 }, chill1: { id: "chill1", title: "Calm Waters", category: "チル", duration: 150 } } as any)[id];
    const lk = { filterName: () => "モノクロ", bgm: catalog };
    const d = deriveEditorState(proj({ bgmTrack: saved }));
    // filter only: bgmTrack unchanged (uri, duration, title kept)
    const filterOnly = buildApplyUpdates({ ...d, selectedFilter: "mono" }, lk, saved);
    expect(filterOnly.bgmTrack).toEqual(saved);
    // same selection, volume changed: only volume differs
    expect(buildApplyUpdates({ ...d, bgmVolume: 0.3 }, lk, saved).bgmTrack).toEqual({ ...saved, volume: 0.3 });
    // different selection: built from the catalog as before
    expect(buildApplyUpdates({ ...d, selectedBgm: "chill1" }, lk, saved).bgmTrack).toEqual({
      id: "chill1", title: "Calm Waters", category: "チル", uri: "", duration: 150, volume: 0.7,
    });
    // explicit deselection: null
    expect(buildApplyUpdates({ ...d, selectedBgm: null }, lk, saved)).toHaveProperty("bgmTrack", null);
  });

  it("AS-32: trim presets use the first video clip's own duration (known and unknown)", () => {
    const trim = (t: any[], p: "reset" | "middle" | "first30") => {
      const r = legacyFromTracks(presetFirstClipTrim(t, p));
      return [r.trimStart, r.trimEnd];
    };
    // repro: 60s project, original track removed, remaining first video clip is 10s
    const tenSec = zeroClipTracks(0, 10, 10);
    expect(trim(tenSec, "middle")).toEqual([2.5, 7.5]);
    expect(trim(tenSec, "reset")).toEqual([0, 10]);
    expect(trim(tenSec, "first30")).toEqual([0, 10]);
    const long = zeroClipTracks(5, 20, 90);
    expect(trim(long, "reset")).toEqual([0, 90]);
    expect(trim(long, "middle")).toEqual([22.5, 67.5]);
    expect(trim(long, "first30")).toEqual([0, 30]);
    // unknown duration: bounded by current max(trimStart, trimEnd) = 8
    for (const duration of [0, -1, NaN, Infinity]) {
      const t = zeroClipTracks(2, 8, duration);
      expect(trim(t, "reset")).toEqual([0, 8]);
      expect(trim(t, "middle")).toEqual([2, 6]);
      expect(trim(t, "first30")).toEqual([0, 8]);
      expect(trim(zeroClipTracks(0, 0, duration), "middle")).toEqual([0, 0]);
    }
    // no video clip: unchanged
    const none: any[] = [];
    expect(presetFirstClipTrim(none, "reset")).toBe(none);
  });

  it("AS-33: SYNC edits are undoable; bursts coalesce into one entry; no-op adds none", () => {
    const fresh = proj({ duration: 20, trimEnd: 20 });
    fresh.tracks = zeroClipTracks(0, 20, 20);
    const start = (p: any): any => ({ projects: [p], currentProject: p, past: [], future: [], historyRevision: 0, projectsRevision: 0, lastSyncAt: null });
    const syncTracks = (st: any, tracks: any[], at: number) => {
      const d = deriveEditorState(st.currentProject);
      const payload = buildSyncPayload({ ...pickSyncFields(d), tracks }, pickSyncFields(d))!;
      return editorReducer(st, { type: "SYNC_CURRENT_PROJECT", payload, at } as any);
    };
    const trimOf = (st: any) => [st.currentProject.trimStart, st.currentProject.trimEnd];

    // (a) preset "中央50%" via SYNC, Apply, then undo returns to 0–20 within 2 undos
    let st = start(fresh);
    st = syncTracks(st, presetFirstClipTrim(st.currentProject.tracks, "middle"), 1000);
    expect(trimOf(st)).toEqual([5, 15]);
    const local = deriveEditorState(st.currentProject);
    st = editorReducer(st, { type: "UPDATE_CURRENT_PROJECT", payload: buildApplyUpdates({ ...local, selectedFilter: "mono" }, lookup, st.currentProject.bgmTrack) } as any);
    expect(st.past).toHaveLength(2); // SYNC entry + Apply entry
    st = editorReducer(st, { type: "UNDO" } as any);
    st = editorReducer(st, { type: "UNDO" } as any);
    expect(trimOf(st)).toEqual([0, 20]);
    expect(legacyFromTracks(st.currentProject.tracks)).toMatchObject({ trimStart: 0, trimEnd: 20 });

    // (b) drag burst: 5 SYNCs 100ms apart -> one undo entry
    st = start(fresh);
    for (let i = 1; i <= 5; i++) st = syncTracks(st, editFirstVideoClip(st.currentProject.tracks, { trimStart: i }), 5000 + i * 100);
    expect(st.past).toHaveLength(1);
    expect(st.past[0]).toBe(fresh);
    expect(trimOf(st)).toEqual([5, 20]);
    expect(trimOf(editorReducer(st, { type: "UNDO" } as any))).toEqual([0, 20]);

    // (c) two SYNCs 2s apart -> two entries; another history action in between also splits
    st = start(fresh);
    st = syncTracks(st, editFirstVideoClip(st.currentProject.tracks, { trimStart: 1 }), 10000);
    st = syncTracks(st, editFirstVideoClip(st.currentProject.tracks, { trimStart: 2 }), 12000);
    expect(st.past).toHaveLength(2);
    st = editorReducer(st, { type: "UNDO" } as any);
    st = syncTracks(st, editFirstVideoClip(st.currentProject.tracks, { trimStart: 3 }), 12100);
    expect(st.past).toHaveLength(2);
    expect(st.future).toEqual([]);

    // (d) no-op SYNC adds no entry
    st = start(fresh);
    const same = editorReducer(st, { type: "SYNC_CURRENT_PROJECT", payload: { tracks: fresh.tracks, markers: [] }, at: 1 } as any);
    expect(same).toBe(st);
    expect(same.past).toEqual([]);
  });

  it("keeps a silence cut in its own history entry after a live trim and restores it on redo", () => {
    const base = proj();
    const local = deriveEditorState(base);
    const baseline = pickSyncFields(local);
    const start: Parameters<typeof editorReducer>[0] = {
      projects: [base], currentProject: base, past: [], future: [], isLoading: false, activePanel: "none",
      historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    };
    const trimmed = { ...baseline, tracks: editFirstVideoClip(baseline.tracks, { trimStart: 1 }) };
    const beforeCut = editorReducer(start, { type: "SYNC_CURRENT_PROJECT", payload: buildSyncPayload(trimmed, baseline)!, at: 1000 });
    const cut = applySilenceCutToTracks(trimmed.tracks, "c1", [{ start: 5, end: 10 }]);
    const afterCut = { ...trimmed, tracks: cut.tracks };
    const edited = editorReducer(beforeCut, { type: "SYNC_CURRENT_PROJECT", payload: buildSyncPayload(afterCut, trimmed)! });
    expect(edited.past).toHaveLength(2);
    expect(edited.currentProject?.tracks[0].clips).toMatchObject([
      { trimStart: 1, trimEnd: 5, timelineOffset: 0 },
      { trimStart: 10, trimEnd: 30, timelineOffset: 4 },
    ]);
    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject).toBe(beforeCut.currentProject);
    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject).toBe(edited.currentProject);
    const restored = pickSyncFields(deriveEditorState(redone.currentProject!));
    expect(buildSyncPayload(restored, restored)).toBeNull();
  });

  it("AS-34: transition panel re-derives from the clip after undo (historyRevision)", () => {
    const base = proj();
    base.tracks = zeroClipTracks(0, 10, 10);
    base.tracks[0].clips[0].transition = { type: "fade", duration: 0.5 };
    const clipId = base.tracks[0].clips[0].id;
    let st: any = { projects: [base], currentProject: base, past: [], future: [], historyRevision: 0, openRevision: 1, lastSyncAt: null };
    const panelFor = (s: any) => transitionPanelState(deriveForKey(null, s.currentProject, `${s.openRevision}:${s.historyRevision}`).state.tracks, clipId);
    expect(panelFor(st)).toEqual({ type: "fade", duration: 0.5 });
    // change transition to 2s via SYNC
    const tracks2 = base.tracks.map((t: any) => ({ ...t, clips: t.clips.map((c: any) => ({ ...c, transition: { type: "fade", duration: 2 } })) }));
    st = editorReducer(st, { type: "SYNC_CURRENT_PROJECT", payload: { tracks: tracks2 }, at: 1 } as any);
    expect(panelFor(st)).toEqual({ type: "fade", duration: 2 });
    const rev = st.historyRevision;
    st = editorReducer(st, { type: "UNDO" } as any);
    expect(st.historyRevision).toBe(rev + 1); // editor re-derives on this
    expect(panelFor(st)).toEqual({ type: "fade", duration: 0.5 });
    // unknown clip / no transition -> defaults
    expect(transitionPanelState(st.currentProject.tracks, "missing")).toEqual({ type: "none", duration: 0.5 });
    expect(transitionPanelState(st.currentProject.tracks, null)).toEqual({ type: "none", duration: 0.5 });
  });

  it("AS-35: trim step sizes come from the first clip's duration, not project.duration", () => {
    // 120s project whose first clip is 10s -> small steps
    expect(trimSteps(zeroClipTracks(0, 10, 10))).toEqual({ small: 0.5, large: 2.0 });
    expect(trimSteps(zeroClipTracks(0, 90, 90))).toEqual({ small: 1.0, large: 5.0 });
    // unknown duration: bounded by current trim extent
    expect(trimSteps(zeroClipTracks(0, 8, 0))).toEqual({ small: 0.5, large: 2.0 });
    expect(trimSteps(zeroClipTracks(0, 80, NaN))).toEqual({ small: 1.0, large: 5.0 });
    expect(trimSteps([])).toEqual({ small: 0.5, large: 2.0 });
  });

  it("AS-36: a clock rollback between SYNCs starts a new undo entry", () => {
    const base = proj();
    let st: any = { projects: [base], currentProject: base, past: [], future: [], historyRevision: 0, lastSyncAt: null };
    const mk = (n: number) => [{ id: `m${n}`, time: n, color: "#fff", label: "" }];
    st = editorReducer(st, { type: "SYNC_CURRENT_PROJECT", payload: { markers: mk(1) }, at: 100000 } as any);
    st = editorReducer(st, { type: "SYNC_CURRENT_PROJECT", payload: { markers: mk(2) }, at: 94000 } as any);
    expect(st.past).toHaveLength(2);
    st = editorReducer(st, { type: "UNDO" } as any);
    expect(st.currentProject.markers).toEqual(mk(1));
    // boundary: exactly the window is not coalesced, just below is
    let b: any = { projects: [base], currentProject: base, past: [], future: [], lastSyncAt: null };
    b = editorReducer(b, { type: "SYNC_CURRENT_PROJECT", payload: { markers: mk(1) }, at: 0 } as any);
    b = editorReducer(b, { type: "SYNC_CURRENT_PROJECT", payload: { markers: mk(2) }, at: 999 } as any);
    expect(b.past).toHaveLength(1);
    b = editorReducer(b, { type: "SYNC_CURRENT_PROJECT", payload: { markers: mk(3) }, at: 1999 } as any);
    expect(b.past).toHaveLength(2);
  });

  it("AS-37: a failed write is retried and persisted after recovery; a newer edit wins; a removed id is not retried", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "old" }, { id: "b", title: "B" }]));
    const s = createAutosaver<P>(500);
    // transient failure, then flush after recovery retries the edit
    s.schedule({ id: "a", title: "edit" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    await s.flush();
    expect(read()[0].title).toBe("old");
    await s.flush();
    expect(read()[0].title).toBe("edit");
    // backoff timer retries on its own (1s), no flush needed
    s.schedule({ id: "a", title: "edit2" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    await vi.advanceTimersByTimeAsync(500);
    expect(read()[0].title).toBe("edit");
    await vi.advanceTimersByTimeAsync(1000);
    expect(read()[0].title).toBe("edit2");
    // bounded: after 3 failed retries it stays pending (no timer) until the next flush
    s.schedule({ id: "a", title: "edit3" });
    setItem.mockRejectedValue(new Error("down"));
    await vi.advanceTimersByTimeAsync(500 + 1000 + 2000 + 4000 + 10000);
    const failedWrites = setItem.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(setItem.mock.calls.length).toBe(failedWrites); // no more automatic retries
    setItem.mockImplementation(async (k: string, v: string) => { store.set(k, v); });
    await s.flush();
    expect(read()[0].title).toBe("edit3");
    // a newer edit wins over the failed one
    s.schedule({ id: "a", title: "failed" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    const flushing = s.flush();
    s.schedule({ id: "a", title: "newer" }); // arrives while the failing write is in flight
    await flushing;
    await s.flush();
    expect(read()[0].title).toBe("newer");
    await vi.advanceTimersByTimeAsync(10000);
    expect(read()[0].title).toBe("newer");
    // a removed id is not retried
    s.schedule({ id: "b", title: "B edit" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    const f2 = s.flush();
    const r = s.remove("b");
    await Promise.all([f2, r]);
    await vi.advanceTimersByTimeAsync(10000);
    await s.flush();
    expect(read().map((p) => p.id)).toEqual(["a"]);
    warn.mockRestore();
  });

  it("AS-38: a generated id never equals an existing stored id (Date.now / Math.random colliding)", async () => {
    const rnd = vi.spyOn(Math, "random").mockReturnValue(0.5); // Date.now frozen by fake timers
    const g = newProjectId();
    const cut = g.lastIndexOf("_") + 7; // proj_<ms>_<6 random><seq>
    const next = (k: number) => g.slice(0, cut) + (parseInt(g.slice(cut), 36) + k).toString(36);
    const stored = [{ id: next(1), title: "x" }, { id: next(2), title: "y" }, { id: next(3), title: "z" }];
    store.set(STORAGE_KEY, JSON.stringify(stored));
    const s = createAutosaver<P>(500);
    await s.load(); // store learns the stored ids
    const ids = [newProjectId(), newProjectId()];
    for (const id of ids) expect(stored.map((p) => p.id)).not.toContain(id);
    expect(ids[0]).toBe(next(4));
    rnd.mockRestore();
  });

  it("AS-39: an older failed write never restores itself over a newer successful one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "orig" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "older" });
    setItem.mockRejectedValueOnce(new Error("busy")); // first (older) write fails
    const f1 = s.flush(); // older write queued
    s.schedule({ id: "a", title: "newer" });
    const f2 = s.flush(); // newer write queued before the older one settles
    await Promise.all([f1, f2]);
    expect(read()[0].title).toBe("newer");
    await s.flush();
    await vi.advanceTimersByTimeAsync(10000);
    await s.flush();
    expect(read()[0].title).toBe("newer");
    warn.mockRestore();
  });

  it("AS-40: save + remove both failing: the edit is retried and persisted after recovery", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "orig" }, { id: "b", title: "B" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "edit" });
    setItem.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("busy"));
    const f = s.flush(); // save in flight
    const r = s.remove("a"); // delete requested right after
    await Promise.all([f, r]);
    expect(read()).toEqual([{ id: "a", title: "orig" }, { id: "b", title: "B" }]); // both failed
    expect(s.isRemoved("a")).toBe(false);
    await s.flush(); // storage recovered
    expect(read()).toEqual([{ id: "a", title: "edit" }, { id: "b", title: "B" }]);
    // when the delete succeeds instead, the parked failed save is dropped
    s.schedule({ id: "b", title: "B edit" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    const f2 = s.flush();
    const r2 = s.remove("b");
    await Promise.all([f2, r2]);
    await vi.advanceTimersByTimeAsync(10000);
    await s.flush();
    expect(read()).toEqual([{ id: "a", title: "edit" }]);
    warn.mockRestore();
  });

  it("AS-41: a successful newer write releases a superseded pending entry (exhausted retry)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "orig" }]));
    const s = createAutosaver<P>(500);
    s.schedule({ id: "a", title: "old" });
    setItem.mockRejectedValue(new Error("down"));
    await vi.advanceTimersByTimeAsync(500 + 1000 + 2000 + 4000 + 1000); // all retries exhausted
    setItem.mockImplementation(async (k: string, v: string) => { store.set(k, v); });
    const writes = setItem.mock.calls.length;
    expect(s.hasPending("a")).toBe(true); // exhausted retry kept without a timer
    await s.upsert({ id: "a", title: "new" }); // newer edit succeeds
    expect(read()[0].title).toBe("new");
    expect(s.hasPending("a")).toBe(false); // superseded snapshot released
    await s.flush(); // nothing left pending: no further write
    expect(setItem.mock.calls.length).toBe(writes + 1);
    expect(read()[0].title).toBe("new");
    warn.mockRestore();
  });

  it("AS-42: load overlays a failed (pending) edit so a later edit cannot persist the older stored version", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "t", trimStart: 0 }, { id: "b", title: "B" }]));
    const s = createAutosaver<any>(500);
    s.schedule({ id: "a", title: "t", trimStart: 5 });
    setItem.mockRejectedValueOnce(new Error("busy"));
    await s.flush(); // flushing trimStart=5 fails
    expect((read()[0] as any).trimStart).toBe(0);
    // reopen: loadProjects flushes (fails again) then loads
    setItem.mockRejectedValueOnce(new Error("busy"));
    await s.flush();
    const loaded = (await s.load())!;
    const a = loaded.find((p: any) => p.id === "a");
    expect(a.trimStart).toBe(5); // latest unsaved edit, not the stored 0
    // title edit from the reopened project supersedes the pending retry; storage recovers
    s.schedule({ ...a, title: "renamed" });
    await s.flush();
    expect(read()).toEqual([{ id: "a", title: "renamed", trimStart: 5 }, { id: "b", title: "B" }]);
    // a pending edit of an id not yet stored is included
    s.schedule({ id: "n", title: "new, unsaved" });
    expect((await s.load())!.map((p: any) => p.id)).toEqual(["n", "a", "b"]);
    warn.mockRestore();
  });

  it("AS-42b: flush during an in-flight load cannot make load return the older stored version", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "t", trimStart: 0 }]));
    const s = createAutosaver<any>(500);
    s.schedule({ id: "a", title: "t", trimStart: 5 });
    setItem.mockRejectedValueOnce(new Error("busy"));
    await s.flush(); // fails -> retry pending
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    getItem.mockImplementationOnce(async (k: string) => {
      const v = store.get(k) ?? null; // reads trimStart=0
      await gate;
      return v;
    });
    const loading = s.load();
    await Promise.resolve();
    setItem.mockRejectedValueOnce(new Error("busy")); // the overlapping flush's write fails too
    const flushing = s.flush(); // moves the retry out of `pending` while load is reading
    release();
    const loaded = (await loading)!;
    await flushing;
    expect(loaded[0].trimStart).toBe(5);
    s.schedule({ ...loaded[0], title: "renamed" }); // edit from the load result; storage recovered
    await s.flush();
    expect(read()).toEqual([{ id: "a", title: "renamed", trimStart: 5 }]);
    warn.mockRestore();
  });

  it("AS-43: unconfirmed edit is kept after a failed write and cleared after a successful one", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "stored" }]));
    const s = createAutosaver<P>(500);
    // changing storage underneath shows whether load still overlays the edit
    const tamper = () => store.set(STORAGE_KEY, JSON.stringify([{ id: "a", title: "underneath" }]));
    s.schedule({ id: "a", title: "e1" });
    setItem.mockRejectedValue(new Error("down"));
    await s.flush();
    await vi.advanceTimersByTimeAsync(10000); // all retries fail
    tamper();
    expect((await s.load())![0].title).toBe("e1"); // kept after failures
    setItem.mockImplementation(async (k: string, v: string) => { store.set(k, v); });
    await s.flush(); // succeeds with the same seq
    tamper();
    expect((await s.load())![0].title).toBe("underneath"); // cleared
    // a newer successful write (higher seq) also clears an older unconfirmed edit
    s.schedule({ id: "a", title: "e2" });
    setItem.mockRejectedValueOnce(new Error("busy"));
    await s.flush();
    await s.upsert({ id: "a", title: "e3" });
    tamper();
    expect((await s.load())![0].title).toBe("underneath");
    // a committed delete clears it
    s.schedule({ id: "a", title: "e4" });
    await s.remove("a");
    expect(await s.load()).toEqual([]);
    warn.mockRestore();
  });
});
