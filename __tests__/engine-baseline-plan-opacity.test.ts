/**
 * G004 不透明度キーフレーム R3 受け入れテスト(凍結対象): 基準コンパイラはキーフレームを出さない。
 * 正本は SPEC `.omc/plans/keyframe-opacity-preview-spec.md` §4 と §10.1(KO-BP-01〜03)。
 * 実装より先に作成した。各テストは「builder がキーフレームを出す」という前提の確認で、実装前に RED になる。
 */
import { describe, expect, it } from "vitest";
import { compileBaselinePlan } from "../lib/engine/baseline-plan";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import { buildRenderPlan } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type Geometry = "omit" | "include";

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T = "2026-01-01T00:00:00.000Z";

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

const kf = (time: number, value: number, easing: string, property = "opacity"): Obj => ({
  id: "kf_" + time,
  time,
  property,
  value,
  easing,
});

const FADE = (): Obj[] => [kf(0, 0, "ease-out"), kf(1, 100, "ease-out")];
const KA = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];

const CANON_CLIP: Obj = { sourceUri: "file:///white.mp4", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1 };
const canon = (o: Obj = {}): Obj =>
  base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP, keyframes: FADE(), ...o })])] });
const canonPlain = (): Obj => base({ tracks: [vtrack([clip("c1", { ...CANON_CLIP })])] });

const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });
const segmentsOf = (plan: any): any[] => plan.videoLayers[0].segments;

/** 基準コンパイラ契約 §3 のビュー V(doc) */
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

const viewSettings = (doc: ProjectDocV2): ExportSettings => ({ ...S, previewWidth: doc.textRefWidth });

describe("基準投影と不透明度キーフレーム (KO-BP)", () => {
  it("KO-BP-01 基準投影は両モードでキーフレームを出さない", () => {
    const premise: any = buildRenderPlan(canon() as unknown as RawProject, S, { omit: ["look.lut33"] });
    expect(segmentsOf(premise)[0].keyframes, "前提: builder はキーフレームを出す").toStrictEqual(KA);

    const doc = mig(canon());
    for (const geometry of ["omit", "include"] as const) {
      const plan = compile(doc, geometry);
      expect(segmentsOf(plan).length, geometry).toBeGreaterThan(0);
      for (const segment of segmentsOf(plan)) expect(segment, geometry).not.toHaveProperty("keyframes");
      expect(plan.requires ?? [], geometry).not.toContain("key.opacity");
    }
  });

  it("KO-BP-02 include は N1 の読み替えどおり", () => {
    const doc = mig(canon({ isFlippedV: true }));
    const premise: any = buildRenderPlan(viewOf(doc), viewSettings(doc), { omit: ["look.lut33"] });
    expect(segmentsOf(premise)[0].keyframes, "前提: 移行後の doc からも builder はキーフレームを出す").toStrictEqual(KA);

    const plan = compile(doc, "include");
    const expected = buildRenderPlan(viewOf(doc), viewSettings(doc), { omit: ["key.opacity", "look.lut33"] });
    expect(JSON.stringify(plan)).toBe(JSON.stringify(expected));
    expect(plan.requires).toStrictEqual(["geom.flip"]);
  });

  it("KO-BP-03 キーフレームの有無で基準投影は変わらない", () => {
    const keyed = mig(canon());
    const premise: any = buildRenderPlan(viewOf(keyed), viewSettings(keyed), { omit: ["look.lut33"] });
    expect(segmentsOf(premise)[0].keyframes, "前提: 移行後の doc からも builder はキーフレームを出す").toStrictEqual(KA);

    const plain = mig(canonPlain());
    for (const geometry of ["omit", "include"] as const) {
      expect(JSON.stringify(compile(keyed, geometry)), geometry).toBe(JSON.stringify(compile(plain, geometry)));
    }
  });
});
