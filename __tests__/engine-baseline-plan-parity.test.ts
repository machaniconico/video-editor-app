/// <reference types="vite/client" />
/**
 * R3 受け入れテスト(凍結対象): `compileBaselinePlan` と現行 builder の差分オラクル。
 * 正本は Fable preflight 契約 §3〜§6.2 と付録 A(A2〜A4, A6, A7 が優先)。
 * 実装より先に作成した。M を緩めず、食い違いは仕様修正として差し戻すこと。
 *
 * 各テストはオラクル側(現行 builder / migrator / フィクスチャの分布)を先に確認し、
 * その後で本番モジュールを要求する。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateFrame } from "../lib/engine/evaluate";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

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

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

/** §3 の O。付録 A4 により定数で固定する */
const omitFor = (geometry: Geometry): "v2" | string[] => (geometry === "omit" ? "v2" : ["layer.multi", "look.lut33"]);
const GEOMETRIES = ["omit", "include"] as const;

type Outcome = { kind: "plan"; plan: RenderPlan } | { kind: "empty" };

/** PlanError(EMPTY_TIMELINE) 以外の例外はそのまま投げる */
function outcomeOf(run: () => RenderPlan): Outcome {
  try {
    return { kind: "plan", plan: run() };
  } catch (error) {
    if (error instanceof PlanError && error.code === "EMPTY_TIMELINE") return { kind: "empty" };
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 写像 M(付録 A3。テスト側だけ。期待値である生プランに適用する)
// ---------------------------------------------------------------------------

const rawTracksOf = (raw: Obj) => (raw.tracks ?? []) as { type: string; clips: Obj[] }[];
const rawHasClips = (raw: Obj, type: string) => rawTracksOf(raw).some((t) => t.type === type && t.clips.length > 0);

function applyM(rawPlan: RenderPlan, raw: Obj, doc: ProjectDocV2): RenderPlan {
  const plan = structuredClone(rawPlan);
  if (!rawHasClips(raw, "video")) {
    const videoTrack = doc.tracks[0];
    // M1
    expect(plan.videoLayers[0].id, "M1 の置換前").toBe(raw.id);
    plan.videoLayers[0].id = videoTrack.id;
    // M2
    for (const segment of plan.videoLayers[0].segments) {
      expect(segment.clipId, "M2 の置換前").toBe(raw.id);
      segment.clipId = videoTrack.clips[0].id;
    }
    // M3
    for (const layer of plan.audioLayers) {
      if (layer.kind !== "clip") continue;
      expect(layer.id, "M3 の置換前").toBe(raw.id);
      layer.id = videoTrack.id;
    }
  }
  // M4
  const bgm = plan.audioLayers.filter((layer) => layer.kind === "bgm");
  if (bgm.length > 0 && !rawHasClips(raw, "bgm")) {
    expect(bgm, "M4: 旧 BGM の層は 1 本").toHaveLength(1);
    expect(bgm[0].id, "M4 の置換前").toBe((raw.bgmTrack as Obj).id);
    const media = doc.tracks.filter((t) => t.type !== "adjustment");
    bgm[0].id = media[media.length - 1].id;
  }
  return plan;
}

// ---------------------------------------------------------------------------
// BP-PAR-02 の生成器(パリティ域 D を構成的に満たす。棄却サンプリングはしない)
// ---------------------------------------------------------------------------

type Rng = () => number;

function mulberry32(seed: number): Rng {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: Rng, values: readonly T[]): T => values[Math.floor(r() * values.length)];
const chance = (r: Rng, p: number) => r() < p;
const many = <T>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));

const SEED = 0x5eed2026;
const CASES = 400;
const STRATA = 8;
const A = "file:///a.mp4";
const URIS = [A, A, A, "file:///b.mp4", "file:///c.mp4"];
const MUSIC = "file:///m.mp3";
const SENTINELS = [NaN, Infinity, -Infinity, -0];

const genCrop = (r: Rng): unknown =>
  pick<unknown>(r, [
    undefined,
    undefined,
    null,
    5,
    "x",
    {},
    { top: 10, right: 20, bottom: 30, left: 35 },
    { top: 80, right: -5, bottom: 0, left: null },
    { top: 0, right: 0, bottom: 0, left: 0 },
    { top: "10", left: 12 },
  ]);

const genFlag = (r: Rng): unknown => pick<unknown>(r, [undefined, undefined, true, false, 1, "yes"]);

function genClip(r: Rng, id: string): Obj {
  return {
    id,
    name: id,
    sourceUri: chance(r, 0.9) ? pick(r, URIS) : pick(r, ["", "  ", null, undefined]),
    duration: pick(r, [10, 10, 10, 8, 4, null, undefined]),
    trimStart: pick(r, [0, 0, 1, 2, 5, null, undefined]),
    trimEnd: pick(r, [10, 8, 6, 4, 3, null, undefined]),
    timelineOffset: pick(r, [0, 0, 2, 4, 7, 12, -3, null, undefined]),
    speed: pick(r, [1, 1, 2, 0.5, 0, -1, null, undefined]),
    volume: pick(r, [1, 1, 0.5, 0, 3, -1, null, undefined]),
    crop: genCrop(r),
    isFlippedH: genFlag(r),
    isFlippedV: genFlag(r),
  };
}

function genTrack(r: Rng, id: string): Obj {
  const type = pick(r, ["video", "video", "audio", "audio", "bgm"]);
  const clips = many(pick(r, [0, 1, 1, 2, 3]), (i) => genClip(r, `${id}-c${i}`));
  // 同一 URI の分割(後半を後ろへ移動)
  if (clips.length > 0 && chance(r, 0.25)) {
    clips[0] = { ...clips[0], sourceUri: A, trimStart: 0, trimEnd: 4, timelineOffset: 0 };
    clips.push({ ...clips[0], id: `${id}-split`, trimStart: 4, trimEnd: 9, timelineOffset: 6 });
  }
  return {
    id,
    type,
    label: id,
    color: "#fff",
    clips,
    isMuted: pick(r, [false, false, false, false, true, null, undefined]),
    isSolo: pick(r, [false, false, false, false, false, true, null, undefined]),
    volume: pick(r, [1, 1, 0.6, 0, null, undefined]),
    // isHidden は任意の値(番兵の数値は数値セルに限るので入れない)
    isHidden: pick<unknown>(r, [undefined, false, false, false, true, "yes", 0, 1, null]),
  };
}

function genDecoration(r: Rng): Obj {
  return {
    letterSpacing: pick(r, [undefined, null, 0, 2]),
    lineHeight: pick(r, [undefined, null, 1.5, 0]),
    outline: pick(r, [undefined, { color: "#000", width: 2 }, { color: "#000", width: 0 }]),
    shadow: pick(r, [undefined, { color: "#000", offsetX: -2, offsetY: 3, blur: 4 }]),
    background: pick(r, [undefined, { color: "#0008", opacity: 0.5, paddingH: 5, paddingV: 6, borderRadius: 7 }]),
  };
}

function genModernOverlay(r: Rng, id: string, index: number): Obj {
  return {
    // 欠落・null の id は移行で text-<index> になる。他の id は <prefix>-x<index> なので衝突しない
    id: pick(r, [`${id}-x${index}`, `${id}-x${index}`, "", null, undefined]),
    text: pick(r, ["A", "B", "日本語 👩‍💻", "  ", ""]),
    fontSize: pick(r, [24, 10, 0, null, undefined]),
    x: pick(r, [25, 50, 0, 110, null, undefined]),
    y: pick(r, [50, 10, 90, null, undefined]),
    rotation: pick(r, [0, -35, null, undefined]),
    startTime: pick(r, [0, 1, 5, -1, null, undefined]),
    endTime: pick(r, [7, 10, 12, 5, null, undefined]),
    color: pick(r, ["#fff", "#ff0000", "invalid", null, undefined]),
    alignment: pick(r, ["left", "center", "right", null, undefined]),
    fontFamily: pick(r, ["Example", null, undefined]),
    bold: pick(r, [true, false, null, undefined]),
    italic: pick(r, [true, false, null, undefined]),
    ...genDecoration(r),
  };
}

function genLegacyOverlay(r: Rng): Obj {
  return {
    id: pick(r, ["legacy-id", "", null, undefined]),
    text: pick(r, ["旧テキスト", "Hi", "Hi", "  "]),
    position: pick(r, ["top", "center", "bottom", null, undefined]),
    fontSize: pick(r, [24, 32, null, undefined]),
    color: pick(r, ["#FF0000", "white", null, undefined]),
    alignment: pick(r, ["left", "right", null, undefined]),
    rotation: pick(r, [0, 15, null, undefined]),
    bold: pick(r, [true, false, null, undefined]),
    italic: pick(r, [true, false, null, undefined]),
    ...genDecoration(r),
  };
}

function genBgm(r: Rng, pid: string): Obj {
  return {
    id: `${pid}-song`,
    title: "T",
    category: "c",
    uri: pick(r, [MUSIC, MUSIC, MUSIC, "", "  ", null, undefined]),
    duration: pick(r, [30, 5, 0, null, undefined]),
    volume: pick(r, [0.5, 1, 3, 0, null, undefined]),
  };
}

const genVoice = (r: Rng): Obj => ({
  uri: pick(r, ["file:///vo.m4a", "file:///vo.m4a", "", null, undefined]),
  startTime: pick(r, [0, 1, 20, -2, null, undefined]),
  duration: pick(r, [2, 30, 0, null, undefined]),
  volume: pick(r, [0.8, 1.5, null, undefined]),
});

function genProject(r: Rng, pid: string): Obj {
  const overlayMode = pick(r, ["none", "modern", "modern", "legacy", "both"]);
  return {
    schemaVersion: pick(r, [1, undefined]),
    id: pid,
    title: "generated",
    thumbnailUri: null,
    createdAt: "",
    updatedAt: "",
    videoUri: pick(r, [A, A, A, "", "  ", null, undefined]),
    duration: pick(r, [10, 10, 6, null, undefined]),
    trimStart: pick(r, [0, 0, 2, null, undefined]),
    trimEnd: pick(r, [10, 8, null, undefined]),
    speed: pick(r, [1, 2, 0.5, null, undefined]),
    aspectRatio: pick(r, ["16:9", "9:16", "1:1", "4:5", "4:3", "21:9", null, undefined]),
    filter: pick<unknown>(r, [null, undefined, { id: "mono", intensity: 80 }, { id: "original" }]),
    colorAdjustments: pick<unknown>(r, [undefined, null, { brightness: 10, saturation: -20, vignetteAmount: 5 }]),
    effects: pick<unknown>(r, [undefined, undefined, [{ type: "vhs", intensity: 50 }]]),
    tracks: chance(r, 0.1)
      ? pick(r, [null, undefined])
      : many(pick(r, [0, 1, 2, 3, 4]), (i) => genTrack(r, `${pid}-t${i}`)),
    textOverlays:
      overlayMode === "modern" || overlayMode === "both"
        ? many(pick(r, [1, 2, 3]), (i) => genModernOverlay(r, pid, i))
        : pick(r, [[], null, undefined]),
    textOverlay: overlayMode === "legacy" || overlayMode === "both" ? genLegacyOverlay(r) : pick(r, [null, undefined]),
    bgmTrack: chance(r, 0.4) ? genBgm(r, pid) : pick(r, [null, undefined]),
    voiceOvers: chance(r, 0.3) ? many(pick(r, [1, 2]), () => genVoice(r)) : pick(r, [[], null, undefined]),
  };
}

const solidClip = (id: string, o: Obj = {}): Obj => ({
  id,
  name: id,
  sourceUri: A,
  duration: 10,
  trimStart: 0,
  trimEnd: 8,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const solidTrack = (id: string, type: string, clips: Obj[], o: Obj = {}): Obj => ({
  id,
  type,
  label: id,
  color: "#fff",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  ...o,
});

const solidBgm = (pid: string): Obj => ({
  id: `${pid}-song`,
  title: "T",
  category: "c",
  uri: MUSIC,
  duration: 30,
  volume: 0.5,
});

const tracksOf = (project: Obj) => (project.tracks ?? []) as Obj[];
const clipCount = (track: Obj) => (track.clips as unknown[]).length;
const withoutClipTracks = (project: Obj, type: string) =>
  tracksOf(project).filter((t) => !(t.type === type && clipCount(t) > 0));
const unsolo = (tracks: Obj[]): Obj[] => tracks.map((t) => ({ ...t, isSolo: false }));
const solidRootTiming = { videoUri: A, duration: 10, trimStart: 1, trimEnd: 9, speed: 2 };

/** 数値セルにだけ番兵を入れる */
function sprinkle(r: Rng, target: Obj, keys: string[]): void {
  for (const key of keys) if (chance(r, 0.25)) target[key] = pick(r, SENTINELS);
}

function sentinelProject(r: Rng, pid: string, round: number): Obj {
  const project = genProject(r, pid);
  const first = solidClip(`${pid}-s0`, { crop: { top: 10, right: 20, bottom: 30, left: 35 } });
  const second = solidClip(`${pid}-s1`, { timelineOffset: 9 });
  const video = solidTrack(`${pid}-sv`, "video", [first, second]);
  const music = solidClip(`${pid}-s2`, { sourceUri: MUSIC });
  const audio = solidTrack(`${pid}-sa`, "audio", [music]);
  const overlay = genModernOverlay(r, pid, 0);
  Object.assign(overlay, {
    text: "N",
    outline: { color: "#000", width: 2 },
    shadow: { color: "#000", offsetX: -2, offsetY: 3, blur: 4 },
    background: { color: "#000", opacity: 0.5, paddingH: 5, paddingV: 6, borderRadius: 7 },
  });
  const bgm = solidBgm(pid);
  const voice: Obj = { uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 0.8 };

  sprinkle(r, project, ["duration", "trimStart", "trimEnd", "speed"]);
  for (const clip of [second, music]) {
    sprinkle(r, clip, ["duration", "trimStart", "trimEnd", "speed", "timelineOffset", "volume"]);
  }
  sprinkle(r, video, ["volume"]);
  sprinkle(r, audio, ["volume"]);
  sprinkle(r, first.crop as Obj, ["top", "right", "bottom", "left"]);
  sprinkle(r, overlay, ["fontSize", "x", "y", "rotation", "startTime", "endTime", "letterSpacing", "lineHeight"]);
  sprinkle(r, overlay.outline as Obj, ["width"]);
  sprinkle(r, overlay.shadow as Obj, ["offsetX", "offsetY", "blur"]);
  sprinkle(r, overlay.background as Obj, ["opacity", "paddingH", "paddingV", "borderRadius"]);
  sprinkle(r, bgm, ["duration", "volume"]);
  sprinkle(r, voice, ["startTime", "duration", "volume"]);
  // 乱数に依存せず、各ケースに最低 1 つ番兵が入る(旧単一クリップ経路は music 側が残る)
  first.volume = SENTINELS[round % SENTINELS.length];
  music.volume = SENTINELS[(round + 1) % SENTINELS.length];

  // 4 件に 1 件は旧単一クリップ経路でルートの時間項目を読ませる
  const legacyPath = round % 4 === 3;
  return {
    ...project,
    videoUri: A,
    tracks: legacyPath ? [audio] : [video, audio],
    textOverlays: [overlay],
    bgmTrack: bgm,
    voiceOvers: [voice],
  };
}

type Stratum = "empty" | "synthVideo" | "synthBgm" | "linked" | "sentinel" | "collision" | "free";

interface Case {
  index: number;
  stratum: Stratum;
  raw: Obj;
  settings: ExportSettings;
  previewWidth: number | undefined;
}

function generateCase(r: Rng, index: number): Case {
  const pid = `p${index}`;
  const round = Math.floor(index / STRATA);
  const stratum: Stratum = (
    ["empty", "synthVideo", "synthBgm", "linked", "sentinel", "collision", "free", "free"] as const
  )[index % STRATA];
  const settings: ExportSettings = {
    quality: (["high", "medium", "low"] as const)[index % 3],
    fps: pick(r, [24, 30, 60] as const),
    codec: pick(r, ["h264", "h265"] as const),
  };
  // 品質 3 種 × previewWidth の有無は index % 6 で全組が出る
  const previewWidth = index % 2 === 0 ? undefined : pick(r, [390, 450, 360, 0, -1, NaN, 50_000]);
  let raw = genProject(r, pid);

  if (stratum === "empty") {
    const others = tracksOf(raw).filter((t) => t.type !== "video");
    if (round % 2 === 0) {
      raw = { ...raw, videoUri: pick(r, ["", "  ", null, undefined]), tracks: others };
    } else {
      const hidden = solidTrack(`${pid}-hidden`, "video", [solidClip(`${pid}-h0`)], { isHidden: true });
      raw = { ...raw, tracks: [hidden, ...others] };
    }
  } else if (stratum === "synthVideo") {
    const tracks = withoutClipTracks(raw, "video");
    if (round % 2 === 0) tracks.push(solidTrack(`${pid}-ev`, "video", []));
    raw = { ...raw, ...solidRootTiming, tracks };
  } else if (stratum === "synthBgm") {
    const video = solidTrack(`${pid}-bv`, "video", [solidClip(`${pid}-b0`)]);
    const tracks = unsolo([video, ...withoutClipTracks(raw, "bgm")]);
    if (round % 2 === 0) tracks.push(solidTrack(`${pid}-eb`, "bgm", []));
    raw = { ...raw, tracks, bgmTrack: solidBgm(pid) };
  } else if (stratum === "linked") {
    const video = solidTrack(`${pid}-lv`, "video", [
      solidClip(`${pid}-l0`, { trimEnd: 4, crop: { top: 10, right: 0, bottom: 10, left: 0 }, isFlippedH: true }),
      solidClip(`${pid}-l1`, { trimStart: 4, timelineOffset: 6 }),
    ]);
    // 制御行のレンジは映像とずらす
    const audio = solidTrack(
      `${pid}-la`,
      "audio",
      [solidClip(`${pid}-l2`, { trimEnd: pick(r, [3, 7, 9]), timelineOffset: pick(r, [0, 1, 5]), volume: 0.5 })],
      { volume: pick(r, [0.6, 1, 3]) },
    );
    raw = { ...raw, tracks: unsolo([video, audio, ...tracksOf(raw)]) };
  } else if (stratum === "sentinel") {
    raw = sentinelProject(r, pid, round);
  } else if (stratum === "collision") {
    // authored の id が合成 id と衝突する(移行は ~2 を付ける)
    const takenVideo = solidTrack(`${pid}:v`, "audio", [solidClip(`${pid}:v:0`, { sourceUri: "file:///x.mp3" })]);
    const takenBgm = solidTrack(`${pid}:bgm`, "audio", [solidClip(`${pid}:bgm:0`, { sourceUri: "file:///y.mp3" })]);
    raw = { ...raw, ...solidRootTiming, tracks: [takenVideo, takenBgm], bgmTrack: solidBgm(pid) };
  }

  return { index, stratum, raw, settings, previewWidth };
}

function hasSentinel(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value) || Object.is(value, -0);
  return value !== null && typeof value === "object" && Object.values(value).some(hasSentinel);
}

function hasLinkedAudio(raw: Obj, plan: RenderPlan): boolean {
  const mainAudio = rawTracksOf(raw).find((t) => t.type === "audio");
  const controlled = new Set((mainAudio?.clips ?? []).map((c) => c.sourceUri));
  return plan.videoLayers[0].segments.some((s) => controlled.has(s.uri));
}

/** t ∈ {0, 全 segment の start と end, durationSec} */
function sampleTimes(plan: RenderPlan): number[] {
  const ranges: { start: number; end: number }[] = [
    ...plan.videoLayers.flatMap((layer) => layer.segments),
    ...plan.audioLayers.flatMap((layer) => layer.segments),
  ];
  return [...new Set([0, plan.output.durationSec, ...ranges.flatMap((s) => [s.start, s.end])])];
}

// ---------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------

interface GoldenEntry {
  name: string;
  project: Obj;
  settings: ExportSettings;
  planJson: string;
}

const MAPPED_GOLDENS = ["legacy-background-music", "legacy-caption", "legacy-source", "legacy-trim-speed"];

describe("compileBaselinePlan パリティ", () => {
  it("BP-PAR-01 受理済み v1 ゴールデン 12 件を再現", () => {
    const file = JSON.parse(readFileSync(join(__dirname, "fixtures", "plan-v1-golden.json"), "utf8")) as {
      baseCommit: string;
      entries: GoldenEntry[];
    };
    expect(file.baseCommit).toBe("d3502e22a0c784f8bb7e04083c46d6099fe7809c");
    expect(file.entries.length).toBeGreaterThanOrEqual(12);

    const prepared = file.entries.map((entry) => {
      // 付録 A4: どのクリップにも幾何の own キーが無い
      for (const track of rawTracksOf(entry.project)) {
        for (const clip of track.clips) {
          for (const key of ["crop", "isFlippedH", "isFlippedV"]) {
            expect(Object.prototype.hasOwnProperty.call(clip, key), `${entry.name}: ${key}`).toBe(false);
          }
        }
      }
      for (const geometry of GEOMETRIES) {
        const old = buildRenderPlan(entry.project as unknown as RawProject, entry.settings, {
          omit: omitFor(geometry),
        });
        expect(JSON.stringify(old), `前提: 現行 builder が ${entry.name} を再現 / ${geometry}`).toBe(entry.planJson);
      }
      const doc = migrateProject(entry.project).project;
      const mapped = applyM(JSON.parse(entry.planJson) as RenderPlan, entry.project, doc);
      return { entry, doc, mapped, expected: JSON.stringify(mapped) };
    });

    const changed = prepared.filter(({ entry, expected }) => expected !== entry.planJson);
    expect(changed.map(({ entry }) => entry.name).sort(), "M が恒等でない entry").toStrictEqual(MAPPED_GOLDENS);
    for (const { entry, mapped } of changed) {
      expect(mapped.videoLayers[0].id, entry.name).toBe("project:v");
      expect(
        mapped.videoLayers[0].segments.map((s) => s.clipId),
        entry.name,
      ).toStrictEqual(["project:v:0"]);
      expect(
        mapped.audioLayers.map((l) => l.id),
        entry.name,
      ).toStrictEqual(entry.name === "legacy-background-music" ? ["project:v", "project:bgm"] : ["project:v"]);
    }

    const compiler = loadCompiler();
    for (const { entry, doc, expected } of prepared) {
      const { quality, fps, codec, previewWidth } = entry.settings;
      for (const geometry of GEOMETRIES) {
        const plan = compiler.compileBaselinePlan(doc, {
          settings: { quality, fps, codec },
          geometry,
          textRefWidthOverride: previewWidth,
        });
        expect(JSON.stringify(plan), `${entry.name} / ${geometry}`).toBe(expected);
      }
    }
  });

  it("BP-PAR-02 シード固定の v1 生成器 300 件以上で N2", () => {
    const r = mulberry32(SEED);
    const cases = many(CASES, (index) => generateCase(r, index));

    const prepared = cases.map((item) => {
      const label = `case ${item.index} (${item.stratum})`;
      // D2: 移行が成功し、schemaVersion は欠落か 1
      expect([undefined, 1], `D2 ${label}`).toContain(item.raw.schemaVersion);
      let doc: ProjectDocV2;
      try {
        doc = migrateProject(item.raw).project;
      } catch (error) {
        throw new Error(`D2 違反(生成器の不具合)${label}: ${String(error)}`);
      }
      // D3: 現行 builder はプランを返すか PlanError を投げる
      const oracle = (geometry: Geometry): Outcome => {
        try {
          return outcomeOf(() =>
            buildRenderPlan(
              item.raw as unknown as RawProject,
              { ...item.settings, previewWidth: item.previewWidth },
              { omit: omitFor(geometry) },
            ),
          );
        } catch (error) {
          throw new Error(`D3 違反(生成器の不具合)${label}: ${String(error)}`);
        }
      };
      return { ...item, label, doc, oracle: { omit: oracle("omit"), include: oracle("include") } };
    });

    // 分布の確認(本番モジュールに依存しない)
    const counts = {
      empty: 0,
      synthVideo: 0,
      synthBgm: 0,
      linked: 0,
      sentinel: 0,
      collision: 0,
      geometry: 0,
      authoredVideo: 0,
      texts: 0,
    };
    for (const { raw, doc, oracle, label, stratum } of prepared) {
      expect(oracle.include.kind, `${label}: モードで空判定は変わらない`).toBe(oracle.omit.kind);
      if (hasSentinel(raw)) counts.sentinel += 1;
      if (stratum === "empty") expect(oracle.omit.kind, label).toBe("empty");
      // sentinel は旧単一クリップ経路でルートの時間項目が欠けると空になりうるので、どちらでもよい
      else if (stratum !== "free" && stratum !== "sentinel") expect(oracle.omit.kind, label).toBe("plan");
      if (oracle.omit.kind === "empty") {
        counts.empty += 1;
        continue;
      }
      const { plan } = oracle.omit;
      if (!rawHasClips(raw, "video")) counts.synthVideo += 1;
      else counts.authoredVideo += 1;
      if (!rawHasClips(raw, "bgm") && plan.audioLayers.some((l) => l.kind === "bgm")) counts.synthBgm += 1;
      if (hasLinkedAudio(raw, plan)) counts.linked += 1;
      if (doc.tracks.some((t) => t.id.endsWith("~2"))) counts.collision += 1;
      if (oracle.include.kind === "plan" && oracle.include.plan.version === 2) counts.geometry += 1;
      if (plan.texts.length > 0) counts.texts += 1;
    }
    expect(prepared.length).toBeGreaterThanOrEqual(300);
    expect(counts.empty, "EMPTY_TIMELINE").toBeGreaterThanOrEqual(10);
    expect(counts.synthVideo, "合成 video").toBeGreaterThanOrEqual(10);
    expect(counts.synthBgm, "合成 BGM").toBeGreaterThanOrEqual(10);
    expect(counts.linked, "リンク音声").toBeGreaterThanOrEqual(10);
    expect(counts.sentinel, "数値番兵").toBeGreaterThanOrEqual(30);
    expect(counts.collision, "合成 ID の衝突").toBeGreaterThanOrEqual(10);
    expect(counts.geometry, "幾何あり").toBeGreaterThanOrEqual(10);
    expect(counts.authoredVideo, "authored video").toBeGreaterThanOrEqual(10);
    expect(counts.texts, "テキストあり").toBeGreaterThanOrEqual(10);
    expect(
      new Set(prepared.map((c) => `${c.settings.quality}/${c.previewWidth === undefined}`)).size,
      "品質 3 種 × previewWidth の有無",
    ).toBe(6);

    const compiler = loadCompiler();
    for (const { raw, doc, oracle, settings, previewWidth, label } of prepared) {
      for (const geometry of GEOMETRIES) {
        const where = `${label} / ${geometry}`;
        const expected = oracle[geometry];
        const actual = outcomeOf(() =>
          compiler.compileBaselinePlan(doc, { settings, geometry, textRefWidthOverride: previewWidth }),
        );
        expect(actual.kind, where).toBe(expected.kind);
        if (expected.kind !== "plan" || actual.kind !== "plan") continue;
        const mapped = applyM(expected.plan, raw, doc);
        expect(JSON.stringify(actual.plan), where).toBe(JSON.stringify(mapped));
        for (const t of sampleTimes(mapped)) {
          expect(evaluateFrame(actual.plan, t), `${where} t=${t}`).toStrictEqual(evaluateFrame(mapped, t));
        }
      }
    }
  }, 60_000);

  it("BP-PAR-03 N1: 手書きの v2 doc で V(doc) 経由の builder と一致", () => {
    /** §3 のビュー V(doc)。doc をスプレッドして作らない */
    const V = (doc: Obj): RawProject =>
      ({
        id: doc.id,
        videoUri: "",
        duration: 0,
        trimStart: 0,
        trimEnd: 0,
        speed: 1,
        filter: null,
        textOverlay: null,
        bgmTrack: null,
        aspectRatio: doc.aspectRatio,
        tracks: (doc.tracks as Obj[]).filter((t) => t.type !== "adjustment"),
        textOverlays: doc.textOverlays,
        voiceOvers: doc.voiceOvers,
      }) as unknown as RawProject;

    const videoClip = (id: string, o: Obj = {}) => solidClip(id, o);
    const video = (clips: Obj[], o: Obj = {}) => solidTrack("v1", "video", clips, o);
    const second = solidTrack("v2", "video", [videoClip("second", { sourceUri: "file:///second.mp4" })]);
    const linkedAudio = solidTrack("a1", "audio", [videoClip("link", { volume: 0.5 })]);
    const overlay: Obj = {
      id: "t1",
      text: "A",
      fontSize: 24,
      color: "#fff",
      x: 25,
      y: 50,
      rotation: 0,
      startTime: 1,
      endTime: null,
    };
    const voice = { uri: "file:///vo.m4a", startTime: 1, duration: 2, volume: 0.8 };
    const doc = (o: Obj = {}): Obj => ({
      schemaVersion: 2,
      id: "n1",
      title: "n1",
      createdAt: "",
      updatedAt: "",
      thumbnailUri: null,
      aspectRatio: "16:9",
      textRefWidth: 360,
      tracks: [video([videoClip("c1")]), linkedAudio],
      textOverlays: [overlay],
      voiceOvers: [voice],
      ...o,
    });
    const withClip = (o: Obj) => doc({ tracks: [video([videoClip("c1", o)]), linkedAudio] });
    const adjustment = {
      id: "adj",
      type: "adjustment",
      label: "",
      color: "",
      isHidden: false,
      isSolo: true,
      clips: [{ id: "ac", timelineOffset: 0, endTime: null, effects: [{ id: "e", type: "color", enabled: true }] }],
    };
    const { voiceOvers: _omitted, ...withoutVoice } = doc();

    const docs: [string, Obj][] = [
      ["正準", doc()],
      ['isHidden "yes" は非表示', doc({ tracks: [video([videoClip("c1")], { isHidden: "yes" }), second] })],
      ['isHidden "yes" のみ', doc({ tracks: [video([videoClip("c1")], { isHidden: "yes" }), linkedAudio] })],
      ["isHidden 0 は表示", doc({ tracks: [video([videoClip("c1")], { isHidden: 0 }), second] })],
      ["isHidden 欠落", doc({ tracks: [video([videoClip("c1")]), second] })],
      ["crop 5", withClip({ crop: 5 })],
      ["crop と flip", withClip({ crop: { top: 10, right: 0, bottom: 10, left: 0 }, isFlippedV: true })],
      ["voiceOvers null", doc({ voiceOvers: null })],
      ["voiceOvers 欠落", withoutVoice],
      ["textRefWidth 420", doc({ textRefWidth: 420 })],
      ["alignment 欠落と指定", doc({ textOverlays: [overlay, { ...overlay, id: "t2", alignment: "right" }] })],
      ["linkGroupId 7", withClip({ linkGroupId: 7 })],
      ["effects 5", withClip({ effects: 5 })],
      ["adjustment 混在", doc({ tracks: [adjustment, video([videoClip("c1")]), adjustment, linkedAudio, adjustment] })],
      ["トラックなし", doc({ tracks: [] })],
      ["残った旧ルートキー", doc({ videoUri: A, bgmTrack: solidBgm("n1"), textOverlay: { text: "旧" } })],
    ];
    const normal: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
    // 付録 A6: 型の外の番兵。builder の正規化にそのまま渡ることを固定する
    const unknownSettings = { quality: "ultra", fps: 25, codec: "h264" } as unknown as ExportSettings;
    const settingsList: [string, ExportSettings][] = [
      ["high", normal],
      ["未知の quality と fps 25", unknownSettings],
      ["low/60/h265", { quality: "low", fps: 60, codec: "h265" }],
    ];

    const prepared = docs.flatMap(([docName, value]) =>
      settingsList.flatMap(([settingsName, settings]) =>
        GEOMETRIES.flatMap((geometry) =>
          [undefined, 390].map((override) => {
            const oracle = outcomeOf(() =>
              buildRenderPlan(
                V(value),
                {
                  quality: settings.quality,
                  fps: settings.fps,
                  codec: settings.codec,
                  previewWidth: override ?? (value.textRefWidth as number),
                },
                { omit: omitFor(geometry) },
              ),
            );
            const label = `${docName} / ${settingsName} / ${geometry} / override ${override}`;
            return { docName, settingsName, value, settings, geometry, override, oracle, label };
          }),
        ),
      ),
    );

    // オラクル側の前提
    const sample = (docName: string, settingsName = "high", geometry: Geometry = "omit"): Outcome =>
      prepared.find(
        (c) =>
          c.docName === docName &&
          c.settingsName === settingsName &&
          c.geometry === geometry &&
          c.override === undefined,
      )!.oracle;
    const planFor = (docName: string, settingsName?: string, geometry?: Geometry): RenderPlan => {
      const outcome = sample(docName, settingsName, geometry);
      expect(outcome.kind, `前提 ${docName}`).toBe("plan");
      return (outcome as { plan: RenderPlan }).plan;
    };
    expect(sample('isHidden "yes" のみ').kind, "前提").toBe("empty");
    expect(sample("トラックなし").kind, "前提").toBe("empty");
    expect(sample("残った旧ルートキー").kind, "前提").toBe("plan");
    expect(planFor('isHidden "yes" は非表示').videoLayers[0].id, "前提").toBe("v2");
    expect(planFor("isHidden 0 は表示").videoLayers[0].id, "前提").toBe("v1");
    expect(planFor("textRefWidth 420").texts[0].fontSizePx, "前提").toBe(110);
    expect(planFor("正準").texts[0].align, "前提").toBe("left");
    expect(planFor("crop と flip", "high", "include").requires, "前提").toStrictEqual(["geom.crop", "geom.flip"]);
    expect(planFor("正準", "未知の quality と fps 25").output, "前提").toMatchObject({
      width: 1280,
      height: 720,
      fps: 30,
      videoCodec: "h264",
    });

    const compiler = loadCompiler();
    for (const { value, settings, geometry, override, oracle, label } of prepared) {
      const actual = outcomeOf(() =>
        compiler.compileBaselinePlan(value as unknown as ProjectDocV2, {
          settings,
          geometry,
          ...(override === undefined ? {} : { textRefWidthOverride: override }),
        }),
      );
      expect(actual.kind, label).toBe(oracle.kind);
      if (oracle.kind !== "plan" || actual.kind !== "plan") continue;
      expect(actual.plan, label).toStrictEqual(oracle.plan);
      expect(JSON.stringify(actual.plan), label).toBe(JSON.stringify(oracle.plan));
    }
  });
});
