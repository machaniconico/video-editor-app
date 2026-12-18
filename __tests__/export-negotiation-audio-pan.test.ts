/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): 書き出しの機能交渉。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§2.4・§2.6 と §5.1 のファイル export-negotiation-audio-pan(AP-J-41〜43)。
 * 偽のネイティブを使うので、これは交渉・配線ロジックの証拠であり、音声処理の証拠には数えない。
 *
 * ハーネスは export-negotiation-audio-fx.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)。
 * 旧ネイティブは capabilities に audio.pan が無い(既存規則で E_PLAN_VERSION になる)ネイティブで、
 * JS 側は ExportUnsupportedError(["audio.pan"]) を投げ、omit で続行できる。
 * 実装前は builder が pan を出さないので、AP-J-41 / 42 が RED になる。AP-J-43 の「omit 付きビルドとのバイト一致」は PIN を含む。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import { buildRenderPlan } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type NativeResult = { uri: string; durationSec: number };

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const NINE = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"];
const ELEVEN = ["audio.eq", "audio.fade", ...NINE];
const WITH_PAN = ["audio.eq", "audio.fade", "audio.pan", ...NINE];
const VOICE = { lowDb: -4, midDb: 4, highDb: 2 };

const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: "file:///tone.mp4", name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (type: string, id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type, label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips, ...o,
});
const projectOf = (tracks: Obj[]): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
  }) as unknown as VideoProject;

/** 映像 v1(TONE)+ bgm b1(BED)。b1 に pan を付ける */
const panProject = (pan: unknown = -0.5, bedOver: Obj = {}): VideoProject =>
  projectOf([
    track("video", "v1", [clip("c1")]),
    track("bgm", "b1", [clip("b1", { sourceUri: "file:///bed.m4a", ...bedOver })], pan === null ? {} : { pan }),
  ]);
/** pan を除いた同じプロジェクト */
const plainProject = (bedOver: Obj = {}): VideoProject => panProject(null, bedOver);
const eqPanProject = (): VideoProject => panProject(0.4, { audioEq: VOICE });

/** buildPlan は本物の builder。native.export は直ちに成功させる(誤って先へ進んでもハングしない) */
function createHarness(capabilities?: string[]) {
  const exportCalls: { planJson: string; outputUri: string }[] = [];
  const permissionCalls: number[] = [];
  const outputUris: string[] = [];
  const saveCalls: string[] = [];
  const buildCalls: unknown[][] = [];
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
    buildPlan: (project, s, opts) => {
      buildCalls.push([project, s, opts]);
      return buildRenderPlan(project, s, opts);
    },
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
    expect(permissionCalls, "保存許可").toHaveLength(0);
    expect(exportCalls, "export").toHaveLength(0);
    expect(outputUris, "outputUri").toHaveLength(0);
    expect(saveCalls, "saveToLibrary").toHaveLength(0);
  }
  const sentPlan = (index = 0) => JSON.parse(exportCalls[index]!.planJson);
  return { run, runner, exportCalls, buildCalls, expectUntouched, sentPlan };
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

describe("export negotiation for audio.pan (AP-J-41〜43)", () => {
  it("AP-J-41 対応ネイティブ: 送信プランに pan と requires の audio.pan がある", async () => {
    const built = buildRenderPlan(panProject(), settings);
    expect(built.requires, "前提: builder は audio.pan を要求する").toStrictEqual(["audio.pan"]);

    const h = createHarness(WITH_PAN);
    await expect(h.run(panProject())).resolves.toBe("asset://saved/1");
    expect(h.exportCalls, "export は 1 回").toHaveLength(1);
    expect(h.buildCalls, "buildPlan は 1 回").toHaveLength(1);
    const sent = h.sentPlan();
    expect(sent.version).toBe(2);
    expect(sent.requires).toStrictEqual(["audio.pan"]);
    const bed = sent.audioLayers.find((l: any) => l.id === "b1");
    expect(bed.pan).toBe(-0.5);
    expect(Object.keys(bed)).toStrictEqual(["id", "kind", "segments", "pan"]);
    // 送信プランは builder の出力そのもの(バイト一致)
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(panProject(), settings)));

    // 他の音声機能と併用しても、要求は昇順で全部載る
    const both = createHarness(WITH_PAN);
    await expect(both.run(eqPanProject())).resolves.toBe("asset://saved/1");
    expect(both.sentPlan().requires).toStrictEqual(["audio.eq", "audio.pan"]);
    expect(both.sentPlan().audioLayers.find((l: any) => l.id === "b1").pan).toBe(0.4);

    // pan の無いプロジェクトは、pan 非対応のネイティブでもそのまま書き出せる(従来どおり)
    const old = createHarness(ELEVEN);
    await expect(old.run(plainProject())).resolves.toBe("asset://saved/1");
    expect(old.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(plainProject(), settings)));
    expect(old.sentPlan().requires).toBeUndefined();
  });

  it("AP-J-42 旧ネイティブ: ExportUnsupportedError([\"audio.pan\"])、export 未呼び出し", async () => {
    const old = createHarness(ELEVEN);
    await expectUnsupported(old.run(panProject()), ["audio.pan"]);
    old.expectUntouched();
    expect(old.runner.isRunning()).toBe(false);

    // capabilities の無いネイティブでは、要求された名前が昇順で全部
    const none = createHarness(undefined);
    await expectUnsupported(none.run(panProject()), ["audio.pan"]);
    none.expectUntouched();
    const noneBoth = createHarness(undefined);
    await expectUnsupported(noneBoth.run(eqPanProject()), ["audio.eq", "audio.pan"]);
    noneBoth.expectUntouched();

    // 片方だけ不足なら、不足分だけ
    const noPan = createHarness(ELEVEN);
    await expectUnsupported(noPan.run(eqPanProject()), ["audio.pan"]);
    noPan.expectUntouched();
    const noEq = createHarness(["audio.fade", "audio.pan", ...NINE]);
    await expectUnsupported(noEq.run(eqPanProject()), ["audio.eq"]);
    noEq.expectUntouched();

    // 保存許可の前に拒否される(例外のあとも再実行できる)
    const again = createHarness(ELEVEN);
    await expectUnsupported(again.run(panProject()), ["audio.pan"]);
    await expectUnsupported(again.run(panProject()), ["audio.pan"]);
    again.expectUntouched();
  });

  it("AP-J-43 omit で続行: 成功し、送信プランは omit 付きビルドとバイト一致", async () => {
    const omitted = JSON.stringify(buildRenderPlan(panProject(), settings, { omit: ["audio.pan"] }));
    expect(omitted, "前提: omit したプランに pan 語彙は無い").not.toMatch(/"pan"|audio\.pan/);
    expect(omitted, "前提: omit 付きは pan 無しビルドと同じ").toBe(JSON.stringify(buildRenderPlan(plainProject(), settings)));

    // 旧ネイティブでも omit: ["audio.pan"] で続行できる
    const old = createHarness(ELEVEN);
    await expect(old.run(panProject(), { omit: ["audio.pan"] })).resolves.toBe("asset://saved/1");
    expect(old.exportCalls, "export は 1 回").toHaveLength(1);
    expect(old.exportCalls[0]!.planJson).toBe(omitted);
    expect(old.sentPlan().requires).toBeUndefined();
    expect(old.buildCalls[0]![2]).toStrictEqual({ omit: ["audio.pan"] });

    // 新しいネイティブでも、omit を指定すれば pan は送られない
    const modern = createHarness(WITH_PAN);
    await expect(modern.run(panProject(), { omit: ["audio.pan"] })).resolves.toBe("asset://saved/1");
    expect(modern.exportCalls[0]!.planJson).toBe(omitted);

    // 他の機能と一緒に omit しても、pan だけが落ちる(EQ は残る)
    const withEq = createHarness(["audio.eq", ...NINE]);
    await expect(withEq.run(eqPanProject(), { omit: ["audio.pan"] })).resolves.toBe("asset://saved/1");
    expect(withEq.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(eqPanProject(), settings, { omit: ["audio.pan"] })));
    expect(withEq.sentPlan().requires).toStrictEqual(["audio.eq"]);

    // audio.eq だけの omit では pan は残り、旧ネイティブは拒否したまま
    const wrongOmit = createHarness(ELEVEN);
    await expectUnsupported(wrongOmit.run(eqPanProject(), { omit: ["audio.eq"] }), ["audio.pan"]);
    wrongOmit.expectUntouched();

    // capabilities が空のネイティブでも、pan を omit すれば version 1 のプランで続行できる
    const v2 = createHarness([]);
    await expect(v2.run(panProject(), { omit: ["audio.pan"] })).resolves.toBe("asset://saved/1");
    expect(v2.sentPlan().version).toBe(1);
  });
});
