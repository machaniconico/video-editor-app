/**
 * fx.mask R3 受け入れテスト(凍結対象): 書き出しの機能交渉・書き出し画面の表記。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §8・§10.2(MK-J-40〜42・MK-J-50)。
 * 偽のネイティブを使うので、これは交渉ロジックの証拠であり、マスク描画の証拠には数えない。
 *
 * ハーネスは export-negotiation-blend.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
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
/** BASE の 15 名(fx.mask が無い) */
const FIFTEEN = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi",
  "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
/** 16 名(fx.mask は index 5) */
const SIXTEEN = [...FIFTEEN.slice(0, 5), "fx.mask", ...FIFTEEN.slice(5)];

const mask = (o: Obj = {}, id = "mask_1"): Obj => ({
  id, shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false, ...o,
});
const clipOf = (id: string, uri: string, o: Obj = {}): Obj => ({
  id, sourceUri: uri, name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const maskedProject = (): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [],
    tracks: [{
      id: "v1", type: "video", label: "v1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
      clips: [clipOf("c1", "file:///tone.mp4", { masks: [mask()] })],
    }],
  }) as unknown as VideoProject;

function createHarness(capabilities: string[]) {
  const exportCalls: { planJson: string; outputUri: string }[] = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;

  const native = {
    capabilities,
    export(planJson: string, outputUri: string): Promise<NativeResult> {
      exportCalls.push({ planJson, outputUri });
      return Promise.resolve({ uri: outputUri, durationSec: 4 });
    },
    cancel: () => Promise.resolve(),
    addListener: () => ({ remove() {} }),
  } as unknown as NativeExportModule & { capabilities?: unknown };

  const deps: ExportDeps = {
    native,
    buildPlan: (project, s, opts) => buildRenderPlan(project, s, opts),
    requestSavePermission() {
      permissionCalls.push(1);
      return Promise.resolve(true);
    },
    newJobId: () => `job-${++jobSeq}`,
    newOutputUri: () => `file:///cache/export_${++outSeq}.mp4`,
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

describe("export negotiation for fx.mask (MK-J-40〜42)", () => {
  it("MK-J-40 15 名のネイティブでは書き出し前に拒否され、missing は [fx.mask]", async () => {
    const h = createHarness(FIFTEEN);
    await expectUnsupported(h.run(maskedProject()), ["fx.mask"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);
  });

  it("MK-J-41 16 名のネイティブでは実行され、planJson がプランと deep-equal", async () => {
    const plan = buildRenderPlan(maskedProject(), settings);
    expect(plan.requires, "前提: builder は fx.mask を要求する").toStrictEqual(["fx.mask"]);
    const h = createHarness(SIXTEEN);
    await expect(h.run(maskedProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(JSON.parse(h.exportCalls[0]!.planJson)).toStrictEqual(JSON.parse(JSON.stringify(plan)));
    expect(JSON.parse(h.exportCalls[0]!.planJson).videoLayers[0].segments[0].masks).toHaveLength(1);
  });

  it("MK-J-42 15 名のネイティブで omit:[fx.mask] を付けて再実行すると実行され、planJson に masks が無い", async () => {
    const h = createHarness(FIFTEEN);
    await expectUnsupported(h.run(maskedProject()), ["fx.mask"]);
    h.expectUntouched();
    await expect(h.run(maskedProject(), { omit: ["fx.mask"] })).resolves.toBe("asset://saved/1");
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).not.toContain('"masks"');
    expect(h.exportCalls[0]!.planJson).not.toContain("fx.mask");
    expect(JSON.parse(h.exportCalls[0]!.planJson).version).toBe(1);
  });
});

describe("書き出し画面の表記 (MK-J-50)", () => {
  it('MK-J-50 app/export.tsx の FEATURE_LABELS に "fx.mask": "マスク" がある', () => {
    const source = readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");
    expect(source).toMatch(/"fx\.mask":\s*"マスク"/);
    expect(source.split('"fx.mask": "マスク"').length - 1, "ラベルはちょうど 1 つ").toBe(1);
    // 昇順(fx.chroma の次)
    expect(source.indexOf('"fx.mask":')).toBeGreaterThan(source.indexOf('"fx.chroma":'));
  });
});
