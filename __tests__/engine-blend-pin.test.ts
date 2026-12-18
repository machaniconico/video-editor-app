/**
 * fx.blend(1D)R3 受け入れテスト(凍結対象): 基準コンパイラは blend を出さず、omit 配列に fx.blend を持つ。
 * 正本は SPEC `.omc/plans/render-plan-v2-blend-spec.md` §2 D15・§8・§10.2(BL-J-40 / 41)。
 *
 * BL-J-40 の「基準投影が blendMode の有無で変わらず blend を含まない」は BASE でも実装後でも成り立つ PIN(番兵): 基準投影は
 *   layer.multi を omit するので、上位トラックの blendMode は出力のどこにも現れない。実装後に omit 配列から fx.blend / layer.multi の
 *   どちらかを落とすと、blend が漏れて落ちる。最初のテストの「前提」(素の builder が blend を出す)だけは builder の実装まで RED。
 * BL-J-41 は baseline-plan.ts のソースに fx.blend が入るまで RED。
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
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };

const base = (o: Obj = {}): Obj => ({
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T0, updatedAt: T0,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [], tracks: [],
  ...o,
});
const vtrack = (id: string, clips: Obj[]): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});

/** 可視 2 本: v1(tone.mp4)の上に v2(b.mp4)。blend 付きの版は over(上位)と baseOver(レイヤー 0)で渡す */
const pip = (over: Obj = {}, baseOver: Obj = {}): Obj =>
  base({ tracks: [vtrack("v1", [clipOf("c1", "file:///tone.mp4", baseOver)]), vtrack("v2", [clipOf("c2", "file:///b.mp4", over)])] });
/** 上位に 3 本目も足した版 */
const threeTracks = (modeOf: (i: number) => Obj): Obj =>
  base({
    tracks: [
      vtrack("v1", [clipOf("c1", "file:///tone.mp4", modeOf(1))]),
      vtrack("v2", [clipOf("c2", "file:///b.mp4", modeOf(2))]),
      vtrack("v3", [clipOf("c3", "file:///c.mp4", { ...modeOf(3), chromaKey: CHROMA_ON })]),
    ],
  });
const withoutBlend = (raw: Obj): Obj => {
  const copy = JSON.parse(JSON.stringify(raw)) as { tracks: { clips: Obj[] }[] };
  for (const t of copy.tracks) for (const c of t.clips) delete c.blendMode;
  return copy as unknown as Obj;
};

type Geometry = "omit" | "include";
const mig = (raw: unknown): ProjectDocV2 => migrateProject(raw).project;
const compile = (doc: ProjectDocV2, geometry: Geometry): any => compileBaselinePlan(doc, { settings: S, geometry });

describe("基準投影と fx.blend (BL-J-40)", () => {
  it("BL-J-40 上位トラックに blendMode 付きクリップがある doc の基準投影は、blendMode を除いた doc の結果と一致し、blend も fx.blend も含まない", () => {
    const blended = pip({ blendMode: "multiply" });
    // 前提: 素の builder は blend を出し、fx.blend を要求する(実装後に成り立つ。実装前は blend が出ず、ここで RED)
    const premise: any = buildRenderPlan(blended as unknown as RawProject, S);
    expect(premise.requires, "前提: 素の builder は fx.blend と layer.multi を要求する").toStrictEqual(["fx.blend", "layer.multi"]);
    expect(premise.videoLayers[1].segments[0].blend, "前提: blend が出る").toBe("multiply");

    const blendedDoc = mig(blended);
    const plainDoc = mig(withoutBlend(blended));
    expect(JSON.stringify(blendedDoc), "前提: blendMode は doc に保たれている").toContain('"blendMode":"multiply"');
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(blendedDoc, geometry);
      const want = compile(plainDoc, geometry);
      expect(got, `${geometry}: blendMode の有無で結果が変わらない`).toStrictEqual(want);
      expect(JSON.stringify(got), geometry).toBe(JSON.stringify(want));
      expect(JSON.stringify(got), `${geometry}: blend を含まない`).not.toContain('"blend"');
      expect(JSON.stringify(got), `${geometry}: fx.blend を含まない`).not.toContain("fx.blend");
      const requires: string[] = got.requires ?? [];
      expect(requires, `${geometry} の requires`).not.toContain("fx.blend");
      expect(requires, `${geometry} の requires`).not.toContain("layer.multi");
      expect(got.videoLayers, `${geometry}: 1 レイヤー`).toHaveLength(1);
      for (const layer of got.videoLayers as { segments: Obj[] }[]) {
        for (const segment of layer.segments) expect(segment, geometry).not.toHaveProperty("blend");
      }
    }
  });

  it("BL-J-40 補足: 11 モードのどれでも、レイヤー 0 のクリップに blendMode があっても、3 本重ねて chroma と併用しても、基準投影は変わらない", () => {
    const modes = [
      "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light", "soft-light", "difference", "exclusion",
    ];
    for (const mode of modes) {
      const raw = pip({ blendMode: mode }, { blendMode: mode });
      const got = compile(mig(raw), "include");
      expect(got, mode).toStrictEqual(compile(mig(withoutBlend(raw)), "include"));
      expect(JSON.stringify(got), mode).not.toContain("blend");
    }
    const mixed = threeTracks((i) => ({ blendMode: modes[i]! }));
    for (const geometry of ["include", "omit"] as const) {
      const got = compile(mig(mixed), geometry);
      expect(got, `${geometry}: 3 本 + chroma`).toStrictEqual(compile(mig(withoutBlend(mixed)), geometry));
      expect(JSON.stringify(got), geometry).not.toContain("blend");
      expect(JSON.stringify(got), geometry).not.toContain("chroma");
      expect(got.videoLayers, geometry).toHaveLength(1);
    }
  });

  it("BL-J-40 補足: 上位トラックの有無でも結果が変わらない(2 本目を除いた doc の基準投影と一致する)", () => {
    const blended = mig(pip({ blendMode: "overlay" }));
    const without = mig(base({ tracks: [vtrack("v1", [clipOf("c1", "file:///tone.mp4")])] }));
    for (const geometry of ["include", "omit"] as const) {
      expect(compile(blended, geometry), geometry).toStrictEqual(compile(without, geometry));
      expect(JSON.stringify(compile(blended, geometry)), geometry).not.toContain("b.mp4");
    }
  });
});

describe("baseline-plan.ts の omit 配列 (BL-J-41)", () => {
  const sourceOf = () => readFileSync(join(process.cwd(), "lib/engine/baseline-plan.ts"), "utf8");
  /** `geometry === "omit" ? "v2" : [...]` の include 側の配列リテラルを文字列の一覧として取り出す */
  function includeSideOmit(source: string): string[] {
    const match = /options\.geometry === "omit"\s*\?\s*"v2"\s*:\s*\[([^\]]*)\]/.exec(source);
    expect(match, "include 側の omit 配列(geometry === \"omit\" ? \"v2\" : [...])が見つかりません").not.toBeNull();
    return [...match![1]!.matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  }

  it('BL-J-41 lib/engine/baseline-plan.ts のソースの include 側 omit 配列が "fx.blend" を含み、audio.fade の次に並ぶ', () => {
    const omit = includeSideOmit(sourceOf());
    expect(omit).toContain("fx.blend");
    // audio.pan(AP-J-50)は audio.fade の直後に入るので、あるときは fx.blend がその 1 つ後ろになる
    expect(omit.indexOf("fx.blend")).toBe(omit.indexOf("audio.fade") + 1 + (omit.includes("audio.pan") ? 1 : 0));
    expect(omit.indexOf("fx.chroma")).toBe(omit.indexOf("fx.blend") + 2);
  });

  it("BL-J-41 補足: 既存の omit 項目(layer.multi を含む 12 名)は全部残り、omit 側は \"v2\" のまま", () => {
    const source = sourceOf();
    const omit = includeSideOmit(source);
    for (const name of [
      "audio.duck", "audio.eq", "audio.fade", "fx.chroma", "key.opacity", "key.transform", "layer.multi", "look.lut33", "time.freeze",
      "trans.fade", "trans.motion", "time.reverse",
    ]) expect(omit, `既存の ${name}`).toContain(name);
    expect(new Set(omit).size, "重複なし").toBe(omit.length);
    expect(source).toMatch(/options\.geometry === "omit"\s*\?\s*"v2"\s*:/);
  });
});
