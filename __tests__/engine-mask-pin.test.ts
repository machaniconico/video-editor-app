/**
 * fx.mask R3 受け入れテスト(凍結対象): 基準コンパイラは masks を出さず、omit 配列に fx.mask を持つ。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §8・§10.2(MK-J-60・61)。
 *
 * MK-J-60 の「結果が masks の有無で変わらない」は実装後も守る番兵。前提(素の builder が masks を出す)は実装まで RED。
 * MK-J-61 は baseline-plan.ts のソースに fx.mask が入るまで RED。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compileBaselinePlan } from "../lib/engine/baseline-plan";
import type { ExportSettings } from "../lib/export-service";
import { migrateProject } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";
import { buildRenderPlan } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";

const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const base = (tracks: Obj[]): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks,
});
const vtrack = (id: string, clips: Obj[]): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});

const solo = (): Obj => base([vtrack("v1", [clipOf("c1", "file:///tone.mp4", { masks: [mask(), mask({ shape: "ellipse" }, "m2")] })])]);
const pip = (): Obj => base([
  vtrack("v1", [clipOf("c1", "file:///tone.mp4", { masks: [mask()] })]),
  vtrack("v2", [clipOf("c2", "file:///b.mp4", { masks: [mask({ inverted: true })], crop: { top: 10, right: 10, bottom: 10, left: 10 } })]),
]);
const withoutMasks = (raw: Obj): Obj => {
  const copy = JSON.parse(JSON.stringify(raw)) as { tracks: { clips: Obj[] }[] };
  for (const t of copy.tracks) for (const c of t.clips) delete c.masks;
  return copy as unknown as Obj;
};

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と fx.mask (MK-J-60)", () => {
  it("MK-J-60 masks 付きクリップの doc の基準投影は、geometry 両モードで masks を除いた doc の結果と一致し、masks も fx.mask も含まない", () => {
    for (const [label, raw] of [["単一トラック", solo()], ["2 トラック", pip()]] as const) {
      const premise: any = buildRenderPlan(raw as unknown as RawProject, S);
      expect(premise.requires, `${label} 前提: 素の builder は fx.mask を要求する`).toContain("fx.mask");
      const maskedDoc = mig(raw);
      expect(JSON.stringify(maskedDoc), `${label} 前提: masks は doc に保たれている`).toContain('"masks"');
      const plainDoc = mig(withoutMasks(raw));
      for (const geometry of ["include", "omit"] as const) {
        const got = compile(maskedDoc, geometry);
        expect(got, `${label} ${geometry}`).toStrictEqual(compile(plainDoc, geometry));
        expect(JSON.stringify(got), `${label} ${geometry}: masks を含まない`).not.toContain('"masks"');
        expect(JSON.stringify(got), `${label} ${geometry}: fx.mask を含まない`).not.toContain("fx.mask");
      }
    }
  });
});

describe("baseline-plan.ts の omit 配列 (MK-J-61)", () => {
  it('MK-J-61 include 側の omit 配列で "fx.mask" が "fx.chroma" の直後にある', () => {
    const source = readFileSync(join(process.cwd(), "lib/engine/baseline-plan.ts"), "utf8");
    const match = /options\.geometry === "omit"\s*\?\s*"v2"\s*:\s*\[([^\]]*)\]/.exec(source);
    expect(match, "include 側の omit 配列が見つかりません").not.toBeNull();
    const omit = [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
    expect(omit).toContain("fx.mask");
    expect(omit.indexOf("fx.mask")).toBe(omit.indexOf("fx.chroma") + 1);
    expect(new Set(omit).size, "重複なし").toBe(omit.length);
  });
});
