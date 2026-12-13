/// <reference types="vite/client" />
/**
 * R3 受け入れテスト(凍結対象): `ProjectDocV2` → 現行 RenderPlan の縮退した基準投影 `compileBaselinePlan`。
 * 正本は Fable preflight 契約(§1〜§7)と付録 A。食い違う箇所は付録 A を優先する。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 各テストは、現行 builder / migrator に対する前提を先に確認し、その後で本番モジュールを要求する。
 * 前提の失敗は仕様かフィクスチャの誤り、公開 API の失敗は実装の不足を意味する。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { evaluateFrame } from "../lib/engine/evaluate";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// 契約 §2 の公開型(型の witness。本番モジュールが無くても型検査できるようにする)
// ---------------------------------------------------------------------------

type Geometry = "omit" | "include";

interface BaselinePlanOptions {
  settings: ExportSettings;
  geometry: Geometry;
  textRefWidthOverride?: number;
}

interface BaselinePlanModule {
  compileBaselinePlan: (doc: ProjectDocV2, options: BaselinePlanOptions) => RenderPlan;
  BaselinePlanError: new (...args: never[]) => Error & { code: "UNSUPPORTED_DOC" | "UNSUPPORTED_OPTION" };
}

// 静的 import だと未実装の間はスイート収集ごと失敗するため、glob(未存在なら {})で読む
const MODULE_PATH = "../lib/engine/baseline-plan.ts";
const compilerModules = import.meta.glob<Partial<BaselinePlanModule>>("../lib/engine/baseline-plan.ts", {
  eager: true,
});

/** 本番モジュールと公開 API の存在を確認して返す。例外を捕捉する処理の外で呼ぶこと */
function loadCompiler(): BaselinePlanModule {
  const mod = compilerModules[MODULE_PATH];
  expect(mod, "本番モジュール lib/engine/baseline-plan.ts がありません").toBeDefined();
  expect(
    typeof mod?.compileBaselinePlan,
    "lib/engine/baseline-plan.ts は関数 compileBaselinePlan を export すること",
  ).toBe("function");
  expect(
    typeof mod?.BaselinePlanError,
    "lib/engine/baseline-plan.ts はクラス BaselinePlanError を export すること",
  ).toBe("function");
  return mod as BaselinePlanModule;
}

// ---------------------------------------------------------------------------
// 共通フィクスチャ(base / clip / vtrack は project-migrate.test.ts の §8 定義と同じ)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T = "2026-01-01T00:00:00.000Z";

const A = "file:///a.mp4";
const B_URI = "file:///b.mp4";
const C = "file:///c.mp4";
const H = "file:///h.mp4";
const I = "file:///i.mp3";
const M = "file:///m.mp3";
const O = "file:///o.mp3";
const X = "file:///x.mp3";
const Y = "file:///y.mp3";
const TONE = "file:///tone.m4a";
const VO_URI = "file:///vo.m4a";

const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: A,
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
  sourceUri: A,
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const vtrack = (clips: Obj[], o: Obj = {}): Obj => ({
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

const atrack = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id,
  type: "audio",
  label: id,
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#111",
  ...o,
});

const btrack = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  ...atrack(id, clips),
  type: "bgm",
  ...o,
});

const seg = (
  uri: string,
  start: number,
  end: number,
  sourceIn: number,
  sourceOut: number,
  speed: number,
  gain: number,
) => ({ uri, start, end, sourceIn, sourceOut, speed, gain, preservePitch: true as const });

const vseg = (
  clipId: string,
  uri: string,
  start: number,
  end: number,
  sourceIn: number,
  sourceOut: number,
  speed: number,
) => ({ clipId, uri, start, end, sourceIn, sourceOut, speed, fit: "contain" as const });

const SONG = { id: "song", title: "Music", category: "Test", uri: TONE, duration: 15, volume: 0.4 };
const VOICE = { uri: VO_URI, startTime: 1, duration: 2, volume: 0.8 };

const modernOverlay = (o: Obj = {}): Obj => ({
  id: "t1",
  text: "A",
  fontSize: 24,
  color: "#fff",
  position: "center",
  bold: false,
  italic: false,
  x: 25,
  y: 50,
  rotation: 0,
  startTime: 5,
  endTime: 7,
  ...o,
});

const DECORATION = {
  outline: { color: "#000", width: 2 },
  shadow: { color: "#000", offsetX: -2, offsetY: 3, blur: 4 },
  background: { color: "#000", opacity: 1, paddingH: 5, paddingV: 6, borderRadius: 7 },
};

const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;

/** §3 の O。付録 A4 により定数で固定する */
const omitFor = (geometry: Geometry): "v2" | string[] => (geometry === "omit" ? "v2" : ["layer.multi", "look.lut33"]);

/** 現行 builder を生の値に適用する(前提の確認用) */
const B = (raw: unknown, omit: "v2" | string[] = "v2", settings: ExportSettings = S): RenderPlan =>
  buildRenderPlan(raw as RawProject, settings, { omit });

const P = (doc: ProjectDocV2, geometry: Geometry = "omit", extra: Partial<BaselinePlanOptions> = {}): RenderPlan =>
  loadCompiler().compileBaselinePlan(doc, { settings: S, geometry, ...extra });

/** 不正値を渡すための境界。型の外の入力はここだけを通す */
const compileUnknown = (mod: BaselinePlanModule, doc: unknown, options: unknown): RenderPlan =>
  mod.compileBaselinePlan(doc as ProjectDocV2, options as BaselinePlanOptions);

/** §3 のビュー V(doc)。前提の確認にだけ使う */
function viewOf(doc: unknown): RawProject {
  const d = doc as Obj;
  return {
    id: d.id,
    videoUri: "",
    duration: 0,
    trimStart: 0,
    trimEnd: 0,
    speed: 1,
    filter: null,
    textOverlay: null,
    bgmTrack: null,
    aspectRatio: d.aspectRatio,
    tracks: (d.tracks as Obj[]).filter((t) => t.type !== "adjustment"),
    textOverlays: d.textOverlays,
    voiceOvers: d.voiceOvers,
  } as unknown as RawProject;
}

const viaView = (doc: unknown, geometry: Geometry = "omit"): RenderPlan =>
  buildRenderPlan(viewOf(doc), { ...S, previewWidth: (doc as ProjectDocV2).textRefWidth }, { omit: omitFor(geometry) });

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectBaselineError(
  mod: BaselinePlanModule,
  run: () => unknown,
  code: "UNSUPPORTED_DOC" | "UNSUPPORTED_OPTION",
  label: string,
): void {
  const error = thrown(run);
  expect(error, label).toBeInstanceOf(mod.BaselinePlanError);
  expect(error, label).not.toBeInstanceOf(PlanError);
  const { name, code: actual } = error as { name?: unknown; code?: unknown };
  expect({ name, code: actual }, label).toStrictEqual({ name: "BaselinePlanError", code });
}

function expectEmptyTimeline(run: () => unknown, label: string): void {
  const error = thrown(run);
  expect(error, label).toBeInstanceOf(PlanError);
  expect((error as { code?: unknown }).code, label).toBe("EMPTY_TIMELINE");
}

const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const videoSegments = (plan: RenderPlan) => plan.videoLayers.flatMap((layer) => layer.segments);
const bgmLayers = (plan: RenderPlan) => plan.audioLayers.filter((layer) => layer.kind === "bgm");
const layerIds = (plan: RenderPlan) => plan.audioLayers.map((layer) => layer.id);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

function objectsIn(value: unknown, found = new Set<object>()): Set<object> {
  if (value && typeof value === "object") {
    found.add(value);
    for (const child of Object.values(value)) objectsIn(child, found);
  }
  return found;
}

function nullPaths(value: unknown, path: string[] = []): string[] {
  if (value === null) return [path.join(".")];
  if (typeof value !== "object") return [];
  return Object.entries(value as object).flatMap(([key, child]) => nullPaths(child, [...path, key]));
}

// 付録 A1: 位置ごとの own キー
const ROOT_KEYS = ["version", "output", "videoLayers", "audioLayers", "texts"];
const OUTPUT_KEYS = [
  "width",
  "height",
  "videoBitrate",
  "audioBitrate",
  "fps",
  "videoCodec",
  "audioSampleRate",
  "audioChannels",
  "durationSec",
  "background",
];
const VIDEO_LAYER_KEYS = ["id", "segments"];
const VIDEO_SEGMENT_KEYS = ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit"];
const AUDIO_LAYER_KEYS = ["id", "kind", "segments"];
const AUDIO_SEGMENT_KEYS = ["uri", "start", "end", "sourceIn", "sourceOut", "speed", "gain", "preservePitch"];
const TEXT_KEYS = [
  "id",
  "text",
  "start",
  "end",
  "x",
  "y",
  "rotationDeg",
  "fontSizePx",
  "fontFamily",
  "bold",
  "italic",
  "align",
  "letterSpacingPx",
  "lineHeight",
  "color",
];

/** include の wire で許すのは基本 8 キー + geom(中は crop / flipH / flipV)だけ。look と luts は出ない */
function expectGeometryOnlyWire(plan: RenderPlan, label: string): void {
  expect(hasKey(plan, "luts"), `${label}: ルートに luts が無い`).toBe(false);
  for (const segment of videoSegments(plan)) {
    expect(Object.keys(segment).filter((key) => key !== "geom"), label).toStrictEqual(VIDEO_SEGMENT_KEYS);
    for (const key of Object.keys(segment.geom ?? {})) expect(["crop", "flipH", "flipV"], label).toContain(key);
  }
}

/** omit の wire は geom も requires も持たない */
function expectV1Wire(plan: RenderPlan, label: string): void {
  expect(plan.version, label).toBe(1);
  expect(Object.keys(plan), label).toStrictEqual(ROOT_KEYS);
  for (const segment of videoSegments(plan)) expect(Object.keys(segment), label).toStrictEqual(VIDEO_SEGMENT_KEYS);
}

/** video トラックだけを持つ 1 クリップの v2 doc */
const oneClipRaw = (o: Obj = {}): Obj => base({ tracks: [vtrack([clip("c1", o)])] });

// ---------------------------------------------------------------------------
// 公開面とガード
// ---------------------------------------------------------------------------

describe("compileBaselinePlan 公開面とガード", () => {
  it("BP-API-01 公開面は compileBaselinePlan と BaselinePlanError だけ", () => {
    const engineModules = import.meta.glob<Obj>("../lib/engine/*.ts", { eager: true });
    expect(Object.keys(engineModules).length, "lib/engine の走査対象").toBeGreaterThanOrEqual(3);
    for (const [path, mod] of [...Object.entries(engineModules), ["lib/render-plan/index.ts", renderPlanIndex] as const]) {
      expect(Object.keys(mod), path).not.toContain("compilePlan");
      expect(Object.keys(mod), path).not.toContain("evaluate");
    }
    // 型だけの export は実行時に現れないので、ソースも確認する
    const forbidden =
      /export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|type|interface)\s+(?:compilePlan|evaluate)\b|export\s+(?:type\s+)?\{[^}]*\b(?:compilePlan|evaluate)\b[^}]*\}/;
    const engineDir = join(__dirname, "..", "lib", "engine");
    const sources = [
      ...readdirSync(engineDir)
        .filter((name) => name.endsWith(".ts"))
        .map((name) => join(engineDir, name)),
      join(__dirname, "..", "lib", "render-plan", "index.ts"),
    ];
    for (const file of sources) expect(readFileSync(file, "utf8"), file).not.toMatch(forbidden);

    const mod = loadCompiler();
    expect(Object.keys(mod).sort()).toStrictEqual(["BaselinePlanError", "compileBaselinePlan"]);
  });

  it("BP-API-02 geometry は必須", () => {
    const valid = mig(oneClipRaw());
    expect(valid.schemaVersion, "前提").toBe(2);
    expect(viaView(valid).videoLayers[0].id, "前提: 正常な doc は投影できる").toBe("v1");

    const badOptions: [string, unknown][] = [
      ["geometry 欠落", { settings: S }],
      ['geometry "v2"', { settings: S, geometry: "v2" }],
      ["geometry true", { settings: S, geometry: true }],
      ["options null", null],
      ["options undefined", undefined],
      ["options 数値", 5],
      ["options 文字列", "omit"],
      ["options 配列", Object.assign([], { settings: S, geometry: "omit" })],
      ["settings null", { settings: null, geometry: "omit" }],
      ["settings 欠落", { geometry: "omit" }],
      ["settings 文字列", { settings: "x", geometry: "omit" }],
      ["settings 配列", { settings: [], geometry: "omit" }],
      ["settings 数値", { settings: 5, geometry: "omit" }],
    ];
    // doc も不正な場合、option の検査が先
    const docs: [string, unknown][] = [
      ["正常な doc", valid],
      ["doc null", null],
      ["生 v1", base()],
      ["tracks 欠落", { schemaVersion: 2, id: "p1", textOverlays: [] }],
      ["builder が落ちる doc", { ...valid, tracks: [null] }],
    ];

    const mod = loadCompiler();
    for (const [optionName, options] of badOptions) {
      for (const [docName, doc] of docs) {
        expectBaselineError(
          mod,
          () => compileUnknown(mod, doc, options),
          "UNSUPPORTED_OPTION",
          `${optionName} / ${docName}`,
        );
      }
    }
  });

  it("BP-GD-01 schemaVersion 2 以外は UNSUPPORTED_DOC", () => {
    const d0 = mig(base());
    expect(d0.schemaVersion, "前提").toBe(2);
    const emptyDoc = mig(base({ videoUri: "" }));
    expect(() => viaView(emptyDoc), "前提: この doc は映像が空").toThrow(PlanError);
    expect(B(base({ bgmTrack: SONG })).audioLayers.map((l) => l.kind), "前提: 生 v1 は旧 BGM を持つ").toStrictEqual([
      "clip",
      "bgm",
    ]);

    const invalid: [string, unknown][] = [
      ["生 v1", base()],
      ["生 v1 + 旧 BGM", base({ bgmTrack: SONG })],
      ["schemaVersion 1", { ...d0, schemaVersion: 1 }],
      ["schemaVersion 3", { ...d0, schemaVersion: 3 }],
      ['schemaVersion "2"', { ...d0, schemaVersion: "2" }],
      ["schemaVersion null", { ...d0, schemaVersion: null }],
      ["doc 3", 3],
      ['doc "2"', "2"],
      ["doc null", null],
      ["doc undefined", undefined],
      ["doc []", []],
      ['doc "x"', "x"],
      ["v2 の項目を持つ配列", Object.assign([], { schemaVersion: 2, id: "p1", tracks: [], textOverlays: [] })],
      ["schemaVersion 1 の空 doc", { schemaVersion: 1, id: "p1", tracks: [], textOverlays: [] }],
      ["tracks 欠落", { schemaVersion: 2, id: "p1", textOverlays: [] }],
      ["textOverlays 欠落", { schemaVersion: 2, id: "p1", tracks: [] }],
      ["tracks null", { ...d0, tracks: null }],
      ["tracks がオブジェクト", { ...d0, tracks: {} }],
      ["textOverlays null", { ...d0, textOverlays: null }],
      ["textOverlays がオブジェクト", { ...d0, textOverlays: {} }],
      // 版と配列の検査は builder より先(EMPTY_TIMELINE にしない)
      ["映像が空 + schemaVersion 1", { ...emptyDoc, schemaVersion: 1 }],
      ["映像が空 + textOverlays null", { ...emptyDoc, textOverlays: null }],
    ];

    const mod = loadCompiler();
    for (const [name, doc] of invalid) {
      for (const geometry of ["omit", "include"] as const) {
        expectBaselineError(
          mod,
          () => compileUnknown(mod, doc, { settings: S, geometry }),
          "UNSUPPORTED_DOC",
          `${name} / ${geometry}`,
        );
      }
    }
  });

  it("BP-GD-02 v2 に残った旧ルートキーを読まない", () => {
    const d0 = mig(oneClipRaw());
    const d1 = {
      ...d0,
      videoUri: "file:///x.mp4",
      duration: 5,
      trimStart: 1,
      trimEnd: 3,
      speed: 2,
      bgmTrack: { id: "b", uri: M, duration: 30, volume: 0.5 },
      textOverlay: { text: "Hi", fontSize: 32 },
      filter: { id: "mono", intensity: 80 },
      colorAdjustments: { brightness: 10 },
      effects: [{ type: "vhs", intensity: 50 }],
      stickers: [{ id: "s" }],
      x_future: 1,
    } as unknown as ProjectDocV2;
    const leaked = B(d1);
    expect(bgmLayers(leaked), "前提: builder に直接渡すと旧キーが漏れる").toHaveLength(1);
    expect(leaked.texts, "前提: 旧テキストも漏れる").toHaveLength(1);
    expect(viaView(d1), "前提: V 経由では漏れない").toStrictEqual(viaView(d0));

    const noVideo = mig(base({ videoUri: "" }));
    expect(noVideo.tracks, "前提: video トラックが無い").toStrictEqual([]);
    const withLegacyUri = { ...noVideo, videoUri: "file:///x.mp4" } as unknown as ProjectDocV2;
    expect(B(base({ videoUri: "file:///x.mp4" })).videoLayers, "前提: 生 v1 なら videoUri から作れる").toHaveLength(1);

    const mod = loadCompiler();
    for (const geometry of ["omit", "include"] as const) {
      expect(JSON.stringify(P(d1, geometry)), geometry).toBe(JSON.stringify(P(d0, geometry)));
      expectEmptyTimeline(
        () => mod.compileBaselinePlan(withLegacyUri, { settings: S, geometry }),
        `videoUri だけ / ${geometry}`,
      );
    }
  });

  it("BP-GD-03 EMPTY_TIMELINE", () => {
    const rawA = base({ videoUri: "" });
    const rawB = base({ tracks: [vtrack([clip("h")], { isHidden: true })] });
    expect(() => B(rawA), "前提 (a)").toThrow(PlanError);
    expect(() => B(rawB), "前提 (b)").toThrow(PlanError);
    const docA = mig(rawA);
    const docB = mig(rawB);
    expect(docB.tracks, "前提 (b): 合成トラックは増えない").toHaveLength(1);
    const docC = { ...docB, tracks: [...docB.tracks, vtrack([], { id: "v2" })] } as unknown as ProjectDocV2;
    const cases = [
      ["(a) 映像なし", docA],
      ["(b) 非表示のみ", docB],
      ["(c) 非表示 + 空の video トラック", docC],
    ] as const;
    for (const [name, doc] of cases) expect(() => viaView(doc), `前提 ${name}`).toThrow(PlanError);

    const mod = loadCompiler();
    for (const [name, doc] of cases) {
      for (const geometry of ["omit", "include"] as const) {
        expectEmptyTimeline(() => mod.compileBaselinePlan(doc, { settings: S, geometry }), `${name} / ${geometry}`);
      }
    }
  });

  it("BP-GD-04 builder が落ちる不透明値は UNSUPPORTED_DOC", () => {
    const d0 = mig(oneClipRaw());
    expect(hasKey(d0, "voiceOvers"), "前提: d0 に voiceOvers は無い").toBe(false);
    const broken: [string, unknown][] = [
      ["voiceOvers がオブジェクト", { ...d0, voiceOvers: { a: 1 } }],
      ["voiceOvers の要素が null", { ...d0, voiceOvers: [null] }],
      ["voiceOvers の uri が数値", { ...d0, voiceOvers: [{ uri: 5, duration: 1 }] }],
      [
        "テキストの color が数値",
        {
          ...d0,
          textOverlays: [
            { id: "t", text: "A", fontSize: 24, x: 50, y: 50, rotation: 0, startTime: 0, endTime: null, color: 5 },
          ],
        },
      ],
      ["tracks の要素が null", { ...d0, tracks: [null] }],
    ];
    for (const [name, doc] of broken) expect(() => viaView(doc), `前提 ${name}`).toThrow(TypeError);
    const nullVoice = { ...d0, voiceOvers: null } as unknown as ProjectDocV2;
    expect(viaView(nullVoice), "前提: null は無し").toStrictEqual(viaView(d0));

    const mod = loadCompiler();
    for (const [name, doc] of broken) {
      for (const geometry of ["omit", "include"] as const) {
        expectBaselineError(
          mod,
          () => compileUnknown(mod, doc, { settings: S, geometry }),
          "UNSUPPORTED_DOC",
          `${name} / ${geometry}`,
        );
      }
    }
    expect(P(d0), "voiceOvers 欠落").toStrictEqual(viaView(d0));
    expect(P(nullVoice), "voiceOvers null").toStrictEqual(viaView(d0));
  });
});

// ---------------------------------------------------------------------------
// 映像・音声・BGM
// ---------------------------------------------------------------------------

describe("compileBaselinePlan 映像と音声", () => {
  it("BP-VID-01 映像クリップが無い時だけ合成トラックから 1 区間", () => {
    const timing = { trimStart: 2, trimEnd: 8, speed: 2 };
    const variants = [
      ["tracks 空", base(timing)],
      ["空の video トラック", base({ ...timing, tracks: [vtrack([])] })],
      ["audio トラックのみ", base({ ...timing, tracks: [atrack("a1", [clip("x", { sourceUri: X })])] })],
    ] as const;
    const independent = { id: "a1", kind: "audio", segments: [seg(X, 0, 3, 0, 3, 1, 1)] };

    for (const [index, [name, raw]] of variants.entries()) {
      const old = B(raw);
      expect(old.videoLayers, `前提 ${name}`).toStrictEqual([
        { id: "p1", segments: [vseg("p1", A, 0, 3, 2, 8, 2)] },
      ]);
      expect(old.audioLayers, `前提 ${name}`).toStrictEqual([
        { id: "p1", kind: "clip", segments: [seg(A, 0, 3, 2, 8, 2, 1)] },
        ...(index === 2 ? [independent] : []),
      ]);
      expect(old.output.durationSec, `前提 ${name}`).toBe(3);
    }

    for (const [index, [name, raw]] of variants.entries()) {
      const plan = P(mig(raw));
      expect(plan.videoLayers, name).toStrictEqual([
        { id: "p1:v", segments: [vseg("p1:v:0", A, 0, 3, 2, 8, 2)] },
      ]);
      expect(plan.audioLayers, name).toStrictEqual([
        { id: "p1:v", kind: "clip", segments: [seg(A, 0, 3, 2, 8, 2, 1)] },
        ...(index === 2 ? [independent] : []),
      ]);
      expect(plan.output.durationSec, name).toBe(3);
    }
  });

  const splitTracks = (audio: Obj = {}, video: Obj = {}) => [
    vtrack([clip("A", { trimEnd: 4 }), clip("B", { trimStart: 4, timelineOffset: 6 })], video),
    atrack("a1", [clip("L", { trimEnd: 9, volume: 0.5 })], { volume: 0.6, ...audio }),
  ];
  const linkedLayer = {
    id: "v1",
    kind: "clip",
    segments: [seg(A, 0, 4, 0, 4, 1, 0.3), seg(A, 6, 12, 4, 10, 1, 0.3)],
  };

  it("BP-AUD-01 同一 URI の分割映像に、レンジの違う制御行を 1 回ずつ適用", () => {
    const raw = base({ tracks: splitTracks() });
    const old = B(raw);
    expect(old.audioLayers, "前提").toStrictEqual([linkedLayer]);
    expect(old.output.durationSec, "前提").toBe(12);

    const plan = P(mig(raw));
    expect(plan.audioLayers).toStrictEqual([linkedLayer]);
    expect(plan.output.durationSec).toBe(12);
  });

  it("BP-AUD-02 制御トラックのミュート・非表示はリンク音声を消し、他トラックは独立", () => {
    const other = atrack("a2", [clip("Y")]);
    const otherLayer = { id: "a2", kind: "audio", segments: [seg(A, 0, 10, 0, 10, 1, 1)] };
    const cases = [
      ["(a) a1 がミュート", base({ tracks: [...splitTracks({ isMuted: true }), other] }), [otherLayer]],
      ["(b) a1 が非表示", base({ tracks: [...splitTracks({ isHidden: true }), other] }), [otherLayer]],
      [
        "(c) v1 がミュート",
        base({ tracks: [...splitTracks({}, { isMuted: true }), other] }),
        [linkedLayer, otherLayer],
      ],
    ] as const;
    for (const [name, raw, expected] of cases) expect(B(raw).audioLayers, `前提 ${name}`).toStrictEqual(expected);

    for (const [name, raw, expected] of cases) expect(P(mig(raw)).audioLayers, name).toStrictEqual(expected);
  });

  it("BP-AUD-03 覆われたクリップと非表示トラックの URI も制御行を予約", () => {
    const raw = base({
      tracks: [
        vtrack([clip("H", { sourceUri: H })], { id: "vh", isHidden: true }),
        vtrack([clip("cover", { sourceUri: C }), clip("buried", { sourceUri: B_URI, timelineOffset: 1, trimEnd: 5 })]),
        atrack("a1", [
          clip("rh", { sourceUri: H }),
          clip("rb", { sourceUri: B_URI }),
          clip("ind", { sourceUri: I }),
        ]),
      ],
    });
    const video = [{ id: "v1", segments: [vseg("cover", C, 0, 10, 0, 10, 1)] }];
    const audio = [
      { id: "v1", kind: "clip", segments: [seg(C, 0, 10, 0, 10, 1, 1)] },
      { id: "a1", kind: "audio", segments: [seg(I, 0, 10, 0, 10, 1, 1)] },
    ];
    const old = B(raw);
    expect(old.videoLayers, "前提").toStrictEqual(video);
    expect(old.audioLayers, "前提").toStrictEqual(audio);

    const plan = P(mig(raw));
    expect(plan.videoLayers).toStrictEqual(video);
    expect(plan.audioLayers).toStrictEqual(audio);
  });

  it("BP-AUD-04 linkGroupId は解釈しない", () => {
    const make = (link: Obj) =>
      base({
        tracks: [
          vtrack([clip("c1", link)]),
          atrack("a1", [clip("far", { sourceUri: O, volume: 0.5, ...link })]),
        ],
      });
    const linked = make({ linkGroupId: "g1" });
    const audio = [
      { id: "v1", kind: "clip", segments: [seg(A, 0, 10, 0, 10, 1, 1)] },
      { id: "a1", kind: "audio", segments: [seg(O, 0, 10, 0, 10, 1, 0.5)] },
    ];
    expect(B(linked).audioLayers, "前提").toStrictEqual(audio);
    expect(JSON.stringify(B(linked)), "前提: builder は linkGroupId を読まない").toBe(JSON.stringify(B(make({}))));

    const plan = P(mig(linked));
    expect(plan.audioLayers).toStrictEqual(audio);
    expect(JSON.stringify(plan)).toBe(JSON.stringify(P(mig(make({})))));
  });

  it("BP-BGM-01 旧 BGM は合成 bgm トラックとして末尾の層に", () => {
    const raw = base({ bgmTrack: SONG });
    expect(B(raw).audioLayers, "前提").toStrictEqual([
      { id: "p1", kind: "clip", segments: [seg(A, 0, 10, 0, 10, 1, 1)] },
      { id: "song", kind: "bgm", segments: [seg(TONE, 0, 10, 0, 10, 1, 0.4)] },
    ]);

    expect(P(mig(raw)).audioLayers).toStrictEqual([
      { id: "p1:v", kind: "clip", segments: [seg(A, 0, 10, 0, 10, 1, 1)] },
      { id: "p1:bgm", kind: "bgm", segments: [seg(TONE, 0, 10, 0, 10, 1, 0.4)] },
    ]);
  });

  it("BP-BGM-02 bgmTrack.id は復元不能(証人)", () => {
    const rawA = base({ bgmTrack: { ...SONG, id: "A" } });
    const rawB = base({ bgmTrack: { ...SONG, id: "B" } });
    expect(mig(rawA), "前提: 移行結果は同一").toStrictEqual(mig(rawB));
    const oldA = B(rawA);
    const oldB = B(rawB);
    expect(layerIds(oldA), "前提").toStrictEqual(["p1", "A"]);
    expect(layerIds(oldB), "前提").toStrictEqual(["p1", "B"]);
    expect(
      { ...oldB, audioLayers: oldB.audioLayers.map((l) => (l.kind === "bgm" ? { ...l, id: "A" } : l)) },
      "前提: 違いは bgm 層の id だけ",
    ).toStrictEqual(oldA);

    expect(JSON.stringify(P(mig(rawA)))).toBe(JSON.stringify(P(mig(rawB))));
  });

  it("BP-BGM-03 URI が空の BGM は無音", () => {
    const raws = ["", "  "].map((uri) => base({ bgmTrack: { ...SONG, uri } }));
    for (const raw of raws) {
      expect(bgmLayers(B(raw)), "前提").toStrictEqual([]);
      expect(mig(raw), "前提: BGM なしと同じ doc").toStrictEqual(mig(base()));
    }

    const silent = JSON.stringify(P(mig(base())));
    for (const raw of raws) {
      const plan = P(mig(raw));
      expect(bgmLayers(plan)).toStrictEqual([]);
      expect(JSON.stringify(plan)).toBe(silent);
    }
  });

  it("BP-BGM-04 空の bgm トラックは補完、クリップ持ちがあれば補完しない", () => {
    const bgmTrack = { id: "legacy-bgm", uri: M, title: "BGM", category: "music", duration: 12, volume: 0.5 };
    const raw = base({ bgmTrack, tracks: [vtrack([clip("c1")]), btrack("b1", [])] });
    const occupied = base({
      bgmTrack,
      tracks: [vtrack([clip("c1")]), btrack("b1", []), btrack("b2", [clip("x")], { isMuted: true })],
    });
    const filled = seg(M, 0, 10, 0, 10, 1, 0.5);
    expect(bgmLayers(B(raw)), "前提").toStrictEqual([{ id: "legacy-bgm", kind: "bgm", segments: [filled] }]);
    expect(bgmLayers(B(occupied)), "前提").toStrictEqual([]);

    expect(bgmLayers(P(mig(raw)))).toStrictEqual([{ id: "p1:bgm", kind: "bgm", segments: [filled] }]);
    expect(bgmLayers(P(mig(occupied)))).toStrictEqual([]);
  });

  it("BP-BGM-05 ソロがあれば合成 BGM とボイスオーバーを除く", () => {
    const raw = base({ tracks: [vtrack([clip("c1")], { isSolo: true })], bgmTrack: SONG, voiceOvers: [VOICE] });
    expect(layerIds(B(raw)), "前提").toStrictEqual(["v1"]);
    const unsolo = base({ tracks: [vtrack([clip("c1")])], bgmTrack: SONG, voiceOvers: [VOICE] });
    expect(layerIds(B(unsolo)), "前提: ソロが無ければ両方出る").toStrictEqual(["v1", "song", "voice-over-0"]);
    const doc = mig(raw);
    expect(
      doc.tracks.map((t) => t.id),
      "前提: 合成 BGM トラックは doc にある",
    ).toStrictEqual(["v1", "p1:bgm"]);

    expect(layerIds(P(doc))).toStrictEqual(["v1"]);
  });
});

// ---------------------------------------------------------------------------
// テキスト
// ---------------------------------------------------------------------------

describe("compileBaselinePlan テキスト", () => {
  it("BP-TXT-01 旧テキスト: 位置・全尺・center", () => {
    const cases = [
      ["top", 108],
      ["center", 486],
      ["bottom", 864],
    ] as const;
    const rawFor = (position: string) =>
      base({
        textOverlay: { text: "Hi", fontSize: 32, color: "#FF0000", position, bold: false, italic: false },
      });
    const expected = (y: number) => [
      {
        id: "legacy-text",
        text: "Hi",
        start: 0,
        end: 10,
        x: 192,
        y,
        rotationDeg: 0,
        fontSizePx: 171,
        fontFamily: null,
        bold: false,
        italic: false,
        align: "center",
        letterSpacingPx: 0,
        lineHeight: 1,
        color: [1, 0, 0, 1],
      },
    ];
    for (const [position, y] of cases) expect(B(rawFor(position)).texts, `前提 ${position}`).toStrictEqual(expected(y));

    for (const [position, y] of cases) {
      const { texts } = P(mig(rawFor(position)));
      expect(texts, position).toStrictEqual(expected(y));
      expect(Object.keys(texts[0]), position).toStrictEqual(TEXT_KEYS);
    }
  });

  const textRaw = (o: Obj = {}) => base({ tracks: [vtrack([clip("c1")])], textOverlays: [modernOverlay(o)] });

  it("BP-TXT-02 modern: 既定揃え left、窓は [0, 尺) に収める", () => {
    const main = {
      id: "t1",
      start: 5,
      end: 7,
      x: 480,
      y: 540,
      fontSizePx: 128,
      fontFamily: null,
      align: "left",
      color: [1, 1, 1, 1],
    };
    expect(B(textRaw()).texts, "前提").toMatchObject([main]);
    // 付録 A7: 変種は移行後の doc を複製して textOverlays[0] を書き換える
    const variants: [string, Obj, [number, number] | null][] = [
      ["endTime null", { endTime: null }, [5, 10]],
      ["尺の外へはみ出す", { startTime: -1, endTime: 12 }, [0, 10]],
      ["長さ 0", { startTime: 5, endTime: 5 }, null],
      ["空白テキスト", { text: "  " }, null],
      ["空テキスト", { text: "" }, null],
    ];
    const windows = (plan: RenderPlan) => plan.texts.map((t) => [t.start, t.end]);
    for (const [name, patch, window] of variants) {
      expect(windows(B(textRaw(patch))), `前提 ${name}`).toStrictEqual(window ? [window] : []);
    }

    const doc = mig(textRaw());
    const plan = P(doc);
    expect(plan.texts).toHaveLength(1);
    expect(plan.texts).toMatchObject([main]);
    for (const [name, patch, window] of variants) {
      const edited = structuredClone(doc);
      Object.assign(edited.textOverlays[0], patch);
      expect(windows(P(edited)), name).toStrictEqual(window ? [window] : []);
    }
  });

  it("BP-TXT-03 文字スケール: doc.textRefWidth 基準、有効な override が優先", () => {
    const raw = textRaw();
    const size = (plan: RenderPlan) => plan.texts[0].fontSizePx;
    expect(size(B(raw)), "前提 360").toBe(128);
    expect(size(B(raw, "v2", { ...S, previewWidth: 390 })), "前提 390").toBe(118);
    expect(size(B(raw, "v2", { ...S, previewWidth: 420 })), "前提 420").toBe(110);

    const doc = mig(raw);
    expect(doc.textRefWidth, "前提").toBe(360);
    const wide = { ...doc, textRefWidth: 420 } as ProjectDocV2;
    const mod = loadCompiler();
    const compiled = (target: ProjectDocV2, textRefWidthOverride: unknown) =>
      size(compileUnknown(mod, target, { settings: S, geometry: "omit", textRefWidthOverride }));

    expect(size(P(doc))).toBe(128);
    expect(size(P(doc, "omit", { textRefWidthOverride: 390 }))).toBe(118);
    expect(size(P(wide))).toBe(110);
    expect(size(P(wide, "omit", { textRefWidthOverride: 390 }))).toBe(118);
    for (const invalid of [NaN, Infinity, -Infinity, 0, -1, "390", null, undefined]) {
      expect(compiled(doc, invalid), `override ${String(invalid)} / 360`).toBe(128);
      expect(compiled(wide, invalid), `override ${String(invalid)} / 420`).toBe(110);
    }
    // settings.previewWidth は読まない
    expect(size(P(doc, "omit", { settings: { ...S, previewWidth: 390 } }))).toBe(128);
    expect(size(P(wide, "omit", { settings: { ...S, previewWidth: 390 } }))).toBe(110);
  });

  it("BP-TXT-04 装飾の px 換算", () => {
    const raw = base({
      aspectRatio: "9:16",
      textOverlays: [
        modernOverlay({
          id: "scaled",
          text: "scaled",
          fontSize: 19,
          rotation: -35,
          fontFamily: "Example",
          bold: true,
          italic: true,
          alignment: "right",
          letterSpacing: 2,
          lineHeight: 1.5,
          startTime: 0,
          endTime: 10,
          ...DECORATION,
        }),
      ],
    });
    const expected = {
      x: 270,
      y: 960,
      fontSizePx: 53,
      rotationDeg: -35,
      fontFamily: "Example",
      bold: true,
      italic: true,
      align: "right",
      letterSpacingPx: 6,
      lineHeight: 1.5,
      outline: { widthPx: 6 },
      shadow: { dx: -6, dy: 8, blurPx: 11 },
      background: { padH: 14, padV: 17, radiusPx: 19 },
    };
    const old = B(raw, "v2", { ...S, previewWidth: 390 });
    expect(old.texts, "前提").toMatchObject([expected]);

    const plan = P(mig(raw), "omit", { textRefWidthOverride: 390 });
    expect(plan.texts).toMatchObject([expected]);
    expect(plan.texts).toStrictEqual(old.texts);
  });
});

// ---------------------------------------------------------------------------
// 幾何と調整トラック
// ---------------------------------------------------------------------------

describe("compileBaselinePlan 幾何と調整トラック", () => {
  const geomClip = { crop: { top: 10, right: 20, bottom: 30, left: 35 }, isFlippedH: true };
  const geom = { crop: { t: 0.1, r: 0.2, b: 0.3, l: 0.35 }, flipH: true };

  it("BP-GEO-01 include は crop と flip を現行 wire で出し、omit は v1", () => {
    const raw = oneClipRaw(geomClip);
    const oldInclude = B(raw, ["look.lut33"]);
    const oldOmit = B(raw, "v2");
    expect(oldInclude, "前提").toMatchObject({ version: 2, requires: ["geom.crop", "geom.flip"] });
    expect(oldInclude.videoLayers[0].segments[0].geom, "前提").toStrictEqual(geom);
    expectV1Wire(oldOmit, "前提 omit");

    const doc = mig(raw);
    const include = P(doc, "include");
    expect(include.version).toBe(2);
    expect(include.requires).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(include.videoLayers[0].segments[0].geom).toStrictEqual(geom);
    expectGeometryOnlyWire(include, "include");
    expect(JSON.stringify(include)).toBe(JSON.stringify(oldInclude));

    const omit = P(doc, "omit");
    expectV1Wire(omit, "omit");
    expect(JSON.stringify(omit)).toBe(JSON.stringify(oldOmit));
  });

  it("BP-GEO-02 look は両モードで出さない", () => {
    const raw = base({
      tracks: [vtrack([clip("c1", geomClip)])],
      filter: { id: "mono", name: "モノクロ", intensity: 80 },
      colorAdjustments: { brightness: 10, saturation: -20 },
    });
    const full = buildRenderPlan(raw as unknown as RawProject, S);
    expect(full.requires, "前提: omit しなければ look が出るフィクスチャ").toContain("look.lut33");
    const doc = mig(raw);
    expect(doc.tracks[doc.tracks.length - 1].id, "前提: 末尾は合成の adjustment").toBe("p1:adj");
    const oldInclude = B(raw, ["look.lut33"]);
    const oldOmit = B(raw, "v2");
    expectGeometryOnlyWire(oldInclude, "前提 include");

    const include = P(doc, "include");
    expectGeometryOnlyWire(include, "include");
    for (const feature of include.requires ?? []) expect(["geom.crop", "geom.flip"]).toContain(feature);
    const outputKeys = Object.keys(include.output);
    expect(outputKeys.indexOf("videoBitrate")).toBeLessThan(outputKeys.indexOf("fps"));
    expect(JSON.stringify(include)).toBe(JSON.stringify(oldInclude));

    const omit = P(doc, "omit");
    expectV1Wire(omit, "omit");
    expect(JSON.stringify(omit)).toBe(JSON.stringify(oldOmit));
  });

  it("BP-GEO-03 幾何の無い doc は include でも v1 のまま", () => {
    const raw = oneClipRaw();
    expect(JSON.stringify(B(raw, ["look.lut33"])), "前提").toBe(JSON.stringify(B(raw, "v2")));

    const doc = mig(raw);
    const include = P(doc, "include");
    expectV1Wire(include, "include");
    expect(JSON.stringify(include)).toBe(JSON.stringify(P(doc, "omit")));
  });

  it("BP-GEO-04 include は幾何以外の編集属性を wire に出さない", () => {
    const raw = oneClipRaw({
      isFlippedV: true,
      freezeFrameAt: 1.5,
      isReversed: true,
      transition: { type: "fade", duration: 0.5 },
      keyframes: [{ time: 0, property: "opacity", value: 0, easing: "linear" }],
      effects: [{ id: "e", type: "vignette", enabled: true, amount: 40 }],
      blendMode: "multiply",
    });
    const check = (plan: RenderPlan, label: string) => {
      expect(plan.requires, label).toStrictEqual(["geom.flip"]);
      expect(Object.keys(plan.videoLayers[0].segments[0]).sort(), label).toStrictEqual(
        [...VIDEO_SEGMENT_KEYS, "geom"].sort(),
      );
      expect(plan.videoLayers[0].segments[0].geom, label).toStrictEqual({ flipV: true });
      expectGeometryOnlyWire(plan, label);
    };
    check(B(raw, ["key.opacity", "look.lut33", "time.freeze", "trans.fade", "time.reverse"]), "前提");

    check(P(mig(raw), "include"), "include");
  });

  it("BP-ADJ-01 adjustment トラックは位置・内容に関係なく無視", () => {
    const d0 = mig(oneClipRaw());
    const adj = {
      id: "adjX",
      type: "adjustment",
      label: "",
      color: "",
      isHidden: false,
      isSolo: true,
      isMuted: true,
      clips: [
        {
          id: "ac",
          timelineOffset: 1,
          endTime: 3,
          effects: [
            { id: "e1", type: "color", enabled: true, params: { saturation: -100 } },
            { id: "e2", type: "zzz", enabled: false },
          ],
        },
      ],
    };
    const wrap = (track: Obj) => ({ ...d0, tracks: [track, ...d0.tracks, track] }) as unknown as ProjectDocV2;
    const variants: [string, ProjectDocV2][] = [
      ["契約どおり", wrap(adj)],
      // ミュートしていないソロ。除外しなければクリップ音声が消える
      ["ミュートなしのソロ", wrap({ ...adj, isMuted: false })],
      ["非表示", wrap({ ...adj, isHidden: true })],
      ["中身なし", wrap({ id: "adjY", type: "adjustment" })],
    ];
    const unfiltered = B({ ...viewOf(d0), tracks: [{ ...adj, isMuted: false }, ...d0.tracks] });
    expect(unfiltered.audioLayers, "前提: 除外しないと結果が変わる").toStrictEqual([]);
    expect(layerIds(viaView(d0)), "前提").toStrictEqual(["v1"]);

    for (const geometry of ["omit", "include"] as const) {
      const expected = JSON.stringify(P(d0, geometry));
      for (const [name, doc] of variants) expect(JSON.stringify(P(doc, geometry)), `${name} / ${geometry}`).toBe(expected);
    }
  });
});

// ---------------------------------------------------------------------------
// wire の形・純粋性・評価
// ---------------------------------------------------------------------------

describe("compileBaselinePlan wire・純粋性・評価", () => {
  const richRaw = (): Obj =>
    base({
      filter: { id: "mono", name: "モノクロ", intensity: 80 },
      tracks: [
        vtrack([clip("c1", { crop: { top: 10, right: 20, bottom: 30, left: 35 }, isFlippedH: true })]),
        atrack("a1", [clip("L", { volume: 0.5 }), clip("x", { sourceUri: X })]),
        btrack("b1", [clip("m", { sourceUri: M })]),
      ],
      voiceOvers: [{ ...VOICE }],
      textOverlays: [modernOverlay(structuredClone(DECORATION))],
    });

  it("BP-JSON-01 v1 の完全なキー集合と順序", () => {
    const raw = richRaw();
    const check = (plan: RenderPlan, label: string) => {
      expect(Object.keys(plan), label).toStrictEqual(ROOT_KEYS);
      expect(Object.keys(plan.output), label).toStrictEqual(OUTPUT_KEYS);
      expect(plan.videoLayers, label).toHaveLength(1);
      for (const layer of plan.videoLayers) expect(Object.keys(layer), label).toStrictEqual(VIDEO_LAYER_KEYS);
      expect(videoSegments(plan), label).toHaveLength(1);
      for (const segment of videoSegments(plan)) expect(Object.keys(segment), label).toStrictEqual(VIDEO_SEGMENT_KEYS);
      expect(
        plan.audioLayers.map((l) => l.kind),
        label,
      ).toStrictEqual(["clip", "audio", "bgm", "voiceOver"]);
      for (const layer of plan.audioLayers) {
        expect(Object.keys(layer), label).toStrictEqual(AUDIO_LAYER_KEYS);
        for (const segment of layer.segments) expect(Object.keys(segment), label).toStrictEqual(AUDIO_SEGMENT_KEYS);
      }
      expect(plan.texts, label).toHaveLength(1);
      expect(Object.keys(plan.texts[0]), label).toStrictEqual([...TEXT_KEYS, "outline", "shadow", "background"]);
      expect(nullPaths(plan), label).toStrictEqual(["texts.0.fontFamily"]);
      expect(JSON.parse(JSON.stringify(plan)), label).toStrictEqual(plan);
    };
    const full = buildRenderPlan(raw as unknown as RawProject, S);
    expect(full.requires, "前提: omit が落とすものがある").toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    check(B(raw), "前提");

    check(P(mig(raw), "omit"), "omit");
  });

  it("BP-JSON-02 音声層の順序は安定", () => {
    const raw = base({
      tracks: [
        vtrack([clip("c1")]),
        atrack("a1", [clip("x", { sourceUri: X })]),
        btrack("b1", [clip("m", { sourceUri: M })]),
        atrack("a2", [clip("y", { sourceUri: Y })]),
      ],
      voiceOvers: [VOICE],
    });
    const check = (plan: RenderPlan, label: string) => {
      expect(layerIds(plan), label).toStrictEqual(["v1", "a1", "b1", "a2", "voice-over-0"]);
      expect(
        plan.audioLayers.map((l) => l.kind),
        label,
      ).toStrictEqual(["clip", "audio", "bgm", "audio", "voiceOver"]);
      expect(plan.audioLayers[4].segments, label).toStrictEqual([seg(VO_URI, 1, 3, 0, 2, 1, 0.8)]);
    };
    check(B(raw), "前提");

    check(P(mig(raw)), "投影");
  });

  it("BP-PURE-01 純粋・決定的・入力不変", () => {
    const doc = deepFreeze(mig(richRaw()));
    const before = JSON.stringify(doc);
    expect(
      doc.tracks.map((t) => t.type),
      "前提: adjustment を含む doc",
    ).toStrictEqual(["video", "audio", "bgm", "adjustment"]);
    expect(viaView(doc, "include").requires, "前提: 凍結した doc を builder が読める").toStrictEqual([
      "geom.crop",
      "geom.flip",
    ]);
    const mod = loadCompiler();

    const now = vi.spyOn(Date, "now");
    const random = vi.spyOn(Math, "random");
    const results: [RenderPlan, RenderPlan][] = [];
    let calls: number[];
    try {
      for (const geometry of ["omit", "include"] as const) {
        const options: BaselinePlanOptions = deepFreeze({ settings: { ...S }, geometry });
        results.push([mod.compileBaselinePlan(doc, options), mod.compileBaselinePlan(doc, options)]);
      }
      calls = [now.mock.calls.length, random.mock.calls.length];
    } finally {
      now.mockRestore();
      random.mockRestore();
    }

    expect(calls, "[Date.now, Math.random] の呼び出し回数").toStrictEqual([0, 0]);
    expect(JSON.stringify(doc)).toBe(before);
    const inDoc = objectsIn(doc);
    for (const [first, second] of results) {
      expect(first).toStrictEqual(second);
      expect(first).not.toBe(second);
      const inFirst = objectsIn(first);
      expect([...inFirst].filter((o) => inDoc.has(o)), "プランと doc の共有参照").toStrictEqual([]);
      expect([...objectsIn(second)].filter((o) => inFirst.has(o)), "2 回の結果の共有参照").toStrictEqual([]);
    }
  });

  it("BP-PURE-02 未知キーは結果に影響せず変更もされない", () => {
    const plain = mig(richRaw());
    const future = structuredClone(plain) as unknown as Obj & {
      tracks: (Obj & { clips: Obj[] })[];
      textOverlays: Obj[];
    };
    const mark = (target: Obj) => {
      target.x_future = { a: [1] };
    };
    mark(future);
    for (const track of future.tracks) {
      mark(track);
      track.clips.forEach(mark);
    }
    future.textOverlays.forEach(mark);
    const doc = future as unknown as ProjectDocV2;
    const before = JSON.stringify(doc);
    expect(before, "前提: 未知キーが入っている").toContain("x_future");
    for (const geometry of ["omit", "include"] as const) {
      expect(viaView(doc, geometry), `前提 ${geometry}`).toStrictEqual(viaView(plain, geometry));
    }

    for (const geometry of ["omit", "include"] as const) {
      expect(JSON.stringify(P(doc, geometry)), geometry).toBe(JSON.stringify(P(plain, geometry)));
    }
    expect(JSON.stringify(doc)).toBe(before);
  });

  it("BP-EVC-01 evaluateFrame の結果が生 v1 経路と一致(開始・隙間・終端)", () => {
    const E = base({
      tracks: [
        vtrack([
          clip("A", { sourceUri: A, trimStart: 2, trimEnd: 6, speed: 2 }),
          clip("B", {
            sourceUri: B_URI,
            duration: 8,
            trimStart: 0,
            trimEnd: 4,
            timelineOffset: 3,
            isFlippedH: true,
            crop: { top: 10, right: 0, bottom: 10, left: 0 },
          }),
        ]),
      ],
    });
    const audioLayers = [{ id: "v1", kind: "clip", segments: [seg(A, 0, 2, 2, 6, 2, 1), seg(B_URI, 3, 7, 0, 4, 1, 1)] }];
    const times = [-0.001, 0, 0.5, 1.999, 2, 2.5, 3, 4, 6.999, 7];
    const zero = { t: 0, r: 0, b: 0, l: 0 };
    const heard = (uri: string, sourceTime: number) => [{ layerId: "v1", uri, sourceTime, gain: 1 }];

    const check = (plan: RenderPlan, geometry: Geometry, label: string) => {
      expect(plan.audioLayers, label).toStrictEqual(audioLayers);
      expect(evaluateFrame(plan, 0.5).video, label).toStrictEqual([
        {
          layerId: "v1",
          clipId: "A",
          uri: A,
          sourceTime: 3,
          crop: zero,
          flipH: false,
          flipV: false,
          look: null,
        },
      ]);
      expect(evaluateFrame(plan, 0.5).audio, label).toStrictEqual(heard(A, 3));
      for (const t of [2, 7]) {
        expect(evaluateFrame(plan, t), `${label} t=${t}`).toStrictEqual({ t, video: [], texts: [], audio: [] });
      }
      expect(evaluateFrame(plan, 3).audio, label).toStrictEqual(heard(B_URI, 0));
      expect(evaluateFrame(plan, 4).audio, label).toStrictEqual(heard(B_URI, 1));
      const [atFour] = evaluateFrame(plan, 4).video;
      expect(atFour.sourceTime, label).toBe(1);
      expect(atFour.crop, label).toStrictEqual(geometry === "include" ? { t: 0.1, r: 0, b: 0.1, l: 0 } : zero);
      expect(atFour.flipH, label).toBe(geometry === "include");
    };
    for (const geometry of ["omit", "include"] as const) check(B(E, omitFor(geometry)), geometry, `前提 ${geometry}`);

    const doc = mig(E);
    for (const geometry of ["omit", "include"] as const) {
      const plan = P(doc, geometry);
      const old = B(E, omitFor(geometry));
      check(plan, geometry, geometry);
      for (const t of times) {
        expect(evaluateFrame(plan, t), `${geometry} t=${t}`).toStrictEqual(evaluateFrame(old, t));
      }
    }
  });

  it("BP-EVC-02 合成 ID は評価結果にもそのまま出る", () => {
    const old = evaluateFrame(B(base()), 0);
    expect([old.video[0].layerId, old.video[0].clipId, old.audio[0].layerId], "前提").toStrictEqual(["p1", "p1", "p1"]);

    const state = evaluateFrame(P(mig(base())), 0);
    expect(state.video[0].layerId).toBe("p1:v");
    expect(state.video[0].clipId).toBe("p1:v:0");
    expect(state.audio[0].layerId).toBe("p1:v");
  });
});
