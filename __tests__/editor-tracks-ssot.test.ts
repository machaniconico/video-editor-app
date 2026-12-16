import { describe, it, expect, vi } from "vitest";
import { editorReducer, SYNC_COALESCE_MS, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import { deriveEditorState, editFirstVideoClip } from "../lib/editor-sync";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));

type State = Parameters<typeof editorReducer>[0];
type Action = Parameters<typeof editorReducer>[1];

const videoTrack = (clip: Partial<TimelineTrack["clips"][number]> = {}): TimelineTrack => ({
  id: "v1", type: "video", label: "V", isMuted: false, isSolo: false, volume: 1, color: "#000",
  clips: [{ id: "c1", sourceUri: "v.mp4", name: "m", duration: 30, trimStart: 0, trimEnd: 30, timelineOffset: 0, speed: 1, volume: 1, ...clip }],
} as TimelineTrack);

const proj = (over: Partial<VideoProject> = {}): VideoProject => ({
  id: "p", title: "t", videoUri: "v.mp4", thumbnailUri: null, duration: 30,
  createdAt: "c", updatedAt: "u", trimStart: 0, trimEnd: 30, filter: null, textOverlay: null,
  textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [],
  tracks: [videoTrack()],
  ...over,
} as VideoProject);

const opened = (project: VideoProject): State => {
  const base = {
    projects: [project], currentProject: null, isLoading: false, activePanel: "none",
    past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
  } as State;
  return editorReducer(base, { type: "SET_CURRENT_PROJECT", payload: project });
};

const setSpeed = (speed: number) => (prev: TimelineTrack[]) => editFirstVideoClip(prev, { speed });
const update = (updater: Extract<Action, { type: "UPDATE_TRACKS" }>["updater"], extra: { at?: number; fallbackTracks?: TimelineTrack[] } = {}): Action =>
  ({ type: "UPDATE_TRACKS", updater, ...extra });
const firstSpeed = (s: State) => s.currentProject?.tracks?.[0].clips[0].speed;

describe("UPDATE_TRACKS: project tracks are the single source of truth", () => {
  it("is a no-op without a current project", () => {
    const s = { ...opened(proj()), currentProject: null } as State;
    expect(editorReducer(s, update(setSpeed(2)))).toBe(s);
  });

  it("functional UPDATE_TRACKS -> UNDO -> functional UPDATE_TRACKS sees the undone tracks", () => {
    let s = opened(proj());
    s = editorReducer(s, update(setSpeed(2)));
    expect(firstSpeed(s)).toBe(2);
    s = editorReducer(s, { type: "UNDO" });
    expect(firstSpeed(s)).toBe(1);
    let seen: TimelineTrack[] | null = null;
    s = editorReducer(s, update((prev) => {
      seen = prev;
      return editFirstVideoClip(prev, { trimEnd: 20 });
    }));
    expect(seen![0].clips[0].speed).toBe(1);
    expect(firstSpeed(s)).toBe(1); // speed 2 is not resurrected
    expect(s.currentProject?.tracks?.[0].clips[0].trimEnd).toBe(20);
    expect(s.currentProject?.speed).toBe(1);
    expect(s.currentProject?.trimEnd).toBe(20);
  });

  it("an UNDO dispatched between two queued functional updates is honoured by the later one", () => {
    let s = opened(proj());
    s = editorReducer(s, update(setSpeed(2), { at: 1000 }));
    const queued: Action[] = [{ type: "UNDO" }, update((prev) => prev.map((t) => ({ ...t, isMuted: true })), { at: 1100 })];
    for (const a of queued) s = editorReducer(s, a);
    expect(firstSpeed(s)).toBe(1);
    expect(s.currentProject?.tracks?.[0].isMuted).toBe(true);
  });

  it("coalesces bursts within SYNC_COALESCE_MS into one undo entry", () => {
    let s = opened(proj());
    s = editorReducer(s, update(setSpeed(1.5), { at: 1000 }));
    s = editorReducer(s, update(setSpeed(2), { at: 1000 + SYNC_COALESCE_MS - 1 }));
    expect(s.past).toHaveLength(1);
    expect(s.lastSyncAt).toBe(1000 + SYNC_COALESCE_MS - 1);
    s = editorReducer(s, { type: "UNDO" });
    expect(firstSpeed(s)).toBe(1);
  });

  it("starts a new undo entry past the window, without `at`, or after a clock rollback", () => {
    let s = opened(proj());
    s = editorReducer(s, update(setSpeed(1.5), { at: 1000 }));
    s = editorReducer(s, update(setSpeed(2), { at: 1000 + SYNC_COALESCE_MS }));
    expect(s.past).toHaveLength(2);
    s = editorReducer(s, update(setSpeed(2.5)));
    expect(s.past).toHaveLength(3);
    expect(s.lastSyncAt).toBeNull();
    s = editorReducer(s, update(setSpeed(3), { at: 5000 }));
    s = editorReducer(s, update(setSpeed(3.5), { at: 4000 }));
    expect(s.past).toHaveLength(5);
  });

  it("an UNDO between two bursts breaks coalescing", () => {
    let s = opened(proj());
    s = editorReducer(s, update(setSpeed(1.5), { at: 1000 }));
    s = editorReducer(s, update(setSpeed(2), { at: 1100 }));
    s = editorReducer(s, { type: "UNDO" });
    expect(s.lastSyncAt).toBeNull();
    s = editorReducer(s, update(setSpeed(3), { at: 1200 }));
    expect(s.past).toHaveLength(1);
    expect(s.future).toEqual([]);
  });

  it("a no-op updater (prev, or structurally identical tracks) changes nothing", () => {
    const s = opened(proj());
    expect(editorReducer(s, update((prev) => prev, { at: 1 }))).toBe(s);
    expect(editorReducer(s, update((prev) => prev.map((t) => ({ ...t, clips: t.clips.map((c) => ({ ...c })) }))))).toBe(s);
    expect(editorReducer(s, update(JSON.parse(JSON.stringify(s.currentProject!.tracks))))).toBe(s);
  });

  it("keeps legacy speed / trimStart / trimEnd atomically in sync with the first video clip", () => {
    let s = opened(proj());
    s = editorReducer(s, update((prev) => editFirstVideoClip(prev, { speed: 2, trimStart: 3, trimEnd: 12 })));
    const p = s.currentProject!;
    expect({ speed: p.speed, trimStart: p.trimStart, trimEnd: p.trimEnd }).toEqual({ speed: 2, trimStart: 3, trimEnd: 12 });
    expect(s.projects[0]).toBe(p);
    expect(p.updatedAt).not.toBe("u");
    expect(s.past).toHaveLength(1);
  });

  it("a legacy project (tracks undefined) is not mutated on open and its first edit starts from fallbackTracks", () => {
    const legacy = proj({ tracks: undefined, speed: 1.25, trimStart: 2, trimEnd: 25 });
    let s = opened(legacy);
    expect(s.currentProject).toBe(legacy);
    expect(s.past).toEqual([]);
    const fallbackTracks = deriveEditorState(legacy).tracks;
    expect(fallbackTracks[0].clips[0].speed).toBe(1.25);
    // Returning the fallback unchanged writes nothing.
    expect(editorReducer(s, update((prev) => prev, { fallbackTracks }))).toBe(s);
    let seen: TimelineTrack[] | null = null;
    s = editorReducer(s, update((prev) => {
      seen = prev;
      return editFirstVideoClip(prev, { speed: 2 });
    }, { fallbackTracks }));
    expect(seen).toBe(fallbackTracks);
    expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({ speed: 2, trimStart: 2, trimEnd: 25 });
    expect(s.currentProject?.speed).toBe(2);
    expect(s.past).toEqual([legacy]);
    s = editorReducer(s, { type: "UNDO" });
    expect(s.currentProject).toBe(legacy);
    expect(s.currentProject?.tracks).toBeUndefined();
  });

  it("accepts a plain array updater", () => {
    let s = opened(proj());
    const next = [videoTrack({ speed: 4 })];
    s = editorReducer(s, update(next, { at: 10 }));
    expect(s.currentProject?.tracks).toBe(next);
    expect(s.currentProject?.speed).toBe(4);
    expect(s.lastSyncAt).toBe(10);
  });

  describe("non-finite clip timing is never stored", () => {
    const setFirst = (fields: Record<string, number>) => (prev: TimelineTrack[]) =>
      prev.map((t, i) => (i === 0 ? { ...t, clips: t.clips.map((c, j) => (j === 0 ? { ...c, ...fields } : c)) } : t));
    const assertFinite = (s: State) => {
      const p = s.currentProject!;
      for (const t of p.tracks ?? []) {
        for (const c of t.clips) {
          for (const k of ["speed", "trimStart", "trimEnd", "duration", "timelineOffset", "volume"] as const) {
            expect(Number.isFinite(c[k])).toBe(true);
          }
        }
      }
      for (const k of ["speed", "trimStart", "trimEnd"] as const) expect(Number.isFinite(p[k])).toBe(true);
      const json = JSON.stringify(p);
      const back = JSON.parse(json) as VideoProject;
      expect(back.speed).toBe(p.speed);
      expect(back.trimStart).toBe(p.trimStart);
      expect(back.trimEnd).toBe(p.trimEnd);
      expect(back.tracks).toEqual(p.tracks);
    };

    it("speed NaN alone falls back to the previous value and is a no-op", () => {
      const s0 = opened(proj());
      const s = editorReducer(s0, update(setFirst({ speed: Number.NaN })));
      expect(s).toBe(s0);
      assertFinite(s);
      expect(firstSpeed(s)).toBe(1);
    });

    it("NaN speed / NaN trimStart / Infinity trimEnd keep the previous finite values while other edits apply", () => {
      let s = opened(proj({ tracks: [videoTrack({ speed: 2, trimStart: 3, trimEnd: 20 })], speed: 2, trimStart: 3, trimEnd: 20 }));
      s = editorReducer(s, update(setFirst({
        speed: Number.NaN, trimStart: Number.NaN, trimEnd: Number.POSITIVE_INFINITY, timelineOffset: 5,
      })));
      assertFinite(s);
      expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({ speed: 2, trimStart: 3, trimEnd: 20, timelineOffset: 5 });
      expect(s.currentProject).toMatchObject({ speed: 2, trimStart: 3, trimEnd: 20 });
    });

    it("a new clip with non-finite timing gets safe defaults", () => {
      let s = opened(proj());
      const next = [videoTrack({
        id: "new", speed: Number.NaN, trimStart: Number.NaN, trimEnd: Number.POSITIVE_INFINITY,
        duration: Number.NEGATIVE_INFINITY, timelineOffset: Number.NaN, volume: Number.NaN,
      })];
      s = editorReducer(s, update(next));
      assertFinite(s);
      expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({
        id: "new", speed: 1, trimStart: 0, trimEnd: 0, duration: 0, timelineOffset: 0, volume: 1,
      });
      expect(s.currentProject).toMatchObject({ speed: 1, trimStart: 0, trimEnd: 0 });
      expect(next[0].clips[0].speed).toBeNaN(); // input is not mutated
    });

    const replaceFirst = (s: State, fields: Record<string, number>) => setFirst(fields)(s.currentProject!.tracks!);

    it("SYNC_CURRENT_PROJECT with a NaN speed clip stores nothing non-finite", () => {
      const s0 = opened(proj());
      const s = editorReducer(s0, { type: "SYNC_CURRENT_PROJECT", payload: { tracks: replaceFirst(s0, { speed: Number.NaN }) } });
      expect(s).toBe(s0);
      assertFinite(s);
      expect(JSON.parse(JSON.stringify(s.currentProject)).speed).toBe(1);
      expect(JSON.parse(JSON.stringify(s.currentProject)).tracks[0].clips[0].speed).toBe(1);
    });

    for (const type of ["SYNC_CURRENT_PROJECT", "UPDATE_CURRENT_PROJECT"] as const) {
      it(`${type} repairs non-finite tracks and legacy fields while other edits apply`, () => {
        const s0 = opened(proj({ tracks: [videoTrack({ speed: 2, trimStart: 3, trimEnd: 20 })], speed: 2, trimStart: 3, trimEnd: 20 }));
        const s = editorReducer(s0, {
          type,
          payload: {
            tracks: replaceFirst(s0, { speed: Number.NaN, trimEnd: Number.POSITIVE_INFINITY, timelineOffset: 5 }),
            speed: Number.NaN,
            trimStart: Number.NEGATIVE_INFINITY,
          },
        });
        assertFinite(s);
        expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({ speed: 2, trimStart: 3, trimEnd: 20, timelineOffset: 5 });
        expect(s.currentProject).toMatchObject({ speed: 2, trimStart: 3, trimEnd: 20 });
        expect(s.past).toHaveLength(1);
      });

      it(`${type} derives omitted legacy fields from tracks`, () => {
        const s0 = opened(proj());
        const s = editorReducer(s0, { type, payload: { tracks: replaceFirst(s0, { speed: 2, trimStart: 4, trimEnd: 18 }) } });
        assertFinite(s);
        expect(s.currentProject).toMatchObject({ speed: 2, trimStart: 4, trimEnd: 18 });
      });

      it(`${type} without tracks keeps the previous value for a non-finite legacy field`, () => {
        const s = editorReducer(opened(proj()), { type, payload: { speed: Number.NaN, title: "renamed" } });
        assertFinite(s);
        expect(s.currentProject).toMatchObject({ speed: 1, title: "renamed" });
      });
    }

    it("an explicit speed: undefined clip keeps the previous speed", () => {
      const s0 = opened(proj());
      const same = editorReducer(s0, update([videoTrack({ speed: undefined })]));
      expect(same).toBe(s0);
      assertFinite(same);

      const fast = opened(proj({ tracks: [videoTrack({ speed: 2 })], speed: 2 }));
      const s = editorReducer(fast, update([videoTrack({ speed: undefined, timelineOffset: 5 })]));
      assertFinite(s);
      expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({ speed: 2, timelineOffset: 5 });
      expect(s.currentProject?.speed).toBe(2);
    });

    it("a new clip with undefined / null / non-number timing gets safe defaults", () => {
      const bad = { speed: undefined, trimStart: null, trimEnd: "9", duration: undefined, timelineOffset: null, volume: undefined };
      const s = editorReducer(opened(proj()), update([videoTrack({ id: "new", ...(bad as unknown as Record<string, number>) })]));
      assertFinite(s);
      expect(s.currentProject?.tracks?.[0].clips[0]).toMatchObject({
        id: "new", speed: 1, trimStart: 0, trimEnd: 0, duration: 0, timelineOffset: 0, volume: 1,
      });
    });

    it("restores a dropped timing key, but leaves a key the stored clip never had", () => {
      const without = (key: "speed" | "volume", tracks: TimelineTrack[]) =>
        tracks.map((t) => ({ ...t, clips: t.clips.map(({ [key]: _, ...c }) => c as TimelineTrack["clips"][number]) }));

      const fast = opened(proj({ tracks: [videoTrack({ speed: 2 })], speed: 2 }));
      const restored = editorReducer(fast, update((prev) => without("speed", prev)));
      assertFinite(restored);
      expect(firstSpeed(restored)).toBe(2);

      const partial = opened(proj({ tracks: without("volume", [videoTrack()]) }));
      expect(editorReducer(partial, update((prev) => prev))).toBe(partial);
    });

    for (const type of ["SYNC_CURRENT_PROJECT", "UPDATE_CURRENT_PROJECT"] as const) {
      it(`${type} never stores a non-array tracks value`, () => {
        const s0 = opened(proj());
        const s = editorReducer(s0, { type, payload: { tracks: "bad" as unknown as TimelineTrack[] } });
        expect(s.currentProject?.tracks).toBe(s0.currentProject?.tracks);
        assertFinite(s);
        if (type === "SYNC_CURRENT_PROJECT") expect(s).toBe(s0);
        const renamed = editorReducer(s0, { type, payload: { tracks: "bad" as unknown as TimelineTrack[], title: "renamed" } });
        expect(renamed.currentProject?.title).toBe("renamed");
        expect(renamed.currentProject?.tracks).toBe(s0.currentProject?.tracks);
      });

      it(`${type} lets tracks win over a conflicting explicit legacy value`, () => {
        const s = editorReducer(opened(proj()), { type, payload: { tracks: [videoTrack({ speed: 2 })], speed: 1, trimStart: 7, trimEnd: 8 } });
        assertFinite(s);
        expect(s.currentProject?.tracks?.[0].clips[0].speed).toBe(2);
        expect(s.currentProject).toMatchObject({ speed: 2, trimStart: 0, trimEnd: 30 });
      });
    }

    it("SYNC_CURRENT_PROJECT with unchanged tracks and a conflicting speed is a no-op", () => {
      const s0 = opened(proj());
      const s = editorReducer(s0, { type: "SYNC_CURRENT_PROJECT", payload: { tracks: s0.currentProject!.tracks, speed: 3 } });
      expect(s).toBe(s0);
    });

    for (const type of ["SYNC_CURRENT_PROJECT", "UPDATE_CURRENT_PROJECT", "UPDATE_TRACKS"] as const) {
      it(`${type} never stores a non-array clips value, and later updates do not throw`, () => {
        const bad = [{ ...videoTrack(), clips: "bad" }] as unknown as TimelineTrack[];
        const act = (tracks: TimelineTrack[]): Action => (type === "UPDATE_TRACKS" ? update(tracks) : { type, payload: { tracks } });

        // The previous clips of the same track are kept.
        const s = editorReducer(opened(proj()), act(bad));
        expect(s.currentProject?.tracks?.[0].clips).toEqual(videoTrack().clips);

        // A track with no previous clips gets [].
        const added = editorReducer(opened(proj({ tracks: [] })), act(bad));
        expect(added.currentProject?.tracks?.[0].clips).toEqual([]);
        const next = editorReducer(added, act([videoTrack({ speed: 2 })]));
        expect(firstSpeed(next)).toBe(2);
      });
    }

    it("a stored non-array clips value does not break the next update", () => {
      const bad = [{ ...videoTrack(), clips: "bad" }] as unknown as TimelineTrack[];
      const s = editorReducer(opened(proj({ tracks: bad })), { type: "SYNC_CURRENT_PROJECT", payload: { tracks: [videoTrack({ speed: Number.NaN })] } });
      expect(firstSpeed(s)).toBe(1);
    });

    it("drops non-object tracks", () => {
      const s = editorReducer(opened(proj()), update([null, "bad", videoTrack({ speed: 2 })] as unknown as TimelineTrack[]));
      expect(s.currentProject?.tracks).toHaveLength(1);
      expect(s.currentProject?.speed).toBe(2);
    });

    it("SYNC_CURRENT_PROJECT with unchanged tracks resyncs a stored speed that disagrees with them", () => {
      const s0 = opened(proj({ speed: 3 }));
      const s = editorReducer(s0, { type: "SYNC_CURRENT_PROJECT", payload: { tracks: s0.currentProject!.tracks } });
      expect(s.currentProject?.speed).toBe(1);
      expect(s.past).toHaveLength(1);
    });

    it("rejects a non-array updater result", () => {
      const s0 = opened(proj());
      const s = editorReducer(s0, update(() => null as unknown as TimelineTrack[]));
      expect(s).toBe(s0);
    });
  });
});
