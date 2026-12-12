/**
 * trans.fade R3 受け入れテスト(凍結対象): 書き出しの機能交渉。
 * 正本は SPEC `.omc/plans/render-plan-v2-trans-fade-spec.md` §6.3 と §9.1 のファイル B(TF-B-28〜32)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-transform.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が trans.fade を出さないため RED になる。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";

type NativeResult = { uri: string; durationSec: number };
type Obj = Record<string, unknown>;

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const SIX = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze"];
const SEVEN = [...SIX, "trans.fade"];

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`, time, property, value, easing,
});

const SLIDE = (): Obj[] => [kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")];
const OPACITY_KEYS = (): Obj[] => [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity")];
const FADE = (): Obj => ({ type: "fade", duration: 0.5 });

function canon(keyframes: Obj[], clipOverrides: Obj = {}, rootOverrides: Obj = {}): VideoProject {
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [],
    tracks: [{
      id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [{
        id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
        speed: 1, volume: 1,
        keyframes,
        ...clipOverrides,
      }],
    }],
    ...rootOverrides,
  } as unknown as VideoProject;
}

/** FADE だけ(trans.fade を要求する project) */
const fadeProject = (): VideoProject => canon([], { transition: FADE() });

/** key.opacity・key.transform・geom.crop・geom.flip・look.lut33・trans.fade を要求する project */
const allFeatures = () =>
  canon(
    [...OPACITY_KEYS(), ...SLIDE()],
    { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true, transition: FADE() },
    { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } },
  );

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

describe("export negotiation for trans.fade (TF-B-28〜32)", () => {
  it("TF-B-28 trans.fade を持たないネイティブでは事前に拒否", async () => {
    const h = createHarness(SIX);
    await expectUnsupported(h.run(fadeProject()), ["trans.fade"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("TF-B-29 capabilities が無いネイティブでも同じ(複数不足は昇順)", async () => {
    const h = createHarness();
    await expectUnsupported(h.run(fadeProject()), ["trans.fade"]);
    await expectUnsupported(h.run(canon([...OPACITY_KEYS(), ...SLIDE()], { transition: FADE() })), [
      "key.opacity", "key.transform", "trans.fade",
    ]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("TF-B-30 omit で続行すると切替無しのプランが送られる", async () => {
    const h = createHarness(SIX);
    await expectUnsupported(h.run(fadeProject()), ["trans.fade"]);
    await expect(h.run(fadeProject(), { omit: ["trans.fade"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(1);
    expect(sent).not.toHaveProperty("requires");
    for (const segment of sent.videoLayers[0].segments) expect(segment).not.toHaveProperty("transitionIn");

    await expect(h.run(canon(SLIDE(), { transition: FADE() }), { omit: ["trans.fade"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(2);
    const partial = JSON.parse(h.exportCalls[1]!.planJson);
    expect(partial.requires).toStrictEqual(["key.transform"]);
    for (const segment of partial.videoLayers[0].segments) expect(segment).not.toHaveProperty("transitionIn");
  });

  it("TF-B-31 対応ネイティブにはバイト単位でそのまま送る", async () => {
    const plan = buildRenderPlan(fadeProject(), settings);
    expect(plan.requires, "前提: builder は trans.fade を要求する").toStrictEqual(["trans.fade"]);
    const h = createHarness(SEVEN);
    await expect(h.run(fadeProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(fadeProject(), settings)));
  });

  it("TF-B-32 複数不足は昇順で全部報告し、omit は指定した分だけ効く", async () => {
    const h = createHarness(["geom.crop", "geom.flip"]);
    await expectUnsupported(h.run(allFeatures()), ["key.opacity", "key.transform", "look.lut33", "trans.fade"]);
    await expectUnsupported(h.run(allFeatures(), { omit: ["look.lut33"] }), ["key.opacity", "key.transform", "trans.fade"]);
    h.expectUntouched();
  });
});
