/**
 * fx.blend(1D)R3 受け入れテスト(凍結対象): 書き出しの機能交渉・書き出し画面の表記。
 * 正本は SPEC `.omc/plans/render-plan-v2-blend-spec.md` §3.4・§8・§10.2(BL-J-30〜32・BL-J-50)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、ブレンド描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-layer-multi.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が fx.blend を出さないため BL-J-30 / 31 / 32 は RED。BL-J-50 は表記の追加まで RED。
 * 「blendMode の無い 2 レイヤーは 14 名のネイティブでも通る」は後方互換の PIN(実装前から通る)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";

type NativeResult = { uri: string; durationSec: number };
type Obj = Record<string, unknown>;

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
/** BASE の 14 名(fx.blend が無い) */
const FOURTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** 15 名(fx.blend は index 3) */
const FIFTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };

const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const trackOf = (id: string, clips: Obj[]): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
const projectOf = (tracks: Obj[]): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
  }) as unknown as VideoProject;

/** v1(tone.mp4)の上に v2(b.mp4)。over は上位クリップの追加項目 */
const pipProject = (over: Obj = {}) =>
  projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4")]), trackOf("v2", [clipOf("c2", "file:///b.mp4", over)])]);
/** 上位に multiply を置く 2 本 */
const blendProject = () => pipProject({ blendMode: "multiply" });
/** レイヤー 0 だけに blendMode がある 2 本(上位は normal) */
const baseOnlyProject = () =>
  projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4", { blendMode: "multiply" })]), trackOf("v2", [clipOf("c2", "file:///b.mp4")])]);

/** buildPlan は本物の builder。native.export は直ちに成功させる(誤って先へ進んでもハングしない) */
function createHarness(capabilities?: string[]) {
  const exportCalls: { planJson: string; outputUri: string }[] = [];
  const permissionCalls: number[] = [];
  const outputUris: string[] = [];
  const saveCalls: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;

  const native = {
    export(planJson: string, outputUri: string): Promise<NativeResult> {
      exportCalls.push({ planJson, outputUri });
      return Promise.resolve({ uri: outputUri, durationSec: 3 });
    },
    cancel: () => Promise.resolve(),
    addListener: () => ({ remove() {} }),
  } as unknown as NativeExportModule & { capabilities?: unknown };
  if (capabilities) native.capabilities = capabilities;

  const deps: ExportDeps = {
    native,
    buildPlan: (project, s, opts) => buildRenderPlan(project, s, opts),
    requestSavePermission() {
      permissionCalls.push(1);
      return Promise.resolve(true);
    },
    newJobId: () => `job-${++jobSeq}`,
    newOutputUri() {
      const uri = `file:///cache/export_${++outSeq}.mp4`;
      outputUris.push(uri);
      return uri;
    },
    sweepStale: () => Promise.resolve(),
    deleteFile: () => Promise.resolve(),
    saveToLibrary(uri) {
      saveCalls.push(uri);
      return Promise.resolve("asset://saved/1");
    },
  };
  const runner = createExportRunner(deps);
  const run = (project: VideoProject, opts?: { omit?: readonly string[] }) =>
    runner.run(project, settings, () => undefined, opts);

  function expectUntouched() {
    expect(permissionCalls).toHaveLength(0);
    expect(exportCalls).toHaveLength(0);
    expect(outputUris).toHaveLength(0);
    expect(saveCalls).toHaveLength(0);
  }
  return { run, runner, exportCalls, expectUntouched };
}

async function expectUnsupported(promise: Promise<unknown>, missing: string[]): Promise<void> {
  const error = await promise.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ExportError);
  expect(error).toBeInstanceOf(ExportUnsupportedError);
  expect((error as ExportUnsupportedError).missing).toStrictEqual(missing);
}

describe("export negotiation for fx.blend (BL-J-30 / 31 / 32)", () => {
  it("BL-J-30 14 名のネイティブでは書き出し前に拒否され、missing は [fx.blend]", async () => {
    const plan = buildRenderPlan(blendProject(), settings);
    expect(plan.requires, "前提: builder は fx.blend と layer.multi を要求する").toStrictEqual(["fx.blend", "layer.multi"]);
    const h = createHarness(FOURTEEN);
    await expectUnsupported(h.run(blendProject()), ["fx.blend"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("BL-J-30 補足: capabilities が無いネイティブでは昇順で全部・他の機能との併用は不足分だけ", async () => {
    const none = createHarness();
    await expectUnsupported(none.run(blendProject()), ["fx.blend", "layer.multi"]);
    none.expectUntouched();
    expect(none.runner.isRunning()).toBe(false);

    const noChroma = createHarness(FIFTEEN.filter((name) => name !== "fx.chroma"));
    await expectUnsupported(noChroma.run(pipProject({ blendMode: "screen", chromaKey: CHROMA_ON })), ["fx.chroma"]);
    noChroma.expectUntouched();

    const noLayers = createHarness(FIFTEEN.filter((name) => name !== "layer.multi"));
    await expectUnsupported(noLayers.run(blendProject()), ["layer.multi"]);
    noLayers.expectUntouched();

    const noBoth = createHarness(FOURTEEN.filter((name) => name !== "fx.chroma"));
    await expectUnsupported(noBoth.run(pipProject({ blendMode: "screen", chromaKey: CHROMA_ON })), ["fx.blend", "fx.chroma"]);
    noBoth.expectUntouched();
  });

  it("BL-J-31 15 名のネイティブでは実行され、planJson がプランと deep-equal(バイト一致)", async () => {
    const plan = buildRenderPlan(blendProject(), settings);
    expect(plan.requires, "前提: builder は fx.blend と layer.multi を要求する").toStrictEqual(["fx.blend", "layer.multi"]);
    const h = createHarness(FIFTEEN);
    await expect(h.run(blendProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(blendProject(), settings)));
    expect(JSON.parse(h.exportCalls[0]!.planJson)).toStrictEqual(JSON.parse(JSON.stringify(plan)));
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["fx.blend", "layer.multi"]);
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.videoLayers[1].segments[0].blend).toBe("multiply");
    expect(Object.prototype.hasOwnProperty.call(sent.videoLayers[0].segments[0], "blend")).toBe(false);
  });

  it("BL-J-32 14 名のネイティブで omit:[fx.blend] を付けて再実行すると実行され、planJson に blend が無い", async () => {
    const h = createHarness(FOURTEEN);
    await expectUnsupported(h.run(blendProject()), ["fx.blend"]);
    h.expectUntouched();
    await expect(h.run(blendProject(), { omit: ["fx.blend"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires, "上位レイヤーは残り、normal で重なる").toStrictEqual(["layer.multi"]);
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.videoLayers[1].segments[0].uri).toBe("file:///b.mp4");
    expect(h.exportCalls[0]!.planJson).not.toContain('"blend"');
    expect(h.exportCalls[0]!.planJson).not.toContain("fx.blend");
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(pipProject(), settings)));
  });

  it("BL-J-32 補足: blendMode の無い 2 レイヤー(normal 明示とレイヤー 0 だけの blendMode を含む)は 14 名のネイティブでもそのまま通る(後方互換)", async () => {
    for (const project of [pipProject(), pipProject({ blendMode: "normal" }), baseOnlyProject()]) {
      const h = createHarness(FOURTEEN);
      await expect(h.run(project)).resolves.toBe("asset://saved/1");
      expect(h.exportCalls).toHaveLength(1);
      const sent = JSON.parse(h.exportCalls[0]!.planJson);
      expect(sent.requires).toStrictEqual(["layer.multi"]);
      expect(h.exportCalls[0]!.planJson).not.toContain('"blend"');
      expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(pipProject(), settings)));
    }
  });
});

describe("書き出し画面の表記 (BL-J-50)", () => {
  it('BL-J-50 app/export.tsx の FEATURE_LABELS に "fx.blend": "ブレンドモード" が 1 つだけあり、audio.fade の次・fx.chroma の前に並ぶ', () => {
    const source = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(source).toMatch(/"fx\.blend":\s*"ブレンドモード"/);
    expect(source.split('"fx.blend": "ブレンドモード"').length - 1, "ラベルはちょうど 1 つ").toBe(1);
    // 昇順(audio.fade の次、fx.chroma の前)
    const fade = source.indexOf('"audio.fade":');
    const blend = source.indexOf('"fx.blend":');
    const chroma = source.indexOf('"fx.chroma":');
    expect(fade).toBeGreaterThanOrEqual(0);
    expect(blend).toBeGreaterThan(fade);
    expect(chroma).toBeGreaterThan(blend);
    // 既存のラベルは変わらない
    expect(source).toMatch(/"layer\.multi":\s*"映像トラックの重ね合わせ（PiP）"/);
    expect(source).toMatch(/"fx\.chroma":\s*"クロマキー（背景透過）"/);
  });
});
