/**
 * layer.multi(1C-2)R3 受け入れテスト(凍結対象): 書き出しの機能交渉・エラー文言・UI 表記。
 * 正本は SPEC `.omc/plans/render-plan-v2-layer-multi-spec.md` §3.3・§8・§10.2(LM-J-50〜53)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、重ね合わせ描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-chroma.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が layer.multi を出さないため LM-J-50 / 51 は RED。LM-J-52 は文言の追加まで、LM-J-53 は表記の追加まで RED。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import { formatExportError } from "../lib/export-error-messages";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

type NativeResult = { uri: string; durationSec: number };
type Obj = Record<string, unknown>;

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];
const THIRTEEN = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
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

/** 1 本だけのプロジェクト(後方互換の対照) */
const singleProject = () => projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4")])]);
/** 可視 2 本: v1(tone.mp4)の上に v2(b.mp4) */
const pipProject = () => projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4")]), trackOf("v2", [clipOf("c2", "file:///b.mp4")])]);
/** 上位に chromaKey を使う 2 本(fx.chroma と layer.multi の併用) */
const chromaPipProject = () =>
  projectOf([trackOf("v1", [clipOf("c1", "file:///tone.mp4")]), trackOf("v2", [clipOf("c2", "file:///b.mp4", { chromaKey: CHROMA_ON })])]);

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

describe("export negotiation for layer.multi (LM-J-50 / 51)", () => {
  it("LM-J-50 12 名のネイティブでは書き出し前に拒否され、missing は layer.multi", async () => {
    const plan = buildRenderPlan(pipProject(), settings);
    expect(plan.requires, "前提: builder は layer.multi を要求する").toStrictEqual(["layer.multi"]);
    const h = createHarness(TWELVE);
    await expectUnsupported(h.run(pipProject()), ["layer.multi"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("LM-J-50 補足: capabilities が無いネイティブでは昇順で全部・他の機能との併用は不足分だけ", async () => {
    const none = createHarness();
    await expectUnsupported(none.run(chromaPipProject()), ["fx.chroma", "layer.multi"]);
    none.expectUntouched();
    expect(none.runner.isRunning()).toBe(false);

    const noChroma = createHarness(THIRTEEN.filter((name) => name !== "fx.chroma"));
    await expectUnsupported(noChroma.run(chromaPipProject()), ["fx.chroma"]);
    noChroma.expectUntouched();

    const noLayers = createHarness(TWELVE);
    await expectUnsupported(noLayers.run(chromaPipProject()), ["layer.multi"]);
    noLayers.expectUntouched();
  });

  it("LM-J-51 13 名のネイティブでは実行され、planJson がプランと deep-equal(バイト一致)", async () => {
    const plan = buildRenderPlan(pipProject(), settings);
    expect(plan.requires, "前提: builder は layer.multi を要求する").toStrictEqual(["layer.multi"]);
    const h = createHarness(THIRTEEN);
    await expect(h.run(pipProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(pipProject(), settings)));
    expect(JSON.parse(h.exportCalls[0]!.planJson)).toStrictEqual(JSON.parse(JSON.stringify(plan)));
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["layer.multi"]);
    expect(sent.videoLayers).toHaveLength(2);
    expect(sent.videoLayers.map((layer: { id: string }) => layer.id)).toStrictEqual(["v1", "v2"]);
  });

  it("LM-J-51 補足: omit:[layer.multi] で続行すると 1 レイヤーのプランが 12 名のネイティブにも送られる", async () => {
    const h = createHarness(TWELVE);
    await expectUnsupported(h.run(pipProject()), ["layer.multi"]);
    await expect(h.run(pipProject(), { omit: ["layer.multi"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(1);
    expect(sent).not.toHaveProperty("requires");
    expect(sent.videoLayers).toHaveLength(1);
    expect(sent.videoLayers[0].segments[0].uri).toBe("file:///tone.mp4");
    expect(JSON.stringify(sent)).not.toContain("b.mp4");
  });

  it("LM-J-51 補足: 可視 1 本のプロジェクトは 12 名のネイティブでもそのまま通る(後方互換)", async () => {
    const h = createHarness(TWELVE);
    await expect(h.run(singleProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(singleProject(), settings)));
    expect(JSON.parse(h.exportCalls[0]!.planJson).videoLayers).toHaveLength(1);
    // 2 本目が hidden でも同じ
    const hiddenSecond = projectOf([
      trackOf("v1", [clipOf("c1", "file:///tone.mp4")]),
      { ...trackOf("v2", [clipOf("c2", "file:///b.mp4")]), isHidden: true },
    ]);
    const hidden = createHarness(TWELVE);
    await expect(hidden.run(hiddenSecond)).resolves.toBe("asset://saved/1");
    expect(JSON.parse(hidden.exportCalls[0]!.planJson).videoLayers).toHaveLength(1);
  });
});

describe("エラー文言と書き出し画面の表記 (LM-J-52 / 53)", () => {
  const textOf = (error: unknown): string => {
    const m = formatExportError(error);
    return [m.title, m.message, m.recoveryHint ?? ""].join("\n");
  };

  it("LM-J-52 formatExportError に PlanError(LAYER_LIMIT) を渡すと、文言が /4 本/ に一致し、LUT_LIMIT の文言とは異なる", () => {
    const layer = formatExportError(new PlanError("LAYER_LIMIT" as never));
    const lut = formatExportError(new PlanError("LUT_LIMIT"));
    expect(textOf(new PlanError("LAYER_LIMIT" as never))).toMatch(/4 本/);
    expect(layer).not.toStrictEqual(lut);
    expect(textOf(new PlanError("LAYER_LIMIT" as never))).not.toBe(textOf(new PlanError("LUT_LIMIT")));
    expect(layer.message).not.toBe(lut.message);
    expect(layer.canRetry).toBe(false);
    // 既存の LUT_LIMIT の文言は変わらない
    expect(lut.message).toBe("1 本の動画で使える色の組み合わせは 8 種類までです。");
    expect(lut.title).toBe("色の設定が多すぎます");
    // 汎用の E_UNKNOWN には落ちない
    expect(layer).not.toStrictEqual(formatExportError(new Error("x")));
  });

  it("LM-J-53 app/export.tsx の FEATURE_LABELS に layer.multi のラベルがある", () => {
    const source = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(source).toMatch(/"layer\.multi":\s*"映像トラックの重ね合わせ（PiP）"/);
    expect(source.split('"layer.multi": "映像トラックの重ね合わせ（PiP）"').length - 1, "ラベルはちょうど 1 つ").toBe(1);
    // key.transform の次(昇順)に並ぶ
    const transform = source.indexOf('"key.transform"');
    const layer = source.indexOf('"layer.multi"');
    const look = source.indexOf('"look.lut33"');
    expect(transform).toBeGreaterThanOrEqual(0);
    expect(layer).toBeGreaterThan(transform);
    expect(look).toBeGreaterThan(layer);
  });
});
