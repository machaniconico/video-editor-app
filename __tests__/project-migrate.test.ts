/// <reference types="vite/client" />
/**
 * R3 受け入れテスト: ProjectDocV2 への純粋な移行 `migrateProject`。
 *
 * 仕様(実装より先に作成。優先順は上が強い):
 *  1. .omc/plans/project-doc-v2-migration-clarifications.md (AM-1〜AM-6)
 *  2. .omc/plans/project-doc-v2-migration-preflight.md §2〜§6
 *  3. .omc/plans/p1-composition-design.md §2, §8.1
 *
 * MG-18 / MG-19 と M6 アダプタはこのファイルの対象外。
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

import type { VideoProject } from "../lib/editor-context";
import { buildApplyUpdates, deriveEditorState } from "../lib/editor-sync";

/** テストが使う公開 API の最小の型(本番モジュールが無くても型検査できるようにする) */
type MigrationModule = {
  migrateProject: (input: unknown) => unknown;
  MigrationError: new (...args: never[]) => unknown;
};

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const migrationModules = import.meta.glob<Partial<MigrationModule>>("../lib/project/migrate.ts", { eager: true });

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

type Obj = Record<string, any>;
type Report = { migrated: boolean; dropped: string[]; repaired: string[] };
type Result = { project: Obj; report: Report };

/** 本番モジュールと公開 API の存在を確認して返す。移行の例外を捕捉する try の外で呼ぶこと */
function loadMigration(): MigrationModule {
  const mod = migrationModules["../lib/project/migrate.ts"];
  if (!mod) throw new Error("本番モジュール lib/project/migrate.ts がありません");
  const { migrateProject, MigrationError } = mod;
  if (typeof migrateProject !== "function") {
    throw new Error("lib/project/migrate.ts が関数 migrateProject を export していません");
  }
  if (typeof MigrationError !== "function") {
    throw new Error("lib/project/migrate.ts がクラス MigrationError を export していません");
  }
  return { migrateProject, MigrationError };
}

const migrate = (input: unknown): Result => loadMigration().migrateProject(input) as Result;

/** 仕様の正規化 N */
const N = (x: unknown): any => JSON.parse(JSON.stringify(x));

const LEGACY_KEYS = [
  "videoUri",
  "duration",
  "trimStart",
  "trimEnd",
  "speed",
  "filter",
  "textOverlay",
  "bgmTrack",
  "effects",
  "colorAdjustments",
] as const;

const T = "2026-01-01T00:00:00.000Z";
const EPOCH = "1970-01-01T00:00:00.000Z";

/** §8 の共通フィクスチャ `base`(毎回新しいオブジェクト) */
const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: T,
  updatedAt: T,
  trimStart: 0,
  trimEnd: 10,
  filter: null,
  textOverlay: null,
  textOverlays: [],
  bgmTrack: null,
  speed: 1,
  frameLayout: "single",
  frameSlots: [],
  tracks: [],
  ...o,
});

const clip = (id: string, o: Obj = {}): Obj => ({
  id,
  sourceUri: "file:///a.mp4",
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const vtrack = (clips: unknown, o: Obj = {}): Obj => ({
  id: "v1",
  type: "video",
  label: "V1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000",
  isHidden: false,
  ...o,
});

const atrack = (clips: unknown, o: Obj = {}): Obj => ({
  id: "a",
  type: "audio",
  label: "A1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#111",
  ...o,
});

const adjTrack = (clips: unknown, o: Obj = {}): Obj => ({
  id: "adj1",
  type: "adjustment",
  label: "Adj",
  color: "#222",
  isHidden: false,
  clips,
  ...o,
});

const adjClip = (effects: unknown, o: Obj = {}): Obj => ({
  id: "ac1",
  timelineOffset: 0,
  endTime: null,
  effects,
  ...o,
});

/** 完全で正準な v2 文書(移行しても何も変わらない) */
const v2doc = (o: Obj = {}): Obj => ({
  schemaVersion: 2,
  id: "p1",
  title: "t",
  thumbnailUri: null,
  createdAt: T,
  updatedAt: T,
  aspectRatio: "16:9",
  textRefWidth: 360,
  tracks: [vtrack([clip("c1")])],
  textOverlays: [],
  ...o,
});

const overlay = (o: Obj = {}): Obj => ({
  id: "t1",
  text: "A",
  fontSize: 24,
  color: "#FFFFFF",
  position: "center",
  bold: false,
  italic: false,
  x: 50,
  y: 50,
  rotation: 0,
  startTime: 0,
  endTime: 5,
  ...o,
});

const oldText = (o: Obj = {}): Obj => ({
  text: "Hi",
  fontSize: 32,
  color: "#FF0000",
  position: "bottom",
  bold: false,
  italic: false,
  ...o,
});

const bgm = (o: Obj = {}): Obj => ({
  id: "b",
  title: "T",
  category: "c",
  uri: "file:///m.mp3",
  duration: 30,
  volume: 0.5,
  ...o,
});

const colorAdj = (o: Obj = {}): Obj => ({
  brightness: 0,
  contrast: 0,
  saturation: 0,
  exposure: 0,
  temperature: 0,
  highlights: 0,
  shadows: 0,
  sharpness: 0,
  fade: 0,
  vignetteAmount: 0,
  ...o,
});

const colorParams = (o: Obj = {}): Obj => ({
  brightness: 0,
  contrast: 0,
  saturation: 0,
  exposure: 0,
  temperature: 0,
  highlights: 0,
  shadows: 0,
  fade: 0,
  ...o,
});

const synthVideoTrack = (clipOverrides: Obj = {}): Obj => ({
  id: "p1:v",
  type: "video",
  label: "ビデオ 1",
  clips: [
    {
      id: "p1:v:0",
      sourceUri: "file:///a.mp4",
      name: "メイン動画",
      duration: 10,
      trimStart: 0,
      trimEnd: 10,
      timelineOffset: 0,
      speed: 1,
      volume: 1,
      ...clipOverrides,
    },
  ],
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#6366F1",
  isHidden: false,
});

const synthBgmTrack = (clipOverrides: Obj = {}): Obj => ({
  id: "p1:bgm",
  type: "bgm",
  label: "BGM 1",
  clips: [
    {
      id: "p1:bgm:0",
      sourceUri: "file:///m.mp3",
      name: "T",
      duration: 30,
      trimStart: 0,
      trimEnd: 30,
      timelineOffset: 0,
      speed: 1,
      volume: 0.5,
      ...clipOverrides,
    },
  ],
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#10B981",
});

const synthAdjTrack = (effects: Obj[]): Obj => ({
  id: "p1:adj",
  type: "adjustment",
  label: "調整 1",
  color: "#9CA3AF",
  isHidden: false,
  clips: [{ id: "p1:adj:0", timelineOffset: 0, endTime: null, effects }],
});

const adjTracks = (project: Obj): Obj[] => project.tracks.filter((t: Obj) => t.type === "adjustment");
const bgmTracks = (project: Obj): Obj[] => project.tracks.filter((t: Obj) => t.type === "bgm");
const trackIds = (project: Obj): string[] => project.tracks.map((t: Obj) => t.id);
const allClips = (project: Obj): Obj[] => project.tracks.flatMap((t: Obj) => t.clips);
const synthEffects = (project: Obj): Obj[] => project.tracks[project.tracks.length - 1].clips[0].effects;

function catchError(input: unknown): unknown {
  const { migrateProject } = loadMigration();
  try {
    migrateProject(input);
  } catch (e) {
    return e;
  }
  throw new Error("migrateProject が例外を投げなかった");
}

function expectMigrationError(input: unknown, code: "INVALID" | "UNSUPPORTED_VERSION", path?: string | RegExp) {
  const { MigrationError } = loadMigration();
  const e = catchError(input);
  expect(e).toBeInstanceOf(MigrationError);
  const err = e as { code: string; path?: string };
  expect(err.code).toBe(code);
  if (typeof path === "string") expect(err.path).toBe(path);
  else if (path) expect(err.path).toMatch(path);
}

function deepFreeze<V>(v: V): V {
  if (v !== null && typeof v === "object") {
    Object.values(v as Obj).forEach(deepFreeze);
    Object.freeze(v);
  }
  return v;
}

/** 出力のすべてのオブジェクト・配列を書き換える(入力との参照共有を検出する) */
function scramble(v: unknown): void {
  if (Array.isArray(v)) {
    v.forEach(scramble);
    v.push("__mutated__");
  } else if (v !== null && typeof v === "object") {
    const o = v as Obj;
    Object.values(o).forEach(scramble);
    for (const k of Object.keys(o)) if (o[k] === null || typeof o[k] !== "object") o[k] = "__mutated__";
    o.__mutated__ = true;
  }
}

/** legacy の全機能と持ち越し項目を含む v1 入力 */
const everythingV1 = (): Obj =>
  base({
    tracks: [atrack([clip("a1", { transition: { type: "fade", duration: 0.5 } })])],
    trimStart: 2,
    trimEnd: 6,
    speed: 2,
    filter: { id: "mono", name: "モノクロ", intensity: 80 },
    colorAdjustments: colorAdj({ brightness: 10, saturation: -20, sharpness: 30, vignetteAmount: 40 }),
    effects: [
      { type: "vhs", intensity: 50 },
      { type: "grain", intensity: 20 },
    ],
    textOverlay: oldText({ shadow: { color: "#000000", offsetX: 1, offsetY: 1, blur: 2 } }),
    bgmTrack: bgm(),
    stickers: [{ id: "s1", emoji: "🔥", x: 10, y: 20, scale: 1, rotation: 0, startTime: 0, endTime: 3 }],
    unknownTop: { nested: [{ deep: 1 }] },
  });

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

describe("MG-01 schemaVersion なし → 2 を付与し legacy 10 項目を持たない", () => {
  it("完全な v2 形になり、既存トラックは入力と一致する", () => {
    const input = base({ tracks: [vtrack([clip("c1")])] });
    const { project, report } = migrate(input);

    expect(project.schemaVersion).toBe(2);
    for (const key of LEGACY_KEYS) expect(project).not.toHaveProperty(key);
    expect(project.tracks[0]).toStrictEqual(vtrack([clip("c1")]));
    expect(project).toStrictEqual({
      schemaVersion: 2,
      id: "p1",
      title: "t",
      thumbnailUri: null,
      createdAt: T,
      updatedAt: T,
      aspectRatio: "16:9",
      textRefWidth: 360,
      tracks: [vtrack([clip("c1")])],
      textOverlays: [],
      frameLayout: "single",
      frameSlots: [],
    });
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("effects / colorAdjustments を含む legacy キーが値を持っていても出力に残らない", () => {
    const { project } = migrate(everythingV1());
    for (const key of LEGACY_KEYS) expect(project).not.toHaveProperty(key);
  });
});

describe("MG-02 tracks 空 → 旧単一クリップ項目から video トラックを合成", () => {
  it("合成トラックは完全形で一致する", () => {
    const { project, report } = migrate(base({ trimStart: 2, trimEnd: 6, speed: 2 }));
    expect(project.tracks).toStrictEqual([synthVideoTrack({ trimStart: 2, trimEnd: 6, speed: 2 })]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("合成トラックは既存トラックより前に置かれ、既存トラックは順序も内容も不変", () => {
    const first = atrack([clip("a1")], { id: "a-first" });
    const second = atrack([clip("a2")], { id: "a-second" });
    const { project } = migrate(base({ tracks: [first, second] }));
    expect(project.tracks).toStrictEqual([synthVideoTrack(), N(first), N(second)]);
  });

  it("tracks が null / キー無しでも [] とみなして合成し、repaired に載せない", () => {
    const withoutKey = base();
    delete withoutKey.tracks;
    for (const input of [base({ tracks: null }), withoutKey]) {
      const { project, report } = migrate(input);
      expect(project.tracks).toStrictEqual([synthVideoTrack()]);
      expect(report.repaired).toStrictEqual([]);
      expect(report.dropped).toStrictEqual([]);
    }
  });

  it("長さ不明(duration: null, trimEnd: null)は合成クリップでも null のまま", () => {
    const { project } = migrate(base({ duration: null, trimEnd: null }));
    expect(project.tracks[0].clips[0].duration).toBeNull();
    expect(project.tracks[0].clips[0].trimEnd).toBeNull();
  });
});

describe("MG-03 video クリップが 1 本でもあれば旧項目を無視 / clips が空の video トラックだけなら合成する", () => {
  it("(a) video クリップがあれば legacy の trimStart を無視する", () => {
    const { project, report } = migrate(base({ trimStart: 5, tracks: [vtrack([clip("c1", { trimStart: 1 })])] }));
    expect(project.tracks).toHaveLength(1);
    expect(project.tracks[0].clips[0].trimStart).toBe(1);
    expect(report.dropped).toStrictEqual([]);
  });

  it("(b) video トラックの clips が空なら、audio にクリップがあっても先頭に合成する", () => {
    const { project } = migrate(base({ tracks: [vtrack([]), atrack([clip("a1")])] }));
    expect(trackIds(project)).toStrictEqual(["p1:v", "v1", "a"]);
    expect(project.tracks[0]).toStrictEqual(synthVideoTrack());
    expect(project.tracks[1]).toStrictEqual(vtrack([]));
  });

  it("(c) クリップを持つ video トラックが hidden でも合成しない", () => {
    const hidden = vtrack([clip("c1")], { isHidden: true });
    const { project } = migrate(base({ tracks: [hidden] }));
    expect(project.tracks).toStrictEqual([N(hidden)]);
  });

  it("(d) 2 本目の video トラックだけがクリップを持っていても合成しない", () => {
    const { project } = migrate(base({ tracks: [vtrack([]), vtrack([clip("c1")], { id: "v2" })] }));
    expect(trackIds(project)).toStrictEqual(["v1", "v2"]);
  });
});

describe("MG-04 videoUri が空白 → 合成せず例外も出さない", () => {
  it.each([
    ["空白のみ", "  "],
    ["空文字", ""],
    ["null", null],
  ])("videoUri が %s なら tracks は []", (_label, videoUri) => {
    const { project } = migrate(base({ videoUri, tracks: [] }));
    expect(project.tracks).toStrictEqual([]);
    expect(project).not.toHaveProperty("videoUri");
  });
});

describe("MG-05 filter → 末尾の adjustment トラックに preset", () => {
  const filter = { id: "mono", name: "モノクロ", intensity: 80 };
  const preset = { id: "p1:adj:0:e0", enabled: true, type: "preset", presetId: "mono", intensity: 80 };

  it("adjustment トラックは完全形で末尾に追加され、メディア用キーを持たない", () => {
    const { project, report } = migrate(base({ filter, tracks: [vtrack([clip("c1")])] }));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")]), synthAdjTrack([preset])]);
    // filter.name は dropped に載せない
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("video 合成と併用すると [video, adjustment] の順", () => {
    const { project } = migrate(base({ filter }));
    expect(project.tracks).toStrictEqual([synthVideoTrack(), synthAdjTrack([preset])]);
  });

  it("intensity: null → 100 とし repaired に filter.intensity を載せる", () => {
    const { project, report } = migrate(base({ filter: { ...filter, intensity: null }, tracks: [vtrack([clip("c1")])] }));
    expect(synthEffects(project)).toStrictEqual([{ ...preset, intensity: 100 }]);
    expect(report.repaired).toStrictEqual(["filter.intensity"]);
    expect(report.dropped).toStrictEqual([]);
  });

  it('{ id: "original" } は filter なしと同じでトラックを作らない', () => {
    const { project, report } = migrate(
      base({ filter: { id: "original", name: "オリジナル", intensity: 100 }, tracks: [vtrack([clip("c1")])] }),
    );
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")])]);
    expect(report.dropped).toStrictEqual([]);
  });

  it("未知の presetId はそのまま保持する", () => {
    const { project } = migrate(base({ filter: { id: "future-look", name: "?", intensity: 30 } }));
    expect(synthEffects(project)).toStrictEqual([{ ...preset, presetId: "future-look", intensity: 30 }]);
  });
});

describe("MG-06 colorAdjustments → color / vignette / sharpen に分解、全 0 は生成しない", () => {
  const withColor = (c: unknown) => base({ colorAdjustments: c, tracks: [vtrack([clip("c1")])] });

  it("color(8 キー) → vignette → sharpen の順で完全形になる", () => {
    const { project, report } = migrate(
      withColor(colorAdj({ brightness: 10, saturation: -20, sharpness: 30, vignetteAmount: 40 })),
    );
    expect(project.tracks).toStrictEqual([
      vtrack([clip("c1")]),
      synthAdjTrack([
        { id: "p1:adj:0:e0", enabled: true, type: "color", params: colorParams({ brightness: 10, saturation: -20 }) },
        { id: "p1:adj:0:e1", enabled: true, type: "vignette", amount: 40 },
        { id: "p1:adj:0:e2", enabled: true, type: "sharpen", amount: 30 },
      ]),
    ]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("全 0 かつ filter null かつ effects 空なら adjustment トラックを作らない", () => {
    const { project, report } = migrate(base({ colorAdjustments: colorAdj(), effects: [], tracks: [vtrack([clip("c1")])] }));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")])]);
    expect(report.dropped).toStrictEqual([]);
    expect(report.repaired).toStrictEqual([]);
  });

  it.each(["brightness", "contrast", "saturation", "exposure", "temperature", "highlights", "shadows", "fade"])(
    "8 キーのうち %s だけが非 0 でも color を 1 個生成する",
    (key) => {
      const { project } = migrate(withColor(colorAdj({ [key]: 5 })));
      expect(synthEffects(project)).toStrictEqual([
        { id: "p1:adj:0:e0", enabled: true, type: "color", params: colorParams({ [key]: 5 }) },
      ]);
    },
  );

  it("sharpness だけなら sharpen のみ(color は作らない)", () => {
    const { project } = migrate(withColor(colorAdj({ sharpness: 30 })));
    expect(synthEffects(project)).toStrictEqual([{ id: "p1:adj:0:e0", enabled: true, type: "sharpen", amount: 30 }]);
  });

  it("vignetteAmount だけなら vignette のみ(color は作らない)", () => {
    const { project } = migrate(withColor(colorAdj({ vignetteAmount: 40 })));
    expect(synthEffects(project)).toStrictEqual([{ id: "p1:adj:0:e0", enabled: true, type: "vignette", amount: 40 }]);
  });

  it("vignetteAmount / sharpness が 0 以下なら生成しない", () => {
    const { project } = migrate(withColor(colorAdj({ vignetteAmount: -1, sharpness: -1 })));
    expect(adjTracks(project)).toStrictEqual([]);
  });

  it("キーが無い項目は 0 で埋め、repaired に載せない", () => {
    const { project, report } = migrate(withColor({ saturation: -20 }));
    expect(synthEffects(project)[0].params).toStrictEqual(colorParams({ saturation: -20 }));
    expect(report.repaired).toStrictEqual([]);
  });

  it("brightness: null → 0 とし repaired に colorAdjustments.brightness を載せる", () => {
    const { project, report } = migrate(withColor(colorAdj({ brightness: null, saturation: -20 })));
    expect(synthEffects(project)[0].params).toStrictEqual(colorParams({ saturation: -20 }));
    expect(report.repaired).toStrictEqual(["colorAdjustments.brightness"]);
  });
});

describe("MG-07 effects[] → fx(順序保持、スタック末尾)", () => {
  const filter = { id: "mono", name: "モノクロ", intensity: 80 };
  const tracks = () => [vtrack([clip("c1")])];

  it("preset の後に fx が旧配列順で並ぶ", () => {
    const { project } = migrate(
      base({
        filter,
        effects: [
          { type: "vhs", intensity: 50 },
          { type: "grain", intensity: 20 },
        ],
        tracks: tracks(),
      }),
    );
    expect(synthEffects(project)).toStrictEqual([
      { id: "p1:adj:0:e0", enabled: true, type: "preset", presetId: "mono", intensity: 80 },
      { id: "p1:adj:0:e1", enabled: true, type: "fx", fx: "vhs", intensity: 50 },
      { id: "p1:adj:0:e2", enabled: true, type: "fx", fx: "grain", intensity: 20 },
    ]);
  });

  it("全種: preset → color → vignette → sharpen → fx → fx、id は e0〜e5", () => {
    const { project } = migrate(
      base({
        filter,
        colorAdjustments: colorAdj({ brightness: 10, sharpness: 30, vignetteAmount: 40 }),
        effects: [
          { type: "vhs", intensity: 50 },
          { type: "grain", intensity: 20 },
        ],
        tracks: tracks(),
      }),
    );
    const effects = synthEffects(project);
    expect(effects.map((e) => e.type)).toStrictEqual(["preset", "color", "vignette", "sharpen", "fx", "fx"]);
    expect(effects.map((e) => e.id)).toStrictEqual([0, 1, 2, 3, 4, 5].map((k) => `p1:adj:0:e${k}`));
    expect(effects.every((e) => e.enabled === true)).toBe(true);
    expect(effects.slice(4).map((e) => e.fx)).toStrictEqual(["vhs", "grain"]);
  });

  it('旧 effects の "vignette" は fx になり、vignetteAmount 由来の vignette と統合しない', () => {
    const { project } = migrate(
      base({
        colorAdjustments: colorAdj({ vignetteAmount: 40 }),
        effects: [{ type: "vignette", intensity: 50 }],
        tracks: tracks(),
      }),
    );
    expect(synthEffects(project)).toStrictEqual([
      { id: "p1:adj:0:e0", enabled: true, type: "vignette", amount: 40 },
      { id: "p1:adj:0:e1", enabled: true, type: "fx", fx: "vignette", intensity: 50 },
    ]);
  });

  it("fx の intensity が非有限なら 100", () => {
    const { project } = migrate(base({ effects: [{ type: "vhs", intensity: null }], tracks: tracks() }));
    expect(synthEffects(project)).toStrictEqual([
      { id: "p1:adj:0:e0", enabled: true, type: "fx", fx: "vhs", intensity: 100 },
    ]);
  });

  it("不正な要素は dropped に入力添字で載せ、残りだけを変換する", () => {
    const { project, report } = migrate(
      base({ effects: [null, { type: "vhs", intensity: 50 }, { type: 1, intensity: 5 }, "x"], tracks: tracks() }),
    );
    expect(synthEffects(project)).toStrictEqual([
      { id: "p1:adj:0:e0", enabled: true, type: "fx", fx: "vhs", intensity: 50 },
    ]);
    expect(report.dropped).toStrictEqual(["effects[0]", "effects[2]", "effects[3]"]);
  });

  it("effects が null / キー無しなら何も作らず、何も報告しない", () => {
    for (const input of [base({ effects: null, tracks: tracks() }), base({ tracks: tracks() })]) {
      const { project, report } = migrate(input);
      expect(project.tracks).toStrictEqual(tracks());
      expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
    }
  });
});

describe("MG-08 旧 textOverlay を完全な TextOverlay に実体化", () => {
  const materialized = {
    id: "legacy-text",
    text: "Hi",
    fontSize: 32,
    color: "#FF0000",
    position: "bottom",
    bold: false,
    italic: false,
    x: 10,
    y: 80,
    rotation: 0,
    startTime: 0,
    endTime: null,
    alignment: "center",
  };

  it("完全形になり dropped に載らない", () => {
    const { project, report } = migrate(base({ textOverlay: oldText(), tracks: [vtrack([clip("c1")])] }));
    expect(project.textOverlays).toStrictEqual([materialized]);
    expect(project).not.toHaveProperty("textOverlay");
    expect(report.dropped).toStrictEqual([]);
  });

  it.each([
    ["top", 10],
    ["center", 45],
    ["bottom", 80],
  ])("position %s → y %i", (position, y) => {
    const { project } = migrate(base({ textOverlay: oldText({ position }) }));
    expect(project.textOverlays).toStrictEqual([{ ...materialized, position, y }]);
  });

  it("既存の id / rotation / alignment は保持し、x / y / startTime / endTime は強制上書きする", () => {
    const { project } = migrate(
      base({
        textOverlay: oldText({ id: "t9", rotation: 15, alignment: "left", x: 70, y: 3, startTime: 3, endTime: 5 }),
      }),
    );
    expect(project.textOverlays).toStrictEqual([{ ...materialized, id: "t9", rotation: 15, alignment: "left" }]);
  });

  it("fontFamily・装飾・未知キーを写す", () => {
    const extras = {
      fontFamily: "serif",
      letterSpacing: 4,
      lineHeight: 1.6,
      outline: { color: "#000000", width: 2 },
      shadow: { color: "#000000", offsetX: 1, offsetY: 1, blur: 2 },
      background: { color: "#000000", opacity: 0.5 },
      animationIn: { type: "fade-in", duration: 1 },
      animationOut: { type: "fade-out", duration: 1 },
      unknownOverlayKey: { a: 1 },
    };
    const { project } = migrate(base({ textOverlay: oldText(N(extras)) }));
    expect(project.textOverlays).toStrictEqual([{ ...materialized, ...extras }]);
  });

  it("text だけの旧データは既定値を補う", () => {
    const { project } = migrate(base({ textOverlay: { text: "Hi" } }));
    expect(project.textOverlays).toStrictEqual([
      { ...materialized, fontSize: 24, color: "#FFFFFF", position: "center", y: 45 },
    ]);
  });

  it('空の id は "legacy-text"、不正な position は "center"', () => {
    const { project } = migrate(base({ textOverlay: oldText({ id: "", position: "middle" }) }));
    expect(project.textOverlays).toStrictEqual([{ ...materialized, position: "center", y: 45 }]);
  });

  it("textOverlays が null でも空とみなして実体化し、repaired に載せない", () => {
    const { project, report } = migrate(base({ textOverlays: null, textOverlay: oldText() }));
    expect(project.textOverlays).toStrictEqual([materialized]);
    expect(report.repaired).toStrictEqual([]);
  });
});

describe("MG-09 textOverlays 非空 / 空白のみなら旧 textOverlay を捨てる", () => {
  it("(a) textOverlays が非空なら旧テキストを捨てて dropped に記録する", () => {
    const { project, report } = migrate(
      base({ textOverlays: [overlay()], textOverlay: oldText(), tracks: [vtrack([clip("c1")])] }),
    );
    expect(project.textOverlays).toStrictEqual([overlay()]);
    expect(report.dropped).toStrictEqual(["textOverlay"]);
  });

  it("(b) 空白のみの旧テキストは実体化せず、dropped にも載せない", () => {
    const { project, report } = migrate(base({ textOverlay: oldText({ text: "  " }), tracks: [vtrack([clip("c1")])] }));
    expect(project.textOverlays).toStrictEqual([]);
    expect(report.dropped).toStrictEqual([]);
  });

  it("(c) textOverlays が非空でも、空白のみの旧テキストは dropped に載せない", () => {
    const { project, report } = migrate(
      base({ textOverlays: [overlay()], textOverlay: oldText({ text: "  " }), tracks: [vtrack([clip("c1")])] }),
    );
    expect(project.textOverlays).toStrictEqual([overlay()]);
    expect(report.dropped).toStrictEqual([]);
  });
});

describe("MG-10 bgmTrack: uri ありは bgm トラック化、それ以外は捨てて記録", () => {
  const withBgm = (b: Obj, tracks: Obj[] = [vtrack([clip("c1")])]) => base({ bgmTrack: b, tracks });

  it("(a) 完全形の bgm トラックを末尾に合成する", () => {
    const { project, report } = migrate(withBgm(bgm()));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")]), synthBgmTrack()]);
    // bgm.id / category は dropped に載せない
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it('title が無ければ clip name は "BGM"', () => {
    const input = bgm();
    delete input.title;
    const { project } = migrate(withBgm(input));
    expect(project.tracks[1]).toStrictEqual(synthBgmTrack({ name: "BGM" }));
  });

  it("volume: null → 1(0.7 ではない)", () => {
    const { project } = migrate(withBgm(bgm({ volume: null })));
    expect(project.tracks[1]).toStrictEqual(synthBgmTrack({ volume: 1 }));
  });

  it.each([
    ["uri が空文字", { uri: "" }],
    ["uri が空白のみ", { uri: " " }],
    ["duration が null", { duration: null }],
    ["duration が NaN", { duration: NaN }],
  ])("(b) %s なら合成せず dropped に記録する", (_label, patch) => {
    const { project, report } = migrate(withBgm(bgm(patch)));
    expect(bgmTracks(project)).toStrictEqual([]);
    expect(report.dropped).toStrictEqual(["bgmTrack"]);
  });

  it("(c) クリップを持つ bgm トラックが既にあれば合成せず dropped に記録する", () => {
    const existing = atrack([clip("b1")], { id: "b-existing", type: "bgm" });
    const { project, report } = migrate(withBgm(bgm(), [vtrack([clip("c1")]), existing]));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")]), N(existing)]);
    expect(report.dropped).toStrictEqual(["bgmTrack"]);
  });

  it("clips が空の bgm トラックしか無ければ合成する", () => {
    const empty = atrack([], { id: "b-empty", type: "bgm" });
    const { project, report } = migrate(withBgm(bgm(), [vtrack([clip("c1")]), empty]));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")]), N(empty), synthBgmTrack()]);
    expect(report.dropped).toStrictEqual([]);
  });

  it('filter 併用時の末尾は ["p1:bgm", "p1:adj"]', () => {
    const { project } = migrate(base({ bgmTrack: bgm(), filter: { id: "mono", name: "モノクロ", intensity: 80 } }));
    expect(trackIds(project)).toStrictEqual(["p1:v", "p1:bgm", "p1:adj"]);
  });
});

describe("MG-11 linkGroupId を導出せず既存値は保持する", () => {
  it.each([
    ["レンジがずれた音声(現行は URI 一致で対応)", { trimEnd: 9, volume: 0.5 }],
    ["同一レンジの音声", {}],
  ])("%s でも全クリップに linkGroupId キーが無い", (_label, patch) => {
    const tracks = [vtrack([clip("c1")]), atrack([clip("a1", patch)])];
    const { project } = migrate(base({ tracks: N(tracks) }));
    for (const c of allClips(project)) expect(c).not.toHaveProperty("linkGroupId");
    expect(project.tracks).toStrictEqual(tracks);
  });

  it("合成した video クリップと同一レンジの音声にも linkGroupId を付けない", () => {
    const { project } = migrate(base({ tracks: [atrack([clip("a1")])] }));
    expect(allClips(project)).toHaveLength(2);
    for (const c of allClips(project)) expect(c).not.toHaveProperty("linkGroupId");
  });

  it("入力の linkGroupId は保持し、相手側へは補完しない", () => {
    const { project } = migrate(
      base({
        tracks: [
          vtrack([clip("c1", { linkGroupId: "g1" }), clip("c2")]),
          atrack([clip("a1", { linkGroupId: "g1" }), clip("a2")]),
        ],
      }),
    );
    const [c1, c2, a1, a2] = allClips(project);
    expect(c1.linkGroupId).toBe("g1");
    expect(a1.linkGroupId).toBe("g1");
    expect(c2).not.toHaveProperty("linkGroupId");
    expect(a2).not.toHaveProperty("linkGroupId");
  });
});

describe("MG-12 JSON 由来の null 数値を既定値に修復", () => {
  it("null の数値を既定値にし、repaired は昇順の完全一致", () => {
    const input = base({
      tracks: [
        vtrack([clip("c1", { speed: null, volume: null, trimStart: null, trimEnd: null, timelineOffset: null })]),
      ],
      textOverlays: [overlay({ fontSize: null, x: null, y: null, rotation: null, startTime: null })],
    });
    const { project, report } = migrate(input);

    expect(project.tracks).toStrictEqual([vtrack([clip("c1")])]);
    expect(project.textOverlays).toStrictEqual([overlay()]);
    expect(report.repaired).toStrictEqual([
      "textOverlays[0].fontSize",
      "textOverlays[0].rotation",
      "textOverlays[0].startTime",
      "textOverlays[0].x",
      "textOverlays[0].y",
      "tracks[0].clips[0].speed",
      "tracks[0].clips[0].timelineOffset",
      "tracks[0].clips[0].trimEnd",
      "tracks[0].clips[0].trimStart",
      "tracks[0].clips[0].volume",
    ]);
    expect(report.dropped).toStrictEqual([]);
  });

  it("duration: null と trimEnd: null は「長さ不明」として保持し、repaired に載せない", () => {
    const { project, report } = migrate(base({ tracks: [vtrack([clip("c2", { duration: null, trimEnd: null })])] }));
    expect(project.tracks[0].clips[0].duration).toBeNull();
    expect(project.tracks[0].clips[0].trimEnd).toBeNull();
    expect(report.repaired).toStrictEqual([]);
  });

  it("非有限の duration(NaN / Infinity)は null になり、repaired に載せない", () => {
    for (const duration of [NaN, Infinity, -Infinity]) {
      const { project, report } = migrate(base({ tracks: [vtrack([clip("c1", { duration })])] }));
      expect(project.tracks[0].clips[0].duration).toBeNull();
      expect(project.tracks[0].clips[0].trimEnd).toBe(10);
      expect(report.repaired).toStrictEqual([]);
    }
  });

  it("overlay の endTime: null は不変で、repaired に載せない", () => {
    const { project, report } = migrate(v2doc({ textOverlays: [overlay({ endTime: null })] }));
    expect(project.textOverlays).toStrictEqual([overlay({ endTime: null })]);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("キーが無いメディアトラックの項目は構造的既定値で埋め、repaired に載せない", () => {
    const { project, report } = migrate({
      schemaVersion: 2,
      id: "p1",
      tracks: [{ id: "v1", type: "video", clips: [{ id: "c1" }] }],
    });
    expect(project).toStrictEqual({
      schemaVersion: 2,
      id: "p1",
      title: "",
      createdAt: EPOCH,
      updatedAt: EPOCH,
      thumbnailUri: null,
      aspectRatio: "16:9",
      textRefWidth: 360,
      textOverlays: [],
      tracks: [
        {
          id: "v1",
          type: "video",
          label: "",
          color: "",
          isMuted: false,
          isSolo: false,
          volume: 1,
          clips: [
            {
              id: "c1",
              sourceUri: "",
              name: "",
              duration: null,
              trimStart: 0,
              trimEnd: null,
              timelineOffset: 0,
              speed: 1,
              volume: 1,
            },
          ],
        },
      ],
    });
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("trimEnd のキーが無く duration が有限なら trimEnd = duration(repaired なし)", () => {
    const c = clip("c1", { duration: 7 });
    delete c.trimEnd;
    const { project, report } = migrate(v2doc({ tracks: [vtrack([c])] }));
    expect(project.tracks[0].clips[0].trimEnd).toBe(7);
    expect(report.repaired).toStrictEqual([]);
    expect(report.migrated).toBe(true);
  });

  it("キーが無い overlay の項目は既定値で埋め、任意項目は足さない", () => {
    const required = { color: "#FFFFFF", position: "top", bold: false, italic: false };
    const { project, report } = migrate(v2doc({ textOverlays: [{ ...required }] }));
    expect(project.textOverlays).toStrictEqual([
      { ...required, id: "text-0", text: "", fontSize: 24, x: 50, y: 50, rotation: 0, startTime: 0, endTime: null },
    ]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("キーがある不正なトップレベル値は置換して repaired に載せる", () => {
    const { project, report } = migrate(
      v2doc({ title: null, createdAt: 5, updatedAt: null, thumbnailUri: 5, aspectRatio: null, textRefWidth: 0 }),
    );
    expect(project).toStrictEqual(v2doc({ title: "", createdAt: EPOCH, updatedAt: EPOCH }));
    expect(report.repaired).toStrictEqual([
      "aspectRatio",
      "createdAt",
      "textRefWidth",
      "thumbnailUri",
      "title",
      "updatedAt",
    ]);
    expect(report.dropped).toStrictEqual([]);
    expect(report.migrated).toBe(true);
  });

  it.each([
    ["負数", -1],
    ["文字列", "390"],
    ["null", null],
  ])("textRefWidth が %s なら 360", (_label, textRefWidth) => {
    const { project, report } = migrate(v2doc({ textRefWidth }));
    expect(project.textRefWidth).toBe(360);
    expect(report.repaired).toStrictEqual(["textRefWidth"]);
  });

  it("キーがある不正なトラック・クリップ・overlay の値は置換して repaired に載せる", () => {
    const { project, report } = migrate(
      v2doc({
        tracks: [
          vtrack([clip("c1", { sourceUri: null, name: 5 })], {
            isMuted: "yes",
            isSolo: null,
            volume: null,
            label: 7,
            color: null,
          }),
        ],
        textOverlays: [overlay({ text: null })],
      }),
    );
    expect(project.tracks).toStrictEqual([vtrack([clip("c1", { sourceUri: "", name: "" })], { label: "", color: "" })]);
    expect(project.textOverlays).toStrictEqual([overlay({ text: "" })]);
    expect(report.repaired).toStrictEqual([
      "textOverlays[0].text",
      "tracks[0].clips[0].name",
      "tracks[0].clips[0].sourceUri",
      "tracks[0].color",
      "tracks[0].isMuted",
      "tracks[0].isSolo",
      "tracks[0].label",
      "tracks[0].volume",
    ]);
  });

  it("adjustment はキー無しを専用の既定値で埋め、メディア用キーを足さない", () => {
    const { project, report } = migrate(v2doc({ tracks: [{ id: "adj1", type: "adjustment", clips: [{ id: "ac1" }] }] }));
    expect(project.tracks).toStrictEqual([adjTrack([adjClip([])], { label: "", color: "" })]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("adjustment の不正な値は既定値になる(endTime の非有限は報告なし)", () => {
    const { project } = migrate(
      v2doc({
        tracks: [adjTrack([adjClip([], { timelineOffset: null })], { label: 1, color: null, isHidden: "no" })],
      }),
    );
    expect(project.tracks).toStrictEqual([adjTrack([adjClip([])], { label: "", color: "" })]);

    const endTime = migrate(v2doc({ tracks: [adjTrack([adjClip([], { endTime: Infinity })])] }));
    expect(endTime.project.tracks).toStrictEqual([adjTrack([adjClip([])])]);
    expect(endTime.report.repaired).toStrictEqual([]);
  });

  it("adjustment effects の enabled と既知 type の数値を既定値にする", () => {
    const effects = [
      { id: "e1", enabled: "yes", type: "preset", presetId: "mono", intensity: null },
      { id: "e2", enabled: false, type: "vignette", amount: null },
      { id: "e3", type: "sharpen", amount: null },
      {
        id: "e4",
        enabled: true,
        type: "color",
        params: colorParams({ brightness: null, fade: null, saturation: -5 }),
      },
      { id: "e5", enabled: true, type: "fx", fx: "vhs", intensity: null },
      { id: "e6", enabled: true, type: "lut", lutUri: "luts/a.cube", intensity: null },
    ];
    const { project } = migrate(v2doc({ tracks: [adjTrack([adjClip(effects)])] }));
    expect(project.tracks[0].clips[0].effects).toStrictEqual([
      { id: "e1", enabled: true, type: "preset", presetId: "mono", intensity: 100 },
      { id: "e2", enabled: false, type: "vignette", amount: 0 },
      { id: "e3", enabled: true, type: "sharpen", amount: 0 },
      { id: "e4", enabled: true, type: "color", params: colorParams({ saturation: -5 }) },
      { id: "e5", enabled: true, type: "fx", fx: "vhs", intensity: 100 },
      { id: "e6", enabled: true, type: "lut", lutUri: "luts/a.cube", intensity: 100 },
    ]);
  });
});

describe("MG-13 冪等", () => {
  it("全 legacy 機能入りの入力: 2 回目は project 不変で report は空", () => {
    const first = migrate(everythingV1());
    expect(first.report.migrated).toBe(true);
    const second = migrate(first.project);
    expect(second.project).toStrictEqual(first.project);
    expect(second.report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("MG-05 の完全形(adjustment にメディア用キー無し)は 2 回目も同一", () => {
    const first = migrate(base({ filter: { id: "mono", name: "モノクロ", intensity: 80 }, tracks: [vtrack([clip("c1")])] }));
    const second = migrate(first.project);
    expect(second.project).toStrictEqual(first.project);
    expect(second.report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("修復と破棄が起きる入力でも 2 回目は report が空", () => {
    const first = migrate(
      base({
        videoUri: "file:///gone.mp4",
        title: null,
        effects: [null],
        bgmTrack: bgm({ uri: "" }),
        tracks: [vtrack([clip("c1", { speed: null, duration: null, trimEnd: null })]), atrack(null)],
        textOverlays: [overlay({ x: null, endTime: null })],
      }),
    );
    const second = migrate(first.project);
    expect(second.project).toStrictEqual(first.project);
    expect(second.report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });
});

describe("MG-14 決定的で純粋", () => {
  it("同じ入力 2 回で id を含めて同一の結果", () => {
    const first = migrate(everythingV1());
    const second = migrate(everythingV1());
    expect(second).toStrictEqual(first);
  });

  it("deep-freeze した入力でも例外を出さない", () => {
    expect(() => migrate(deepFreeze(everythingV1()))).not.toThrow();
    expect(() => migrate(deepFreeze(v2doc({ tracks: [adjTrack([adjClip(null)]), vtrack(null)] })))).not.toThrow();
  });

  it("入力を変更しない(undefined / NaN / -0 も元のまま)", () => {
    const make = () => ({
      ...everythingV1(),
      title: undefined,
      textOverlays: [overlay({ x: NaN, y: -0, fontSize: null, shadow: undefined })],
      tracks: [vtrack(null), atrack([clip("a1", { speed: Infinity, timelineOffset: -0 })])],
    });
    const input = make();
    const snapshot = structuredClone(input);
    migrate(input);
    expect(input).toStrictEqual(snapshot);
  });

  it.each<[string, () => Obj]>([
    ["v1", () => everythingV1()],
    [
      "v2",
      () =>
        v2doc({
          tracks: [
            vtrack([clip("c1", { keyframes: [{ id: "k", time: 0, property: "opacity", value: 1, easing: "linear" }] })]),
            adjTrack([adjClip([{ id: "e", enabled: true, type: "color", params: colorParams() }])]),
          ],
          textOverlays: [overlay({ outline: { color: "#000000", width: 1 } })],
          stickers: [{ id: "s1" }],
          unknownTop: { list: [1, 2] },
        }),
    ],
  ])("%s: 出力を深く書き換えても入力は不変(参照を共有しない)", (_label, make) => {
    const input = make();
    const snapshot = structuredClone(input);
    const { project } = migrate(input);
    scramble(project);
    expect(input).toStrictEqual(snapshot);
  });

  it("Date.now と Math.random を呼ばない", () => {
    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    try {
      migrate(everythingV1());
      migrate({ id: "p1", videoUri: "file:///a.mp4", textOverlays: [{}] });
      migrate(v2doc({ tracks: [adjTrack([adjClip(null)])] }));
      expect(now).not.toHaveBeenCalled();
      expect(random).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
      random.mockRestore();
    }
  });
});

describe("MG-15 未来版と不正入力", () => {
  it.each([3, 4, 99])("schemaVersion %i → UNSUPPORTED_VERSION", (schemaVersion) => {
    expectMigrationError(v2doc({ schemaVersion }), "UNSUPPORTED_VERSION");
  });

  it("版の判定は id より先: id が無くても UNSUPPORTED_VERSION", () => {
    expectMigrationError({ schemaVersion: 3 }, "UNSUPPORTED_VERSION");
    expectMigrationError({ schemaVersion: 3, id: "" }, "UNSUPPORTED_VERSION");
  });

  it("版の判定は入れ子の構造検査より先", () => {
    expectMigrationError(v2doc({ schemaVersion: 3, tracks: "x" }), "UNSUPPORTED_VERSION");
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["配列", []],
    ["文字列", "x"],
    ["JSON 文字列", JSON.stringify({ id: "p1" })],
    ["数値", 1],
    ["boolean", true],
    ["Date", new Date(0)],
  ])("ルートが %s → INVALID", (_label, input) => {
    expectMigrationError(input, "INVALID");
  });

  it.each([
    ["空オブジェクト", {}],
    ["id が数値", { id: 1 }],
    ["id が空文字", base({ id: "" })],
    ["id が null", base({ id: null })],
    ["v2 で id が空文字", v2doc({ id: "" })],
  ])("%s → INVALID", (_label, input) => {
    expectMigrationError(input, "INVALID");
  });

  it.each([
    ['"2"', "2"],
    ['"1"', "1"],
    ["null", null],
    ["0", 0],
    ["-1", -1],
    ["1.5", 1.5],
    ["2.5", 2.5],
    ["3.5", 3.5],
    ["NaN", NaN],
    ["Infinity", Infinity],
  ])("schemaVersion %s → INVALID", (_label, schemaVersion) => {
    expectMigrationError(base({ schemaVersion }), "INVALID");
  });

  it("JSON 正規化に失敗する入力(循環参照・BigInt)→ INVALID", () => {
    const cyclic = base();
    cyclic.self = cyclic;
    expectMigrationError(cyclic, "INVALID");
    expectMigrationError(base({ big: BigInt(1) }), "INVALID");
  });

  it("JSON 正規化は版の判定より先", () => {
    expectMigrationError({ schemaVersion: 3, big: BigInt(1) }, "INVALID");
  });

  it("正規化結果がプレーンオブジェクトでなければ INVALID", () => {
    expectMigrationError({ id: "p1", toJSON: () => "x" }, "INVALID");
    expectMigrationError({ id: "p1", toJSON: () => [] }, "INVALID");
  });

  it.each([
    ["キー無し", base()],
    ["1", base({ schemaVersion: 1 })],
    ["明示的な undefined", base({ schemaVersion: undefined })],
  ])("schemaVersion が %s は v1 として成功する", (_label, input) => {
    const { project, report } = migrate(input);
    expect(project.schemaVersion).toBe(2);
    expect(project.tracks).toStrictEqual([synthVideoTrack()]);
    expect(report.migrated).toBe(true);
  });
});

describe("MG-16 持ち越し項目は無変換", () => {
  const carried = (): Obj => ({
    stickers: [{ id: "s1", emoji: "🔥", x: 10, y: 20, scale: 1, rotation: 0, startTime: 0, endTime: 3 }],
    markers: [{ id: "m1", time: 1, color: "#FF3B30", label: "memo" }],
    beatMarkers: [{ time: 0.5 }, { time: 1 }],
    voiceOvers: [{ uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 0.8 }],
    loudnessSettings: { target: "streaming", targetLUFS: -14, truePeakLimit: -1 },
    audioMixerState: [
      { trackId: "v1", volume: 1, pan: 0, isMuted: false, isSolo: false, autoDuck: false, autoDuckAmount: 50 },
    ],
    frameLayout: "split-h",
    frameSlots: [{ id: "f1", videoUri: "file:///f.mp4", thumbnailUri: null, duration: 3 }],
  });

  const clipAttrs = (): Obj => ({
    keyframes: [{ id: "k1", time: 0, property: "opacity", value: 0, easing: "linear" }],
    speedCurve: {
      name: "custom",
      points: [
        { position: 0, speed: 1 },
        { position: 1, speed: 2 },
      ],
    },
    chromaKey: { enabled: true, color: "#00FF00", similarity: 40, smoothness: 10, spillSuppression: 5 },
    blendMode: "screen",
    masks: [{ id: "mk1", shape: "ellipse", inverted: false, feather: 5, x: 10, y: 10, width: 50, height: 50 }],
    isStabilized: true,
    transition: { type: "fade", duration: 0.5 },
    isReversed: true,
    freezeFrameAt: 1.5,
    crop: { top: 10, right: 5, bottom: 0, left: 45 },
    isFlippedH: true,
    isFlippedV: false,
  });

  const TEXT = '日本語😀" % : \\';

  it("持ち越し 8 項目・クリップ編集属性・文字列は入力と一致する", () => {
    const input = base({
      ...carried(),
      tracks: [vtrack([clip("c1", clipAttrs())])],
      textOverlays: [overlay({ text: TEXT })],
    });
    const { project, report } = migrate(input);
    for (const [key, value] of Object.entries(carried())) expect(project[key]).toStrictEqual(value);
    expect(project.tracks[0].clips[0]).toStrictEqual(clip("c1", clipAttrs()));
    expect(project.textOverlays[0].text).toBe(TEXT);
    expect(project.aspectRatio).toBe("16:9");
    expect(project.textRefWidth).toBe(360);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("入力に無い持ち越しキーは追加しない", () => {
    const input = base({ tracks: [vtrack([clip("c1")])] });
    delete input.frameLayout;
    delete input.frameSlots;
    const { project } = migrate(input);
    for (const key of Object.keys(carried())) expect(project).not.toHaveProperty(key);
    for (const key of Object.keys(clipAttrs())) expect(project.tracks[0].clips[0]).not.toHaveProperty(key);
  });

  it("media track の isHidden は無ければ足さない", () => {
    const { project } = migrate(base({ tracks: [vtrack([clip("c1")]), atrack([clip("a1")])] }));
    expect(project.tracks[1]).not.toHaveProperty("isHidden");
  });

  it("有効な aspectRatio / textRefWidth / updatedAt は書き換えない", () => {
    const updatedAt = "2020-05-05T05:05:05.000Z";
    const { project } = migrate(base({ aspectRatio: "9:16", textRefWidth: 390, updatedAt }));
    expect(project.aspectRatio).toBe("9:16");
    expect(project.textRefWidth).toBe(390);
    expect(project.updatedAt).toBe(updatedAt);
  });

  it("未知キーを project / track / clip / overlay の各層で素通しする", () => {
    const input = base({
      futureTop: { a: [1, { b: null }] },
      tracks: [vtrack([clip("c1", { futureClip: { n: 1 } })], { futureTrack: "x" })],
      textOverlays: [overlay({ futureOverlay: [true] })],
    });
    const { project, report } = migrate(input);
    expect(project.futureTop).toStrictEqual({ a: [1, { b: null }] });
    expect(project.tracks[0]).toStrictEqual(vtrack([clip("c1", { futureClip: { n: 1 } })], { futureTrack: "x" }));
    expect(project.textOverlays).toStrictEqual([overlay({ futureOverlay: [true] })]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("adjustment の track / clip / effect の未知キーと未知の effect type を保持する", () => {
    const effects = [
      { id: "e1", enabled: true, type: "preset", presetId: "mono", intensity: 50, futureEffect: 1 },
      { id: "e2", enabled: false, type: "hologram", strength: null, nested: { a: 1 } },
    ];
    const track = adjTrack([adjClip(effects, { futureClip: "c" })], { futureTrack: "t" });
    const { project, report } = migrate(v2doc({ tracks: [N(track)] }));
    expect(project.tracks).toStrictEqual([track]);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("adjustment にあるメディア用キーは拡張キーとしてそのまま保持する", () => {
    const track = adjTrack([adjClip([], { speed: null, sourceUri: 5 })], { volume: "loud", isMuted: null });
    const { project, report } = migrate(v2doc({ tracks: [N(track)] }));
    expect(project.tracks).toStrictEqual([track]);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("値域外の有限値と、編集属性内の null は解釈せず保持する", () => {
    const odd = clip("c1", {
      speed: 0,
      trimStart: -5,
      trimEnd: 999,
      timelineOffset: -2,
      volume: 7,
      crop: { top: 200, right: -1, bottom: null, left: 0 },
      freezeFrameAt: -1,
      keyframes: [{ id: "k1", time: null, property: "opacity", value: null, easing: "linear" }],
    });
    const { project, report } = migrate(v2doc({ tracks: [vtrack([N(odd)])] }));
    expect(project.tracks[0].clips[0]).toStrictEqual(odd);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("重複した既存 id は track / clip / overlay / sticker / marker とも変更しない", () => {
    const input = v2doc({
      tracks: [vtrack([clip("dup"), clip("dup")]), vtrack([clip("dup")])],
      textOverlays: [overlay(), overlay()],
      stickers: [{ id: "s" }, { id: "s" }],
      markers: [{ id: "m" }, { id: "m" }],
    });
    const { project, report } = migrate(N(input));
    expect(project).toStrictEqual(input);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });
});

describe("MG-17 JSON 往復で不変", () => {
  it("全 legacy 機能入りの出力は JSON 往復で同一", () => {
    const { project } = migrate(everythingV1());
    expect(N(project)).toStrictEqual(project);
  });

  it("-0 と undefined を含む入力でも出力は JSON 往復で同一で、-0 は 0 になる", () => {
    const { project, report } = migrate(
      base({
        unknownTop: { z: -0, gone: undefined, list: [-0, undefined] },
        tracks: [vtrack([clip("c1", { timelineOffset: -0, trimStart: -0, linkGroupId: undefined })])],
        textOverlays: [overlay({ rotation: -0, shadow: undefined })],
      }),
    );
    expect(N(project)).toStrictEqual(project);
    expect(Object.is(project.tracks[0].clips[0].timelineOffset, 0)).toBe(true);
    expect(Object.is(project.tracks[0].clips[0].trimStart, 0)).toBe(true);
    expect(Object.is(project.textOverlays[0].rotation, 0)).toBe(true);
    expect(Object.is(project.unknownTop.z, 0)).toBe(true);
    expect(project.unknownTop).toStrictEqual({ z: 0, list: [0, null] });
    expect(report.repaired).toStrictEqual([]);
  });

  it("合成クリップに写る -0 も 0 になる", () => {
    const { project } = migrate(base({ trimStart: -0 }));
    expect(Object.is(project.tracks[0].clips[0].trimStart, 0)).toBe(true);
    expect(N(project)).toStrictEqual(project);
  });
});

describe("MG-20 JSON 正規化と可換", () => {
  const dirty = (): Obj =>
    base({
      schemaVersion: undefined,
      aspectRatio: undefined,
      extra: undefined,
      tracks: [
        vtrack(
          [
            clip("c1", {
              speed: NaN,
              volume: Infinity,
              timelineOffset: -0,
              duration: NaN,
              trimEnd: Infinity,
              linkGroupId: undefined,
            }),
          ],
          { isHidden: undefined },
        ),
      ],
      textOverlays: [overlay({ x: -Infinity, endTime: Infinity, shadow: undefined })],
    });

  it("migrate(x) と migrate(N(x)) は project も report も一致する", () => {
    const direct = migrate(dirty());
    const normalized = migrate(N(dirty()));
    expect(direct).toStrictEqual(normalized);

    expect(direct.project.tracks[0].clips[0]).toStrictEqual(clip("c1", { duration: null, trimEnd: null }));
    expect(direct.project.tracks[0]).not.toHaveProperty("isHidden");
    expect(direct.project.textOverlays).toStrictEqual([overlay({ endTime: null })]);
    expect(direct.report).toStrictEqual({
      migrated: true,
      dropped: [],
      repaired: ["textOverlays[0].x", "tracks[0].clips[0].speed", "tracks[0].clips[0].volume"],
    });
  });

  it("全 legacy 機能入りでも可換", () => {
    const x = () => ({ ...everythingV1(), nothing: undefined, weird: NaN });
    expect(migrate(x())).toStrictEqual(migrate(N(x())));
  });

  it("正規化すれば正準になる v2 は migrated: false", () => {
    const { project, report } = migrate(
      v2doc({ extra: undefined, tracks: [vtrack([clip("c1", { timelineOffset: -0, linkGroupId: undefined })])] }),
    );
    expect(project).toStrictEqual(v2doc());
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });
});

describe("MG-21 合成 id は既存 id と衝突しない", () => {
  it('track id "p1:v" が使用済みなら "p1:v~2"', () => {
    const { project } = migrate(base({ tracks: [atrack([clip("a1")], { id: "p1:v" })] }));
    expect(trackIds(project)).toStrictEqual(["p1:v~2", "p1:v"]);
    expect(project.tracks[0].clips[0].id).toBe("p1:v:0");
  });

  it('"p1:v" と "p1:v~2" が使用済みなら最小未使用の "p1:v~3"', () => {
    const { project } = migrate(base({ tracks: [atrack([], { id: "p1:v" }), atrack([], { id: "p1:v~2" })] }));
    expect(trackIds(project)).toStrictEqual(["p1:v~3", "p1:v", "p1:v~2"]);
  });

  it('clip id "p1:v:0" が使用済みなら "p1:v:0~2"', () => {
    const { project } = migrate(base({ tracks: [atrack([clip("p1:v:0")])] }));
    expect(project.tracks[0].id).toBe("p1:v");
    expect(project.tracks[0].clips[0].id).toBe("p1:v:0~2");
    expect(project.tracks[1].clips[0].id).toBe("p1:v:0");
  });

  it("bgm / adjustment の track id・clip id にも適用し、effect id は確定した clip id から作る", () => {
    const existing = [
      vtrack([clip("p1:bgm:0"), clip("p1:adj:0")]),
      atrack([], { id: "p1:bgm" }),
      atrack([], { id: "p1:adj" }),
    ];
    const { project } = migrate(
      base({ tracks: N(existing), bgmTrack: bgm(), filter: { id: "mono", name: "モノクロ", intensity: 80 } }),
    );
    expect(project.tracks.slice(0, 3)).toStrictEqual(existing);
    const [bgmOut, adjOut] = project.tracks.slice(3);
    expect(bgmOut.id).toBe("p1:bgm~2");
    expect(bgmOut.clips[0].id).toBe("p1:bgm:0~2");
    expect(adjOut.id).toBe("p1:adj~2");
    expect(adjOut.clips[0].id).toBe("p1:adj:0~2");
    expect(adjOut.clips[0].effects[0].id).toBe("p1:adj:0~2:e0");
  });

  it("id の無い overlay は text-<index>", () => {
    const noId = overlay();
    delete noId.id;
    const { project } = migrate(v2doc({ textOverlays: [overlay(), noId] }));
    expect(project.textOverlays.map((o: Obj) => o.id)).toStrictEqual(["t1", "text-1"]);
  });

  it("text-<index> が使用済みなら ~2 を付ける", () => {
    const noId = overlay();
    delete noId.id;
    const { project } = migrate(v2doc({ textOverlays: [overlay({ id: "text-1" }), noId] }));
    expect(project.textOverlays.map((o: Obj) => o.id)).toStrictEqual(["text-1", "text-1~2"]);
  });
});

describe("MG-22 v2 入力: 合成 id の接頭辞が doc.id と違っても不変 / legacy キーは解釈せず除去", () => {
  it('id "p2" の文書にある "p1:v" 系の id は不変で migrated: false', () => {
    const input = v2doc({
      id: "p2",
      tracks: [
        vtrack([clip("p1:v:0")], { id: "p1:v" }),
        adjTrack([adjClip([{ id: "p1:adj:0:e0", enabled: true, type: "preset", presetId: "mono", intensity: 80 }], { id: "p1:adj:0" })], {
          id: "p1:adj",
        }),
      ],
    });
    const { project, report } = migrate(N(input));
    expect(project).toStrictEqual(input);
    expect(report).toStrictEqual({ migrated: false, dropped: [], repaired: [] });
  });

  it("v2 + filter は adjustment を作らず dropped に filter", () => {
    const { project, report } = migrate(v2doc({ filter: { id: "mono", name: "モノクロ", intensity: 80 } }));
    expect(project).toStrictEqual(v2doc());
    expect(report).toStrictEqual({ migrated: true, dropped: ["filter"], repaired: [] });
  });

  it("legacy 10 キーはすべて解釈せず除去し、キー名を dropped に載せる", () => {
    const { project, report } = migrate(
      v2doc({
        tracks: [],
        videoUri: "file:///old.mp4",
        duration: 99,
        trimStart: 3,
        trimEnd: 4,
        speed: 7,
        filter: { id: "mono", name: "モノクロ", intensity: 80 },
        textOverlay: oldText(),
        bgmTrack: bgm(),
        effects: [{ type: "vhs", intensity: 50 }],
        colorAdjustments: colorAdj({ brightness: 10 }),
      }),
    );
    expect(project).toStrictEqual(v2doc({ tracks: [] }));
    expect(report).toStrictEqual({ migrated: true, dropped: [...LEGACY_KEYS].sort(), repaired: [] });
  });

  it("v2 のルート effects が不正な形でも INVALID にせず除去する", () => {
    const { project, report } = migrate(v2doc({ effects: "x" }));
    expect(project).toStrictEqual(v2doc());
    expect(report.dropped).toStrictEqual(["effects"]);
  });
});

describe("MG-23 入れ子の構造不正は INVALID", () => {
  const noId = (o: Obj) => {
    delete o.id;
    return o;
  };
  const noType = (o: Obj) => {
    delete o.type;
    return o;
  };

  it.each<[string, Obj, string]>([
    ["tracks が文字列", { tracks: "x" }, "tracks"],
    ["tracks がオブジェクト", { tracks: {} }, "tracks"],
    ["track が null", { tracks: [null] }, "tracks[0]"],
    ["track が文字列", { tracks: [vtrack([]), "x"] }, "tracks[1]"],
    ["track id が数値", { tracks: [vtrack([], { id: 1 })] }, "tracks[0].id"],
    ["track id が無い", { tracks: [noId(vtrack([]))] }, "tracks[0].id"],
    ['track type が "overlay"', { tracks: [vtrack([], { type: "overlay" })] }, "tracks[0].type"],
    ["2 本目の track type が無い", { tracks: [vtrack([]), noType(atrack([]))] }, "tracks[1].type"],
    ["clips が文字列", { tracks: [vtrack("x")] }, "tracks[0].clips"],
    ["clips がオブジェクト", { tracks: [vtrack({})] }, "tracks[0].clips"],
    ["clip が null", { tracks: [vtrack([null])] }, "tracks[0].clips[0]"],
    ["3 番目の clip が文字列", { tracks: [vtrack([clip("c1"), clip("c2"), "x"])] }, "tracks[0].clips[2]"],
    ["clip id が数値", { tracks: [vtrack([clip("c1", { id: 1 })])] }, "tracks[0].clips[0].id"],
    ["clip id が無い", { tracks: [vtrack([noId(clip("c1"))])] }, "tracks[0].clips[0].id"],
    ["textOverlays が文字列", { textOverlays: "x" }, "textOverlays"],
    ["textOverlay 要素が null", { textOverlays: [null] }, "textOverlays[0]"],
    ["adjustment clip id が数値", { tracks: [adjTrack([adjClip([], { id: 1 })])] }, "tracks[0].clips[0].id"],
    [
      "adjustment の effects が文字列",
      { tracks: [vtrack([clip("c1")]), adjTrack([adjClip("x")])] },
      "tracks[1].clips[0].effects",
    ],
    [
      "adjustment の effects がオブジェクト",
      { tracks: [adjTrack([adjClip({})])] },
      "tracks[0].clips[0].effects",
    ],
    [
      "adjustment の effect が null",
      { tracks: [vtrack([clip("c1")]), adjTrack([adjClip([null])])] },
      "tracks[1].clips[0].effects[0]",
    ],
  ])("%s → INVALID(path 付き)", (_label, patch, path) => {
    expectMigrationError(v2doc(patch), "INVALID", path);
    expectMigrationError(base(patch), "INVALID", path);
  });

  it.each([
    ["id が無い", { enabled: true, type: "vignette", amount: 1 }],
    ["id が数値", { id: 1, enabled: true, type: "vignette", amount: 1 }],
    ["type が無い", { id: "e", enabled: true }],
    ["type が数値", { id: "e", enabled: true, type: 1 }],
  ])("adjustment の effect の %s → INVALID(path はその要素)", (_label, effect) => {
    expectMigrationError(
      v2doc({ tracks: [adjTrack([adjClip([effect])])] }),
      "INVALID",
      /^tracks\[0\]\.clips\[0\]\.effects\[0\](\.(id|type))?$/,
    );
  });

  it("media の clips: null → [] にして repaired に入力添字で載せる", () => {
    const { project, report } = migrate(base({ tracks: [vtrack(null)] }));
    // 合成 video が先頭に入っても、report の添字は入力配列の位置
    expect(project.tracks).toStrictEqual([synthVideoTrack(), vtrack([])]);
    expect(report.repaired).toStrictEqual(["tracks[0].clips"]);
  });

  it("media の clips キーが無ければ [] にして報告しない", () => {
    const track = atrack([]);
    delete track.clips;
    const { project, report } = migrate(v2doc({ tracks: [track] }));
    expect(project.tracks).toStrictEqual([atrack([])]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("adjustment の effects: null → [] にして repaired", () => {
    const { project, report } = migrate(v2doc({ tracks: [adjTrack([adjClip(null)])] }));
    expect(project.tracks).toStrictEqual([adjTrack([adjClip([])])]);
    expect(report.repaired).toStrictEqual(["tracks[0].clips[0].effects"]);
  });

  it("adjustment の effects キーが無ければ [] にして報告しない", () => {
    const c = adjClip([]);
    delete c.effects;
    const { project, report } = migrate(v2doc({ tracks: [adjTrack([c])] }));
    expect(project.tracks).toStrictEqual([adjTrack([adjClip([])])]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("tracks / textOverlays の null は [] にして報告しない", () => {
    const { project, report } = migrate(v2doc({ tracks: null, textOverlays: null }));
    expect(project).toStrictEqual(v2doc({ tracks: [] }));
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it.each<[string, unknown, string]>([
    ["文字列", "x", "effects"],
    ["オブジェクト", {}, "effects"],
    ["[null]", [null], "effects[0]"],
  ])("v1 ルートの effects が %s でも例外なしで dropped", (_label, effects, dropped) => {
    const { project, report } = migrate(base({ effects, tracks: [vtrack([clip("c1")])] }));
    expect(project.tracks).toStrictEqual([vtrack([clip("c1")])]);
    expect(report.dropped).toStrictEqual([dropped]);
  });
});

describe("MG-24 現行 autosave が書く v1 形を受理", () => {
  const NOW = 1700000000000;
  const lookup = {
    filterName: () => "モノクロ",
    bgm: (id: string) => ({ id, title: "T", category: "c", duration: 30 }),
  };

  /** tracks を持たない旧プロジェクトから、現行エディタの派生状態(createDefaultTracks 由来)を作る */
  const derive = () => {
    const spy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      return deriveEditorState({ ...base(), tracks: undefined } as unknown as VideoProject);
    } finally {
      spy.mockRestore();
    }
  };

  it("例外なく受理し、track / clip id を保持して空 uri の BGM を dropped にする", () => {
    const state = { ...derive(), selectedBgm: "bgm1" };
    const input = N({ ...base(), ...buildApplyUpdates(state, lookup) });
    expect(input.bgmTrack.uri).toBe("");

    const { project, report } = migrate(input);

    expect(trackIds(project)).toStrictEqual([`track_v1_${NOW}`, `track_a1_${NOW}`]);
    expect(allClips(project).map((c) => c.id)).toStrictEqual([`clip_v1_${NOW}`, `clip_a1_${NOW}`]);
    expect(project.tracks).toStrictEqual(input.tracks);
    for (const c of allClips(project)) expect(c).not.toHaveProperty("linkGroupId");
    for (const key of LEGACY_KEYS) expect(project).not.toHaveProperty(key);
    expect(project.loudnessSettings).toStrictEqual(input.loudnessSettings);
    expect(project.stickers).toStrictEqual([]);
    expect(project.markers).toStrictEqual([]);
    expect(project.beatMarkers).toStrictEqual([]);
    expect(project.updatedAt).toBe(T);
    expect(report).toStrictEqual({ migrated: true, dropped: ["bgmTrack"], repaired: [] });
  });

  it("filter と旧テキストを適用した保存形は adjustment と legacy-text になる", () => {
    const state = { ...derive(), selectedFilter: "mono", filterIntensity: 80, textInput: "Hi" };
    const input = N({ ...base(), ...buildApplyUpdates(state, lookup) });

    const { project, report } = migrate(input);

    expect(project.tracks).toStrictEqual([
      ...input.tracks,
      synthAdjTrack([{ id: "p1:adj:0:e0", enabled: true, type: "preset", presetId: "mono", intensity: 80 }]),
    ]);
    expect(project.textOverlays).toStrictEqual([
      {
        id: "legacy-text",
        text: "Hi",
        fontSize: 24,
        color: "#FFFFFF",
        position: "bottom",
        bold: false,
        italic: false,
        x: 10,
        y: 80,
        rotation: 0,
        startTime: 0,
        endTime: null,
        alignment: "center",
      },
    ]);
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });
});

describe("MG-25 report は一意・昇順", () => {
  it("複数の修復と破棄: 両配列はコード単位の昇順で重複なし", () => {
    const clips = Array.from({ length: 11 }, (_, i) => clip(`c${i}`, i === 2 || i === 10 ? { speed: null } : {}));
    const { report } = migrate(
      base({
        title: 5,
        videoUri: "file:///gone.mp4",
        textOverlay: oldText(),
        textOverlays: [overlay({ x: null, fontSize: null })],
        bgmTrack: bgm({ uri: "" }),
        effects: [null, { type: "vhs", intensity: 1 }, 3],
        tracks: [vtrack(clips)],
      }),
    );
    expect(report.dropped).toStrictEqual(["bgmTrack", "effects[0]", "effects[2]", "textOverlay", "videoUri"]);
    expect(report.repaired).toStrictEqual([
      "textOverlays[0].fontSize",
      "textOverlays[0].x",
      "title",
      "tracks[0].clips[10].speed",
      "tracks[0].clips[2].speed",
    ]);
    expect(new Set(report.dropped).size).toBe(report.dropped.length);
    expect(new Set(report.repaired).size).toBe(report.repaired.length);
  });

  it("合成トラックが前に入っても添字は入力配列の位置", () => {
    const { project, report } = migrate(base({ tracks: [atrack([clip("a1"), clip("a2", { speed: null })])] }));
    expect(project.tracks[0].id).toBe("p1:v");
    expect(report.repaired).toStrictEqual(["tracks[0].clips[1].speed"]);
  });
});

describe("MG-26 videoUri の参照が消える時だけ dropped に載る", () => {
  it("どの clip の sourceUri とも一致しなければ載る", () => {
    const { report } = migrate(base({ tracks: [vtrack([clip("c1", { sourceUri: "file:///other.mp4" })])] }));
    expect(report.dropped).toStrictEqual(["videoUri"]);
  });

  it("video clip の sourceUri と一致すれば載らない", () => {
    const { report } = migrate(base({ tracks: [vtrack([clip("c1")])] }));
    expect(report.dropped).toStrictEqual([]);
  });

  it("video 以外の clip の sourceUri と一致しても載らない", () => {
    const { report } = migrate(
      base({ tracks: [vtrack([clip("c1", { sourceUri: "file:///other.mp4" })]), atrack([clip("a1")])] }),
    );
    expect(report.dropped).toStrictEqual([]);
  });

  it("合成に使われた場合は載らない", () => {
    const { report } = migrate(base({ tracks: [] }));
    expect(report.dropped).toStrictEqual([]);
  });

  it("videoUri が空文字なら載らない", () => {
    const { report } = migrate(base({ videoUri: "", tracks: [vtrack([clip("c1")])] }));
    expect(report.dropped).toStrictEqual([]);
  });
});
