import { describe, expect, it } from "vitest";
import { editorReducer, type VideoProject } from "../lib/editor-context";
import {
  MAX_BACKUP_BYTES,
  PROJECT_BACKUP_SCHEMA,
  PROJECT_BACKUP_VERSION,
  parseProjectBackup,
  serializeProjectBackup,
} from "../lib/project-backup";

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "proj_a",
    title: "旅行 Vlog",
    videoUri: "file:///videos/main.mp4",
    thumbnailUri: null,
    duration: 12.5,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    trimStart: 0,
    trimEnd: 12.5,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}

const TEXT_NUM = { x: 0.5, y: 0.5, fontSize: 24, rotation: 0 };
const STK_NUM = { x: 0.5, y: 0.5, scale: 1, rotation: 0 };

const envelope = (project: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ schema: PROJECT_BACKUP_SCHEMA, version: PROJECT_BACKUP_VERSION, exportedAt: "2026-02-01T00:00:00.000Z", project, ...extra });

describe("project backup", () => {
  it("serializes a pretty-printed envelope and round-trips the project", () => {
    const project = makeProject({ colorAdjustments: { brightness: 10, contrast: -5, saturation: 0, exposure: 0, temperature: 0, highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0 } });
    const json = serializeProjectBackup(project, "2026-02-01T00:00:00.000Z");
    expect(json).toContain("\n  ");
    const envelopeValue = JSON.parse(json);
    expect(envelopeValue).toMatchObject({ schema: PROJECT_BACKUP_SCHEMA, version: PROJECT_BACKUP_VERSION, exportedAt: "2026-02-01T00:00:00.000Z" });

    const result = parseProjectBackup(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toEqual([]);
    expect(result.project.id).toBe("proj_a");
    expect(result.project.title).toBe("旅行 Vlog");
    expect(result.project.duration).toBe(12.5);
    expect(result.project.colorAdjustments?.brightness).toBe(10);
    expect(result.project.colorAdjustments?.contrast).toBe(-5);
  });

  it("assigns a fresh id when it collides with an existing project", () => {
    const json = serializeProjectBackup(makeProject());
    const result = parseProjectBackup(json, { existingIds: new Set(["proj_a"]), createId: () => "proj_new" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.id).toBe("proj_new");
    expect(result.warnings).toHaveLength(1);
  });

  it("keeps drawing ids until the generated id is unused", () => {
    const ids = ["proj_a", "proj_b", "proj_c"];
    const result = parseProjectBackup(serializeProjectBackup(makeProject()), {
      existingIds: new Set(["proj_a", "proj_b"]),
      createId: () => ids.shift() ?? "proj_z",
    });
    expect(result.ok && result.project.id).toBe("proj_c");
  });

  it("assigns an id when missing and keeps a non-colliding id untouched", () => {
    const { id: _id, ...noId } = makeProject();
    const missing = parseProjectBackup(envelope(noId), { createId: () => "proj_gen" });
    expect(missing.ok && missing.project.id).toBe("proj_gen");
    expect(missing.ok && missing.warnings.length).toBe(1);

    const kept = parseProjectBackup(serializeProjectBackup(makeProject()), { existingIds: new Set(["other"]), createId: () => "proj_gen" });
    expect(kept.ok && kept.project.id).toBe("proj_a");
  });

  it("rejects empty, non-string, malformed and wrong-schema input", () => {
    expect(parseProjectBackup("").ok).toBe(false);
    expect(parseProjectBackup("   ").ok).toBe(false);
    expect(parseProjectBackup(undefined as unknown as string).ok).toBe(false);
    expect(parseProjectBackup(123 as unknown as string).ok).toBe(false);
    expect(parseProjectBackup("{not json").ok).toBe(false);
    expect(parseProjectBackup("[]").ok).toBe(false);
    expect(parseProjectBackup(JSON.stringify({ schema: "other", version: 1, project: makeProject() })).ok).toBe(false);
    expect(parseProjectBackup(JSON.stringify({ schema: PROJECT_BACKUP_SCHEMA, version: 2, project: makeProject() })).ok).toBe(false);
    expect(parseProjectBackup(envelope("nope")).ok).toBe(false);
    expect(parseProjectBackup(envelope([makeProject()])).ok).toBe(false);
    expect(parseProjectBackup(envelope(null)).ok).toBe(false);
  });

  it("rejects input larger than 5MB", () => {
    const big = envelope(makeProject({ title: "x".repeat(MAX_BACKUP_BYTES) }));
    const result = parseProjectBackup(big);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("5MB");
  });

  it("measures the size limit in bytes, not characters", () => {
    // 3 bytes per code unit: 1.8M chars stay below 5MB as characters but exceed it as UTF-8.
    const wide = envelope(makeProject({ title: "あ".repeat(1_800_000) }));
    expect(wide.length).toBeLessThan(MAX_BACKUP_BYTES);
    expect(parseProjectBackup(wide).ok).toBe(false);
  });

  it("strips prototype-pollution keys recursively", () => {
    const raw = `{"schema":"${PROJECT_BACKUP_SCHEMA}","version":1,"project":{"__proto__":{"polluted":true},"id":"p1","title":"T","videoUri":"u","duration":1,"tracks":[{"id":"t","type":"video","clips":[],"constructor":{"x":1},"nested":{"prototype":{"y":1},"keep":1}}]}}`;
    const result = parseProjectBackup(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const track = result.project.tracks[0] as unknown as Record<string, unknown>;
    expect(Object.keys(result.project)).not.toContain("__proto__");
    expect(Object.prototype.hasOwnProperty.call(track, "constructor")).toBe(false);
    expect(track.nested).toEqual({ keep: 1 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((result.project as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("rejects missing or invalid required fields", () => {
    const base = makeProject() as unknown as Record<string, unknown>;
    const without = (key: string) => {
      const { [key]: _removed, ...rest } = base;
      return rest;
    };
    expect(parseProjectBackup(envelope(without("title"))).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, title: "   " })).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, title: 5 })).ok).toBe(false);
    expect(parseProjectBackup(envelope(without("videoUri"))).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, videoUri: 1 })).ok).toBe(false);
    expect(parseProjectBackup(envelope(without("duration"))).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, duration: -1 })).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, duration: "3" })).ok).toBe(false);
    expect(parseProjectBackup(envelope({ ...base, duration: 0 })).ok).toBe(true);
  });

  it("trims the title and clamps colour adjustments", () => {
    const result = parseProjectBackup(envelope({ ...makeProject(), title: "  Hello  ", colorAdjustments: { brightness: 999, contrast: "x", saturation: -999 } }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.title).toBe("Hello");
    expect(result.project.colorAdjustments?.brightness).toBe(100);
    expect(result.project.colorAdjustments?.contrast).toBe(0);
    expect(result.project.colorAdjustments?.saturation).toBe(-100);
    expect(result.project.colorAdjustments?.vignetteAmount).toBe(0);
  });

  it("sanitizes adjustment layers and leaves tracks undefined (no synthesized defaults) when tracks is invalid", () => {
    const result = parseProjectBackup(envelope({ ...makeProject(), tracks: "bad", adjustmentLayers: "bad" }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.adjustmentLayers).toEqual([]);
    expect(result.project.tracks).toBeUndefined();
    expect(result.warnings.some((w) => w.includes("トラック"))).toBe(true);
  });

  it("drops malformed tracks with a warning", () => {
    const result = parseProjectBackup(envelope({ ...makeProject(), tracks: [{ id: "ok", type: "video", clips: [] }, "junk", { id: "x" }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.tracks).toHaveLength(1);
    expect(result.warnings).toHaveLength(1);
  });

  // Blocker 1
  it("forceNewId always assigns a fresh id even when the backup id is free", () => {
    const json = serializeProjectBackup(makeProject());
    const result = parseProjectBackup(json, { existingIds: new Set(), createId: () => "proj_fresh", forceNewId: true });
    expect(result.ok && result.project.id).toBe("proj_fresh");
    // a generator that returns the backup's own id still cannot reuse it
    const same = parseProjectBackup(json, { forceNewId: true, createId: () => "proj_a" });
    expect(same.ok && same.project.id).not.toBe("proj_a");
    expect(same.ok && same.project.id).toMatch(/^proj_a-\d+$/);
  });

  // Blocker 2
  it("guarantees uniqueness even when createId keeps returning an occupied or empty id", () => {
    const json = serializeProjectBackup(makeProject());
    const result = parseProjectBackup(json, { existingIds: new Set(["a", "proj_a", "a-1"]), createId: () => "a" });
    expect(result.ok && result.project.id).toBe("a-2");
    const empty = parseProjectBackup(json, { existingIds: new Set(["proj_a"]), createId: () => "" });
    expect(empty.ok && empty.project.id).toBe("proj-1");
    const { id: _id, ...noId } = makeProject();
    const missing = parseProjectBackup(envelope(noId), { existingIds: new Set(["a"]), createId: () => "a" });
    expect(missing.ok && missing.project.id).toBe("a-1");
  });

  // Blocker 3
  it("drops invalid entries from optional arrays so the editor never sees null items", () => {
    const result = parseProjectBackup(
      envelope({
        ...makeProject(),
        textOverlays: [null, { id: "t1", text: "hi", ...TEXT_NUM }, { id: "" }, "x", { text: "no id" }],
        stickers: [{ id: "s1", emoji: "⭐", ...STK_NUM }, null, 3],
        markers: [{ id: "m1", time: 1 }, { id: "m2", time: "1" }, { time: 2 }, null],
        beatMarkers: [{ time: 1 }, { time: Number.NaN }, { time: "2" }, null, []],
        voiceOvers: [{ uri: "file:///v.m4a" }, { uri: 1 }, null],
        effects: [{ type: "neon-glow" }, { type: 2 }, null],
        frameSlots: [{ id: "f1", videoUri: "u", duration: 3 }, { videoUri: "u", duration: 3 }, null],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const p = result.project;
    expect(p.textOverlays).toEqual([{ id: "t1", text: "hi", ...TEXT_NUM }]);
    expect(p.stickers).toEqual([{ id: "s1", emoji: "⭐", ...STK_NUM }]);
    expect(p.markers).toEqual([{ id: "m1", time: 1 }]);
    expect(p.beatMarkers).toEqual([{ time: 1 }]);
    expect(p.voiceOvers).toEqual([{ uri: "file:///v.m4a" }]);
    expect(p.effects).toEqual([{ type: "neon-glow" }]);
    expect(p.frameSlots).toEqual([{ id: "f1", videoUri: "u", duration: 3 }]);
    expect(result.warnings.length).toBe(7);
  });

  it("replaces non-array optional arrays and leaves absent ones absent", () => {
    const result = parseProjectBackup(envelope({ ...makeProject(), textOverlays: "bad", frameSlots: 5, stickers: {} }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.textOverlays).toEqual([]);
    expect(result.project.frameSlots).toEqual([]);
    expect(result.project.stickers).toBeUndefined();
    expect(result.project.markers).toBeUndefined();
  });

  // Blocker 4
  it("keeps legacy trim/speed edits when tracks is absent", () => {
    const { tracks: _tracks, ...legacy } = makeProject({ duration: 10, trimStart: 2, trimEnd: 8, speed: 2 });
    const result = parseProjectBackup(envelope(legacy));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.tracks).toBeUndefined();
    expect("tracks" in result.project).toBe(false);
    expect(result.project.trimStart).toBe(2);
    expect(result.project.trimEnd).toBe(8);
    expect(result.project.speed).toBe(2);
    expect(result.warnings).toEqual([]);
  });

  it("sanitizes trimStart / trimEnd / speed", () => {
    const bad = parseProjectBackup(envelope({ ...makeProject({ duration: 10 }), trimStart: "x", trimEnd: null, speed: -1 }));
    expect(bad.ok && [bad.project.trimStart, bad.project.trimEnd, bad.project.speed]).toEqual([0, 10, 1]);
    const out = parseProjectBackup(envelope({ ...makeProject({ duration: 10 }), trimStart: -5, trimEnd: 99, speed: 0 }));
    expect(out.ok && [out.project.trimStart, out.project.trimEnd, out.project.speed]).toEqual([0, 10, 1]);
    const inverted = parseProjectBackup(envelope({ ...makeProject({ duration: 10 }), trimStart: 8, trimEnd: 2 }));
    expect(inverted.ok && [inverted.project.trimStart, inverted.project.trimEnd]).toEqual([0, 10]);
  });

  // Blocker 5
  it("refuses to serialize a backup larger than MAX_BACKUP_BYTES", () => {
    const huge = makeProject({ title: "x".repeat(MAX_BACKUP_BYTES) });
    expect(() => serializeProjectBackup(huge)).toThrow(RangeError);
    expect(() => serializeProjectBackup(huge)).toThrow("5MB");
    // measured in UTF-8 bytes: 1.8M characters of 3 bytes each exceed the limit
    expect(() => serializeProjectBackup(makeProject({ title: "あ".repeat(1_800_000) }))).toThrow(RangeError);
    expect(() => serializeProjectBackup(makeProject())).not.toThrow();
  });
  it("drops textOverlays without string text, stickers without string emoji, and invalid frameSlots (blocker 2)", () => {
    const json = envelope({
      ...makeProject(),
      textOverlays: [{ id: "t1", ...TEXT_NUM }, { id: "t2", text: 5, ...TEXT_NUM }, { id: "t3", text: "ok", ...TEXT_NUM }],
      stickers: [{ id: "s1", ...STK_NUM }, { id: "s2", emoji: "🎉", ...STK_NUM }],
      frameSlots: [
        { id: "f1", videoUri: 3, duration: 1 },
        { videoUri: "file:///a.mp4", duration: 1 },
        { id: "f2", videoUri: null, duration: 0 },
        { id: "f3", videoUri: "file:///b.mp4", duration: 2 },
      ],
    });
    const result = parseProjectBackup(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.textOverlays.map((o) => o.id)).toEqual(["t3"]);
    expect(result.project.stickers?.map((o) => o.id)).toEqual(["s2"]);
    expect(result.project.frameSlots.map((o) => o.id)).toEqual(["f2", "f3"]);
    expect(result.warnings).toEqual(expect.arrayContaining([
      "不正なテキストを 2 件除外しました。",
      "不正なステッカーを 1 件除外しました。",
      "不正なフレームスロットを 2 件除外しました。",
    ]));
  });

  it("sanitizes track clips, nested compound clips and track types (blocker 3)", () => {
    const good = { id: "c1", sourceUri: "file:///v.mp4", name: "c1", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 };
    const json = envelope({
      ...makeProject(),
      tracks: [
        { id: "v", type: "video", label: "V", clips: [null, good, { id: "", sourceUri: "x" }, { id: "c2" }, "c3",
          { ...good, id: "cmp", compound: { label: "c", clips: [null, { ...good, id: "inner" }, { id: "bad" }] } }] },
        { id: "x", type: "nope", clips: [] },
        { id: "y", clips: [] },
        { id: "a", type: "audio", label: "A", clips: [] },
      ],
    });
    const result = parseProjectBackup(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tracks = result.project.tracks!;
    expect(tracks.map((t) => t.id)).toEqual(["v", "a"]);
    expect(tracks[0].clips.map((c) => c.id)).toEqual(["c1", "cmp"]);
    expect(tracks[0].clips[1].compound?.clips.map((c) => c.id)).toEqual(["inner"]);
    for (const t of tracks) for (const c of t.clips) expect(typeof c.sourceUri).toBe("string");
    expect(result.warnings).toEqual(expect.arrayContaining(["不正なトラックを除外しました。", "不正なクリップを 6 件除外しました。"]));
  });

  it("keeps a clip whose compound payload is not an object but drops the compound", () => {
    const good = { id: "c1", sourceUri: "file:///v.mp4", name: "c1", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 };
    const json = envelope({ ...makeProject(), tracks: [{ id: "v", type: "video", label: "V", clips: [{ ...good, compound: 7 }] }] });
    const result = parseProjectBackup(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.tracks?.[0].clips[0].id).toBe("c1");
    expect(result.project.tracks?.[0].clips[0].compound).toBeUndefined();
    expect(result.warnings).toContain("不正なクリップを 1 件除外しました。");
  });
  // Astra R3 blocker 1: sticker-panel calls `stk.scale.toFixed(1)`
  it("drops stickers / textOverlays / frameSlots whose numeric fields are missing or non-finite", () => {
    const result = parseProjectBackup(
      envelope({
        ...makeProject(),
        stickers: [
          { id: "s", emoji: "⭐" },
          { id: "s-str", emoji: "⭐", ...STK_NUM, scale: "1" },
          { id: "s-zero", emoji: "⭐", ...STK_NUM, scale: 0 },
          { id: "s-noy", emoji: "⭐", x: 0, scale: 1, rotation: 0 },
          { id: "s-ok", emoji: "⭐", ...STK_NUM },
        ],
        textOverlays: [
          { id: "t-nofont", text: "a", x: 0, y: 0, rotation: 0 },
          { id: "t-rot", text: "a", ...TEXT_NUM, rotation: null },
          { id: "t-ok", text: "a", ...TEXT_NUM },
        ],
        frameSlots: [
          { id: "f-nodur", videoUri: null },
          { id: "f-neg", videoUri: null, duration: -1 },
          { id: "f-ok", videoUri: null, duration: 0 },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.stickers?.map((s) => s.id)).toEqual(["s-ok"]);
    for (const s of result.project.stickers ?? []) expect(() => s.scale.toFixed(1)).not.toThrow();
    expect(result.project.textOverlays.map((t) => t.id)).toEqual(["t-ok"]);
    expect(result.project.frameSlots.map((f) => f.id)).toEqual(["f-ok"]);
    expect(result.warnings).toEqual(expect.arrayContaining([
      "不正なステッカーを 4 件除外しました。",
      "不正なテキストを 2 件除外しました。",
      "不正なフレームスロットを 2 件除外しました。",
    ]));
  });

  it("rejects the exact Astra sticker repro with a warning", () => {
    const result = parseProjectBackup(envelope({ ...makeProject(), stickers: [{ id: "s", emoji: "⭐" }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.stickers).toEqual([]);
    expect(result.warnings).toContain("不正なステッカーを 1 件除外しました。");
  });

  // Astra R3 blocker 2: mask-fx-panels calls `clip.trimStart.toFixed(1)`
  it("drops clips (top-level and compound) whose numeric fields are not valid finite numbers", () => {
    const good = { id: "c1", sourceUri: "file:///v.mp4", name: "c1", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 };
    const json = envelope({
      ...makeProject(),
      tracks: [
        {
          id: "v",
          type: "video",
          label: "V",
          volume: 1,
          clips: [
            { ...good, id: "str-trim", trimStart: "0" },
            { ...good, id: "nan", duration: null },
            { ...good, id: "no-speed", speed: undefined },
            { ...good, id: "zero-speed", speed: 0 },
            { ...good, id: "neg-vol", volume: -1 },
            { ...good, id: "neg-off", timelineOffset: -1 },
            { ...good, id: "inverted", trimStart: 4, trimEnd: 2 },
            { ...good, id: "bad-name", name: 3 },
            { ...good, id: "ok" },
            { ...good, id: "cmp", compound: { label: "c", clips: [{ ...good, id: "inner-bad", trimStart: "0" }, { ...good, id: "inner-ok" }] } },
          ],
        },
      ],
    });
    const result = parseProjectBackup(json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const clips = result.project.tracks![0].clips;
    expect(clips.map((c) => c.id)).toEqual(["ok", "cmp"]);
    expect(clips[1].compound?.clips.map((c) => c.id)).toEqual(["inner-ok"]);
    for (const c of [...clips, ...(clips[1].compound?.clips ?? [])]) {
      expect(() => [c.trimStart, c.trimEnd, c.duration, c.speed, c.volume, c.timelineOffset].map((n) => n.toFixed(1))).not.toThrow();
    }
    expect(result.warnings).toContain("不正なクリップを 9 件除外しました。");
  });

  it("rejects the exact Astra clip repro (trimStart: \"0\") with a warning", () => {
    const clip = { id: "c1", sourceUri: "file:///v.mp4", name: "c1", duration: 5, trimStart: "0", trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 };
    const result = parseProjectBackup(envelope({ ...makeProject(), tracks: [{ id: "v", type: "video", label: "V", clips: [clip] }] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.project.tracks?.[0].clips).toEqual([]);
    expect(result.warnings).toContain("不正なクリップを 1 件除外しました。");
  });

  it("defaults a missing clip name to \"\" and an invalid track volume to 1", () => {
    const { name: _name, ...noName } = { id: "c1", sourceUri: "file:///v.mp4", name: "x", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 };
    const result = parseProjectBackup(
      envelope({
        ...makeProject(),
        tracks: [
          { id: "v", type: "video", label: "V", volume: "loud", clips: [noName] },
          { id: "a", type: "audio", label: "A", clips: [] },
          { id: "b", type: "bgm", label: "B", volume: 0.4, clips: [] },
        ],
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tracks = result.project.tracks!;
    expect(tracks[0].clips[0].name).toBe("");
    expect(tracks.map((t) => t.volume)).toEqual([1, 1, 0.4]);
  });
});

describe("work area backup", () => {
  it("preserves output-time ranges on slowed tracks", () => {
    const workArea = { inPoint: 14, outPoint: 20, loop: true };
    const clip = { id: "slow", sourceUri: "v.mp4", duration: 10, trimStart: 0, trimEnd: 10,
      timelineOffset: 0, speed: 0.5, volume: 1 };
    const result = parseProjectBackup(envelope({ ...makeProject(), workArea,
      tracks: [{ id: "v", type: "video", label: "V", clips: [clip] }] }));
    expect(result.ok && result.project.workArea).toStrictEqual(workArea);
    if (result.ok) expect(JSON.parse(serializeProjectBackup(result.project)).project.workArea).toStrictEqual(workArea);
  });

  it("restores a cleared range and loop in one undo step and omits it after redo", () => {
    const project = makeProject();
    const workArea = { inPoint: 1, outPoint: 8, loop: true };
    const marked = editorReducer({
      currentProject: project, projects: [project], past: [], future: [], isLoading: false,
      activePanel: "none", historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    }, { type: "SYNC_CURRENT_PROJECT", payload: { workArea } });
    const cleared = editorReducer(marked, { type: "SYNC_CURRENT_PROJECT", payload: { workArea: undefined } });
    expect(cleared.past).toHaveLength(2);
    const undone = editorReducer(cleared, { type: "UNDO" });
    expect(undone.currentProject?.workArea).toEqual(workArea);
    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject?.workArea).toBeUndefined();
    expect(JSON.parse(serializeProjectBackup(redone.projects[0])).project).not.toHaveProperty("workArea");
  });

  it.each([true, false])("round trips loop %s with canonical fields", loop => {
    const points = { inPoint: 1, outPoint: 8 };
    const expected = loop ? { ...points, loop } : points;
    const project = makeProject({ workArea: { ...points, loop } });
    const json = serializeProjectBackup(project);
    expect(JSON.parse(json).project.workArea).toStrictEqual(expected);
    for (const input of [json, envelope(project)]) {
      const result = parseProjectBackup(input);
      expect(result.ok && result.project.workArea).toStrictEqual(expected);
    }
  });

  it("drops invalid ranges on both paths and leaves legacy projects untouched", () => {
    for (const workArea of [undefined, null, "bad", { inPoint: "1", outPoint: 2 },
      { inPoint: NaN, outPoint: 3 }, { inPoint: 1, outPoint: Infinity },
      { inPoint: 1, outPoint: 2, loop: "true" }, { inPoint: -1, outPoint: 2 },
      { inPoint: 1, outPoint: 13 }, { inPoint: 4, outPoint: 4 }, { inPoint: 5, outPoint: 2 }]) {
      const project = makeProject({ workArea: workArea as VideoProject["workArea"] });
      expect(JSON.parse(serializeProjectBackup(project)).project).not.toHaveProperty("workArea");
      const result = parseProjectBackup(envelope(project));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.project).not.toHaveProperty("workArea");
    }
  });
});

describe("track metadata in backups", () => {
  it("round-trips custom labels and arbitrary valid colors", () => {
    const track = { id: "voice", type: "audio" as const, label: "台詞 🎙", color: "#aB120c",
      clips: [], isMuted: false, isSolo: false, volume: 1, isLocked: true };
    const result = parseProjectBackup(serializeProjectBackup(makeProject({ tracks: [track] })));
    expect(result.ok && result.project.tracks).toEqual([track]);
  });

  it("repairs malformed metadata using per-type numbering", () => {
    const tracks = [
      { type: "video", clips: [], label: 42, color: null },
      { type: "audio", clips: [], label: " \t ", color: "#abc" },
      { type: "video", clips: [], label: "", color: "red" },
      { type: "bgm", clips: [], label: " A\nB ", color: [] },
    ];
    const result = parseProjectBackup(envelope({ ...makeProject(), tracks }));
    expect(result.ok && result.project.tracks).toMatchObject([
      { label: "ビデオ 1", color: "#6366F1" },
      { label: "音声 1", color: "#F59E0B" },
      { label: "ビデオ 2", color: "#6366F1" },
      { label: "A B", color: "#10B981" },
    ]);
  });
});

describe("clip availability in backups", () => {
  it("keeps only literal true on export and on import of untrusted JSON", () => {
    const clips = [true, false, "true", 1, null, undefined].map((isDisabled, index) => ({
      id: String(index), name: "clip", sourceUri: "file:///v.mp4", duration: 5, trimStart: 0, trimEnd: 5,
      timelineOffset: 0, speed: 1, volume: 1, isDisabled: isDisabled as boolean,
    }));
    const project = makeProject({ tracks: [{ id: "v", type: "video", label: "V", color: "#ffffff",
      isMuted: false, isSolo: false, volume: 1, clips }] });
    const json = serializeProjectBackup(project);
    const check = (saved: { isDisabled?: boolean }[]) => {
      expect(saved).toHaveLength(clips.length);
      expect(saved[0].isDisabled).toBe(true);
      for (const item of saved.slice(1)) expect(item).not.toHaveProperty("isDisabled");
    };
    check(JSON.parse(json).project.tracks[0].clips);
    for (const source of [json, envelope(project)]) {
      const result = parseProjectBackup(source);
      if (!result.ok) throw new Error("Backup failed to parse");
      check(result.project.tracks![0].clips);
    }
  });
});

describe("clip metadata in backups", () => {
  it("sanitizes both exported clips and untrusted imports without changing the source", () => {
    const base = { name: "clip", sourceUri: "v.mp4", duration: 5, trimStart: 0, trimEnd: 5,
      timelineOffset: 0, speed: 1, volume: 1 };
    const clips = [
      { ...base, id: "a", labelColor: "#abC123", note: " B\nroll " },
      { ...base, id: "b", labelColor: "#fff", note: " \t" },
      { ...base, id: "c", labelColor: "red", note: 12 as unknown as string },
    ];
    const project = makeProject({ tracks: [{ id: "v", type: "video", label: "V", color: "#ffffff",
      isMuted: false, isSolo: false, volume: 1, clips }] });
    const expected = [{ ...base, id: "a", labelColor: "#abC123", note: "B roll" },
      { ...base, id: "b" }, { ...base, id: "c" }];
    const json = serializeProjectBackup(project);
    expect(JSON.parse(json).project.tracks[0].clips).toStrictEqual(expected);
    expect(clips[0].note).toBe(" B\nroll ");
    for (const source of [json, envelope(project)]) {
      const result = parseProjectBackup(source);
      if (!result.ok) throw new Error(result.error);
      expect(result.project.tracks![0].clips).toStrictEqual(expected);
    }
  });
});
