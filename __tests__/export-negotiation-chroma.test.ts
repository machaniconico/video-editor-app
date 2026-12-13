/**
 * fx.chroma(1C)R3 受け入れテスト(凍結対象): 書き出しの機能交渉と UI 表記。
 * 正本は SPEC `.omc/plans/render-plan-v2-chroma-spec.md` §3.5・§8・§10.2(CK-J-30 / 31 / 50)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、クロマキー描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-audio-fx.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が fx.chroma を出さないため CK-J-30 / 31 は RED。CK-J-50 は app/export.tsx に表記を足すまで RED。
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
const ELEVEN = [
  "audio.eq", "audio.fade", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];
const TWELVE = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker",
  "time.freeze", "trans.fade", "trans.motion",
];
const CHROMA_ON = { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 };

const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});
const OPACITY_KEYS = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];

const projectOf = (clips: Obj[]): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [],
    tracks: [{
      id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips,
    }],
  }) as unknown as VideoProject;

/** SPEC §10 の TONE に効果を足した 1 クリップ */
const toneProject = (over: Obj = {}): VideoProject =>
  projectOf([{
    id: "c1", sourceUri: "file:///tone.mp4", name: "c1", duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0,
    speed: 1, volume: 1, ...over,
  }]);

const chromaProject = () => toneProject({ chromaKey: CHROMA_ON });
const chromaAndOpacityProject = () => toneProject({ chromaKey: CHROMA_ON, keyframes: OPACITY_KEYS() });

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

describe("export negotiation for fx.chroma (CK-J-30 / 31)", () => {
  it("CK-J-30 11 名のネイティブでは書き出し前に拒否され、missing は fx.chroma", async () => {
    const plan = buildRenderPlan(chromaProject(), settings);
    expect(plan.requires, "前提: builder は fx.chroma を要求する").toStrictEqual(["fx.chroma"]);
    const h = createHarness(ELEVEN);
    await expectUnsupported(h.run(chromaProject()), ["fx.chroma"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("CK-J-30 補足: capabilities が無いネイティブでは昇順で全部・他の機能との併用は不足分だけ", async () => {
    const none = createHarness();
    await expectUnsupported(none.run(chromaAndOpacityProject()), ["fx.chroma", "key.opacity"]);
    none.expectUntouched();
    expect(none.runner.isRunning()).toBe(false);

    const noOpacity = createHarness(ELEVEN.filter((name) => name !== "key.opacity"));
    await expectUnsupported(noOpacity.run(chromaAndOpacityProject()), ["fx.chroma", "key.opacity"]);
    noOpacity.expectUntouched();

    const opacityOnly = createHarness(ELEVEN);
    await expectUnsupported(opacityOnly.run(chromaAndOpacityProject()), ["fx.chroma"]);
    opacityOnly.expectUntouched();
  });

  it("CK-J-31 12 名のネイティブでは実行され、planJson がプランと deep-equal(バイト一致)", async () => {
    const plan = buildRenderPlan(chromaProject(), settings);
    expect(plan.requires, "前提: builder は fx.chroma を要求する").toStrictEqual(["fx.chroma"]);
    const h = createHarness(TWELVE);
    await expect(h.run(chromaProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(chromaProject(), settings)));
    expect(JSON.parse(h.exportCalls[0]!.planJson)).toStrictEqual(JSON.parse(JSON.stringify(plan)));
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(2);
    expect(sent.videoLayers[0].segments[0].chroma).toStrictEqual({ color: [0, 255, 0], similarity: 35, smoothness: 15, spill: 50 });
  });

  it("CK-J-32 omit で続行すると chroma の無いプランが送られ、残した機能は残る", async () => {
    const h = createHarness(ELEVEN);
    await expectUnsupported(h.run(chromaProject()), ["fx.chroma"]);
    await expect(h.run(chromaProject(), { omit: ["fx.chroma"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(1);
    expect(sent).not.toHaveProperty("requires");
    expect(JSON.stringify(sent)).not.toContain("chroma");
    expect(sent.videoLayers[0].segments.length).toBeGreaterThan(0);

    // opacity との併用: fx.chroma だけ除いて続行すると、key.opacity は残る
    const both = createHarness(ELEVEN);
    await expect(both.run(chromaAndOpacityProject(), { omit: ["fx.chroma"] })).resolves.toBe("asset://saved/1");
    const partial = JSON.parse(both.exportCalls[0]!.planJson);
    expect(partial.requires).toStrictEqual(["key.opacity"]);
    expect(JSON.stringify(partial)).not.toContain("chroma");
  });

  it("CK-J-33 chromaKey の無いプロジェクトは 11 名のネイティブでもそのまま通る(後方互換)", async () => {
    const h = createHarness(ELEVEN);
    await expect(h.run(toneProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(toneProject(), settings)));
    const disabled = createHarness(ELEVEN);
    await expect(disabled.run(toneProject({ chromaKey: { ...CHROMA_ON, enabled: false } }))).resolves.toBe("asset://saved/1");
    expect(disabled.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(toneProject(), settings)));
  });
});

describe("書き出し画面の表記 (CK-J-50)", () => {
  it("CK-J-50 app/export.tsx の FEATURE_LABELS に fx.chroma のラベルがある", () => {
    const source = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(source).toMatch(/"fx\.chroma":\s*"クロマキー（背景透過）"/);
    expect(source.split('"fx.chroma": "クロマキー（背景透過）"').length - 1, "ラベルはちょうど 1 つ").toBe(1);
  });
});
