/**
 * G004 不透明度キーフレーム R3 受け入れテスト(凍結対象): 書き出しの機能交渉。
 * 正本は SPEC `.omc/plans/keyframe-opacity-preview-spec.md` §3.5 と §10.1(KO-NG-01〜05)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-look.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が key.opacity を出さないため RED になる。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";

type NativeResult = { uri: string; durationSec: number };

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const THREE = ["geom.crop", "geom.flip", "look.lut33"];
const FOUR = ["geom.crop", "geom.flip", "key.opacity", "look.lut33"];

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

function canon(clipOverrides: Record<string, unknown> = {}, rootOverrides: Record<string, unknown> = {}): VideoProject {
  return {
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [],
    tracks: [{
      id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [{
        id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
        speed: 1, volume: 1,
        keyframes: [
          { id: "kf_0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
          { id: "kf_1", time: 1, property: "opacity", value: 100, easing: "ease-out" },
        ],
        ...clipOverrides,
      }],
    }],
    ...rootOverrides,
  } as unknown as VideoProject;
}

/** KO-BLD-04 の project(4 機能すべてを要求する) */
const allFeatures = () =>
  canon(
    { crop: { top: 10, right: 0, bottom: 0, left: 0 }, isFlippedH: true },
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

describe("export negotiation for key.opacity (KO-NG)", () => {
  it("KO-NG-01 key.opacity を持たないネイティブでは事前に拒否", async () => {
    const h = createHarness(THREE);
    await expectUnsupported(h.run(canon()), ["key.opacity"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("KO-NG-02 capabilities が無いネイティブでも同じ", async () => {
    const h = createHarness();
    await expectUnsupported(h.run(canon()), ["key.opacity"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("KO-NG-03 omit で続行するとフェード無しの v1 プランが送られる", async () => {
    const h = createHarness(THREE);
    await expectUnsupported(h.run(canon()), ["key.opacity"]);
    await expect(h.run(canon(), { omit: ["key.opacity"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(1);
    expect(sent).not.toHaveProperty("requires");
    for (const segment of sent.videoLayers[0].segments) expect(segment).not.toHaveProperty("keyframes");
  });

  it("KO-NG-04 対応ネイティブにはバイト単位でそのまま送る", async () => {
    const plan = buildRenderPlan(canon(), settings);
    expect(plan.requires, "前提: builder は key.opacity を要求する").toStrictEqual(["key.opacity"]);
    const h = createHarness(FOUR);
    await expect(h.run(canon())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(plan));
  });

  it("KO-NG-05 複数不足は昇順で全部報告し、omit は指定した分だけ効く", async () => {
    const h = createHarness(["geom.crop", "geom.flip"]);
    await expectUnsupported(h.run(allFeatures()), ["key.opacity", "look.lut33"]);
    await expectUnsupported(h.run(allFeatures(), { omit: ["look.lut33"] }), ["key.opacity"]);
    h.expectUntouched();
  });
});
