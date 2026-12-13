/**
 * audio.eq / audio.fade(1B)R3 受け入れテスト(凍結対象): 書き出しの機能交渉。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-fx-spec.md` §6.3・§10.2 のファイル B(AF-B-36〜39)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、音声処理の証拠には数えない。
 *
 * ハーネスは export-negotiation-trans-motion.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 実装前は builder が audio.* を出さないため RED になる。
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
const NINE = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const ELEVEN = ["audio.eq", "audio.fade", ...NINE];
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };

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

const bothProject = () => toneProject({ audioEq: VOICE, audioFadeIn: 1, audioFadeOut: 1 });
const eqProject = () => toneProject({ audioEq: VOICE });
const eqAndOpacityProject = () => toneProject({ audioEq: VOICE, keyframes: OPACITY_KEYS() });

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

describe("export negotiation for audio.eq / audio.fade (AF-B-36〜39)", () => {
  it("AF-B-36 音声機能を持たないネイティブでは事前に拒否", async () => {
    const plan = buildRenderPlan(bothProject(), settings);
    expect(plan.requires, "前提: builder は両方を要求する").toStrictEqual(["audio.eq", "audio.fade"]);
    const h = createHarness(NINE);
    await expectUnsupported(h.run(bothProject()), ["audio.eq", "audio.fade"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("AF-B-37 片方だけ不足なら不足分だけ、capabilities が無いネイティブでは昇順で全部", async () => {
    const half = createHarness([...NINE, "audio.fade"]);
    await expectUnsupported(half.run(bothProject()), ["audio.eq"]);
    half.expectUntouched();
    expect(half.runner.isRunning()).toBe(false);

    const none = createHarness();
    await expectUnsupported(none.run(eqAndOpacityProject()), ["audio.eq", "key.opacity"]);
    none.expectUntouched();
    expect(none.runner.isRunning()).toBe(false);
  });

  it("AF-B-38 omit で続行すると効果の無いプランが送られ、残した機能は残る", async () => {
    const h = createHarness(NINE);
    await expectUnsupported(h.run(bothProject()), ["audio.eq", "audio.fade"]);
    await expect(h.run(bothProject(), { omit: ["audio.eq", "audio.fade"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    const sent = JSON.parse(h.exportCalls[0]!.planJson);
    expect(sent.version).toBe(1);
    expect(sent).not.toHaveProperty("requires");
    for (const layer of sent.audioLayers as { segments: Obj[] }[]) {
      for (const segment of layer.segments) {
        expect(segment).not.toHaveProperty("eq");
        expect(segment).not.toHaveProperty("fade");
      }
    }
    expect(sent.audioLayers.length, "音声そのものは残る").toBeGreaterThan(0);

    // フェードだけ対応のネイティブ: EQ だけ除いて続行
    const fadeOnly = createHarness([...NINE, "audio.fade"]);
    await expect(fadeOnly.run(bothProject(), { omit: ["audio.eq"] })).resolves.toBe("asset://saved/1");
    expect(fadeOnly.exportCalls).toHaveLength(1);
    const partial = JSON.parse(fadeOnly.exportCalls[0]!.planJson);
    expect(partial.requires).toStrictEqual(["audio.fade"]);
    const segment = partial.audioLayers[0].segments[0] as Obj;
    expect(segment).not.toHaveProperty("eq");
    expect(segment.fade).toStrictEqual({ start: 0, end: 4, inSec: 1, outSec: 1 });
  });

  it("AF-B-39 対応ネイティブにはバイト単位でそのまま送る", async () => {
    const plan = buildRenderPlan(bothProject(), settings);
    expect(plan.requires, "前提: builder は両方を要求する").toStrictEqual(["audio.eq", "audio.fade"]);
    const h = createHarness(ELEVEN);
    await expect(h.run(bothProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(bothProject(), settings)));

    // EQ だけのプロジェクトも同じ(EQ だけ対応のネイティブでは通り、フェードだけの構成を要求しない)
    const eqOnly = createHarness([...NINE, "audio.eq"]);
    await expect(eqOnly.run(eqProject())).resolves.toBe("asset://saved/1");
    expect(eqOnly.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(eqProject(), settings)));
  });
});
