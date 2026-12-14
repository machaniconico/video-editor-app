/**
 * audio.duck(Track 1B-2)R3 受け入れテスト(凍結対象): 書き出しの機能交渉と、発話解析の前段(runner)。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §5.3・§7・§11.1 のファイル C(AD-J-35〜42)。
 * 偽のネイティブと偽の readWaveform を使うので、これは交渉・配線ロジックの証拠であり、音声処理の証拠には数えない。
 *
 * ハーネスは export-negotiation-audio-fx.test.ts と同じ作り(そのファイルは凍結済みなので import せず写した)に、
 * planDuckSources(render-plan の本物)と偽の readWaveform を deps に足したもの。
 * 実装前は runner が deps.planDuckSources / readWaveform を使わないため、AD-J-35 / 38 / 41 / 42 が RED になる。
 * AD-J-36 / 37 / 39 / 40 の一部は既存挙動の PIN(実装前から通る)を含む。
 */
import { describe, expect, it } from "vitest";
import { detectSpeechIntervals } from "../lib/audio-pro";
import type { AudioWaveform } from "../lib/audio-waveform";
import type { VideoProject } from "../lib/editor-context";
import type { ExportProgress, ExportSettings } from "../lib/export-service";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";
import * as renderPlanIndex from "../lib/render-plan";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

type Obj = Record<string, unknown>;
type BuildFn = (...args: any[]) => any;

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const THIRTEEN = [
  "audio.eq", "audio.fade", "fx.chroma", "geom.crop", "geom.flip", "key.opacity", "key.transform", "layer.multi", "look.lut33",
  "overlay.sticker", "time.freeze", "trans.fade", "trans.motion",
];
const FOURTEEN = ["audio.duck", ...THIRTEEN];
const VOICE_URI = "file:///voice.mp4";
const BED_URI = "file:///bed.m4a";
const EQ = { lowDb: -4, midDb: 4, highDb: 2 };
const ANALYZING = "音声を解析中…";

const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: VOICE_URI, name: id, duration: 6, trimStart: 0, trimEnd: 6, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const projectOf = (tracks: Obj[]): VideoProject =>
  ({
    id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], tracks,
  }) as unknown as VideoProject;
const track = (type: string, id: string, clips: Obj[]): Obj => ({
  id, type, label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips,
});
/** P_duck: 映像トラック [VOICE] + bgm トラック [BED(autoDuck)] */
const duckProject = (bedOver: Obj = {}, voiceOver: Obj = {}): VideoProject => projectOf([
  track("video", "v1", [clip("v1", voiceOver)]),
  track("bgm", "b1", [clip("b1", { sourceUri: BED_URI, autoDuck: true, autoDuckAmount: 50, ...bedOver })]),
]);
/** P_plain: autoDuck を除いた同じプロジェクト */
const plainProject = (bedOver: Obj = {}): VideoProject => duckProject({ autoDuck: undefined, autoDuckAmount: undefined, ...bedOver });

/** duration 秒を count 個のバケットに分けた波形。loud の区間だけ 0.5 */
function waveform(duration: number, count: number, loud: { start: number; end: number }[]): AudioWaveform {
  const peaks: number[] = [];
  for (let i = 0; i < count; i++) {
    const mid = ((i + 0.5) / count) * duration;
    peaks.push(loud.some((l) => mid >= l.start && mid < l.end) ? 0.5 : 0);
  }
  return { duration, peaks };
}
const LOUD = waveform(6, 120, [{ start: 1, end: 2.5 }, { start: 4, end: 5 }]);
const SILENT = waveform(6, 120, []);
/** 偽波形から期待される発話区間(§5.2: gain 1・speed 1・sourceIn 0 では detectSpeechIntervals の結果そのもの) */
const EXPECTED_SPEECH = detectSpeechIntervals(LOUD, { range: { start: 0, end: 6 } });

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface HarnessOptions {
  capabilities?: string[];
  /** false なら deps.planDuckSources を渡さない */
  planDuckSources?: boolean;
  /** false なら deps.readWaveform を渡さない */
  readWaveform?: boolean;
  reader?: (uri: string) => Promise<AudioWaveform | null>;
  /** 偽の buildPlan。real は本物の builder */
  buildPlan?: (real: BuildFn, args: unknown[], index: number) => unknown;
  reverse?: boolean;
}

function planDuckSourcesImpl(): BuildFn {
  const fn = (renderPlanIndex as unknown as Record<string, unknown>).planDuckSources;
  expect(typeof fn, "lib/render-plan/index.ts は関数 planDuckSources を再 export すること").toBe("function");
  return fn as BuildFn;
}

function createHarness(options: HarnessOptions = {}) {
  const { capabilities, reverse = false } = options;
  const events: string[] = [];
  const exportCalls: { planJson: string; outputUri: string }[] = [];
  const buildCalls: unknown[][] = [];
  const duckSourceCalls: unknown[][] = [];
  const readCalls: string[] = [];
  const reverseCalls: { outputUri: string }[] = [];
  const permissionCalls: number[] = [];
  const outputUris: string[] = [];
  const deleted: string[] = [];
  const progress: ExportProgress[] = [];
  let listener: ((event: { jobId: string; progress: number }) => void) | undefined;
  let jobSeq = 0;
  let outSeq = 0;

  const native: Record<string, unknown> = {
    export(planJson: string, outputUri: string, jobId: string) {
      events.push("native.export");
      exportCalls.push({ planJson, outputUri });
      listener?.({ jobId, progress: 0.5 });
      return Promise.resolve({ uri: outputUri, durationSec: 3 });
    },
    cancel: () => Promise.resolve(),
    addListener: (_name: string, fn: (event: { jobId: string; progress: number }) => void) => {
      listener = fn;
      return { remove() {} };
    },
  };
  if (capabilities) native.capabilities = capabilities;
  if (reverse) {
    native.reverseVersion = 1;
    native.renderReverse = (_uri: string, inUs: number, outUs: number, outputUri: string) => {
      events.push("renderReverse");
      reverseCalls.push({ outputUri });
      return Promise.resolve({ uri: outputUri, durationSec: (outUs - inUs) / 1_000_000, frameCount: 10 });
    };
  }

  const real = buildRenderPlan as unknown as BuildFn;
  const deps: Record<string, unknown> = {
    native,
    buildPlan: (...args: unknown[]) => {
      events.push("buildPlan");
      const index = buildCalls.length;
      buildCalls.push(args);
      return options.buildPlan ? options.buildPlan(real, args, index) : real(...args);
    },
    requestSavePermission() {
      events.push("requestSavePermission");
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
    deleteFile(uri: string) {
      deleted.push(uri);
      return Promise.resolve();
    },
    saveToLibrary: () => Promise.resolve("asset://saved/1"),
  };
  if (options.planDuckSources !== false) {
    deps.planDuckSources = (...args: unknown[]) => {
      events.push("planDuckSources");
      duckSourceCalls.push(args);
      return planDuckSourcesImpl()(...args);
    };
  }
  if (options.readWaveform !== false) {
    deps.readWaveform = (uri: string) => {
      events.push(`readWaveform:${uri}`);
      readCalls.push(uri);
      return options.reader ? options.reader(uri) : Promise.resolve(LOUD);
    };
  }

  const runner = createExportRunner(deps as unknown as ExportDeps);
  const run = (project: VideoProject, opts?: { omit?: readonly string[] }) =>
    runner.run(project, settings, (p) => progress.push(p), opts);

  function expectUntouched() {
    expect(permissionCalls, "保存許可").toHaveLength(0);
    expect(readCalls, "readWaveform").toHaveLength(0);
    expect(exportCalls, "export").toHaveLength(0);
    expect(outputUris, "outputUri").toHaveLength(0);
  }
  const sentPlan = (index = 0) => JSON.parse(exportCalls[index]!.planJson);
  return {
    run, runner, events, exportCalls, buildCalls, duckSourceCalls, readCalls, reverseCalls, outputUris, deleted, progress, expectUntouched, sentPlan,
  };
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

const hasDuckVocabulary = (plan: unknown) => /"duck"|audio\.duck/.test(JSON.stringify(plan));

describe("export negotiation and speech analysis for audio.duck (AD-J-35〜42)", () => {
  it("AD-J-35 正常系: buildPlan → planDuckSources → 保存許可 → readWaveform → buildPlan(duck.speech) → export、解析の進捗は 1 回", async () => {
    expect(EXPECTED_SPEECH.length, "前提: 偽波形から 2 区間が検出される").toBe(2);
    const project = duckProject();
    expect(buildRenderPlan(project, settings).requires, "前提: 素の builder は duck を出さない").toBeUndefined();
    expect(buildRenderPlan(project, settings, { duck: { speech: EXPECTED_SPEECH } } as never).requires, "前提: builder は duck を出せる")
      .toStrictEqual(["audio.duck"]);

    const h = createHarness({ capabilities: FOURTEEN });
    await expect(h.run(project)).resolves.toBe("asset://saved/1");
    const relevant = h.events.filter((e) => ["buildPlan", "planDuckSources", "requestSavePermission", "native.export"].includes(e) || e.startsWith("readWaveform:"));
    expect(relevant).toStrictEqual(["buildPlan", "planDuckSources", "requestSavePermission", `readWaveform:${VOICE_URI}`, "buildPlan", "native.export"]);

    expect(h.buildCalls).toHaveLength(2);
    const lastOptions = h.buildCalls[1]![2] as { duck?: { speech?: unknown } } | undefined;
    expect(lastOptions?.duck?.speech, "最後の buildPlan のオプションに duck.speech").toStrictEqual(EXPECTED_SPEECH);
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings, { duck: { speech: EXPECTED_SPEECH } } as never)));
    expect(h.sentPlan().requires).toStrictEqual(["audio.duck"]);

    // 解析の進捗は最初の encoding 進捗より前に 1 回
    const analyzing = h.progress.filter((p) => p.message === ANALYZING);
    expect(analyzing).toHaveLength(1);
    expect(analyzing[0]!.phase).toBe("preparing");
    const analyzingAt = h.progress.findIndex((p) => p.message === ANALYZING);
    const encodingAt = h.progress.findIndex((p) => p.phase === "encoding");
    expect(encodingAt, "前提: encoding 進捗が出る").toBeGreaterThan(-1);
    expect(analyzingAt).toBeLessThan(encodingAt);
  });

  it("AD-J-36 ダッキング無し(回帰): readWaveform 0 回、buildPlan 1 回、プランは変更前とバイト一致、解析の進捗なし", async () => {
    const project = plainProject();
    const h = createHarness({ capabilities: FOURTEEN });
    await expect(h.run(project)).resolves.toBe("asset://saved/1");
    expect(h.readCalls).toHaveLength(0);
    expect(h.buildCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings)));
    expect(h.progress.some((p) => p.message === ANALYZING)).toBe(false);
    // autoDuck を持つ P_duck でも、発話元が無ければ(映像トラックが無音等ではなく、全クリップが ducking 側のとき)再ビルドしない
    const onlyDucking = projectOf([track("bgm", "b1", [clip("b1", { sourceUri: BED_URI, autoDuck: true })]), track("video", "v1", [clip("v1", { volume: 0 })])]);
    const h2 = createHarness({ capabilities: FOURTEEN });
    await expect(h2.run(onlyDucking)).resolves.toBe("asset://saved/1");
    expect(h2.readCalls, "gain 0 の映像音声は発話元にならない").toHaveLength(0);
    expect(h2.buildCalls).toHaveLength(1);
  });

  it("AD-J-37 発話なし: 無音の波形では buildPlan は 1 回だけ、送信プランに duck も audio.duck も無く、書き出しは成功", async () => {
    const project = duckProject();
    const h = createHarness({ capabilities: FOURTEEN, reader: () => Promise.resolve(SILENT) });
    await expect(h.run(project)).resolves.toBe("asset://saved/1");
    expect(h.readCalls).toStrictEqual([VOICE_URI]);
    expect(h.buildCalls, "再ビルドしない").toHaveLength(1);
    expect(h.exportCalls).toHaveLength(1);
    expect(hasDuckVocabulary(h.sentPlan())).toBe(false);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings)));
  });

  it("AD-J-38 旧ネイティブ(THIRTEEN): ExportUnsupportedError([audio.duck])、何も呼ばれず、EQ も無ければ昇順で 2 件", async () => {
    const h = createHarness({ capabilities: THIRTEEN });
    await expectUnsupported(h.run(duckProject()), ["audio.duck"]);
    h.expectUntouched();
    expect(h.runner.isRunning()).toBe(false);

    const eqProject = duckProject({ audioEq: EQ });
    expect(buildRenderPlan(eqProject, settings).requires, "前提: EQ だけで audio.eq を要求").toStrictEqual(["audio.eq"]);
    const noEq = createHarness({ capabilities: THIRTEEN.filter((name) => name !== "audio.eq") });
    await expectUnsupported(noEq.run(eqProject), ["audio.duck", "audio.eq"]);
    noEq.expectUntouched();
    expect(noEq.runner.isRunning()).toBe(false);

    // capabilities の無いネイティブ(空扱い)でも昇順・重複なし
    const none = createHarness();
    await expectUnsupported(none.run(eqProject), ["audio.duck", "audio.eq"]);
    none.expectUntouched();
  });

  it("AD-J-39 omit で続行(THIRTEEN): 成功し、readWaveform 0 回、送信プランは omit 付きビルドとバイト一致", async () => {
    const project = duckProject();
    const h = createHarness({ capabilities: THIRTEEN });
    await expectUnsupported(h.run(project), ["audio.duck"]);
    await expect(h.run(project, { omit: ["audio.duck"] })).resolves.toBe("asset://saved/1");
    expect(h.readCalls).toHaveLength(0);
    expect(h.exportCalls).toHaveLength(1);
    expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings, { omit: ["audio.duck"] })));
    expect(hasDuckVocabulary(h.sentPlan())).toBe(false);
  });

  it("AD-J-40 deps 欠落: planDuckSources が無い / readWaveform が無いハーネスでも例外なく、buildPlan 1 回、送信プランに duck 無し", async () => {
    const project = duckProject();
    for (const harness of [{ planDuckSources: false }, { readWaveform: false }, { planDuckSources: false, readWaveform: false }]) {
      const h = createHarness({ capabilities: FOURTEEN, ...harness });
      await expect(h.run(project), JSON.stringify(harness)).resolves.toBe("asset://saved/1");
      expect(h.buildCalls, JSON.stringify(harness)).toHaveLength(1);
      expect(h.readCalls, JSON.stringify(harness)).toHaveLength(0);
      expect(hasDuckVocabulary(h.sentPlan()), JSON.stringify(harness)).toBe(false);
      expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings)));
    }
    // deps が無ければ旧ネイティブでも交渉に載らない(発話元を調べられないので従来どおり)
    const legacy = createHarness({ capabilities: THIRTEEN, planDuckSources: false });
    await expect(legacy.run(project)).resolves.toBe("asset://saved/1");
  });

  it("AD-J-41 逆再生との順序: renderReverse が readWaveform より前、readWaveform は派生 uri、最後の buildPlan に derived と duck の両方", async () => {
    const project = duckProject({}, { isReversed: true });
    const h = createHarness({ capabilities: FOURTEEN, reverse: true });
    await expect(h.run(project)).resolves.toBe("asset://saved/1");

    expect(h.reverseCalls).toHaveLength(1);
    const derivedUri = h.reverseCalls[0]!.outputUri;
    expect(h.readCalls, "readWaveform の引数は派生 uri").toStrictEqual([derivedUri]);
    expect(h.events.indexOf("renderReverse")).toBeGreaterThan(-1);
    expect(h.events.indexOf("renderReverse"), "renderReverse の解決が readWaveform より前").toBeLessThan(h.events.indexOf(`readWaveform:${derivedUri}`));
    expect(h.events.indexOf("requestSavePermission")).toBeLessThan(h.events.indexOf(`readWaveform:${derivedUri}`));

    const last = h.buildCalls[h.buildCalls.length - 1]![2] as { derived?: unknown; duck?: { speech?: unknown } } | undefined;
    expect(typeof last?.derived, "最後の buildPlan のオプションに derived").toBe("function");
    expect(last?.duck?.speech, "最後の buildPlan のオプションに duck").toStrictEqual(EXPECTED_SPEECH);

    const sent = h.sentPlan();
    const bgm = sent.audioLayers.find((l: any) => l.kind === "bgm");
    expect(bgm.segments[0].duck, "送信プランの BED に duck").toBeDefined();
    expect(sent.requires).toStrictEqual(["audio.duck"]);
    // 発話元は派生ファイルの音声
    expect(JSON.stringify(sent.audioLayers.find((l: any) => l.kind === "clip"))).toContain(derivedUri);
    // 派生ファイルは書き出しの後に削除される
    expect(h.deleted).toContain(derivedUri);
  });

  describe("AD-J-42 中断・失敗・防御", () => {
    it("(a) readWaveform が未解決のあいだに cancel() → E_CANCELLED、export 未呼び出し、出力と派生ファイルは削除", async () => {
      const gate = deferred<AudioWaveform | null>();
      const h = createHarness({ capabilities: FOURTEEN, reverse: true, reader: () => gate.promise });
      const running = h.run(duckProject({}, { isReversed: true }));
      const outcome = running.then(() => undefined, (error: unknown) => error);
      await until(() => h.readCalls.length === 1, "readWaveform の呼び出し");
      expect(h.runner.cancel(), "解析中でも cancel() は受け付ける").toBe(true);
      gate.resolve(LOUD);
      const error = await outcome;
      expect(error).toBeInstanceOf(ExportError);
      expect((error as ExportError).code).toBe("E_CANCELLED");
      expect(h.exportCalls, "export 未呼び出し").toHaveLength(0);
      expect(h.outputUris.length, "前提: 出力 uri は作られていた").toBeGreaterThan(0);
      expect(h.reverseCalls).toHaveLength(1);
      expect([...h.deleted].sort(), "出力と派生ファイルはすべて削除").toStrictEqual([...h.outputUris].sort());
      expect(h.runner.isRunning()).toBe(false);
    });

    it("(b) readWaveform が reject → 書き出しは成功し、送信プランは duck 無し", async () => {
      const project = duckProject();
      const h = createHarness({ capabilities: FOURTEEN, reader: () => Promise.reject(new Error("unreadable")) });
      await expect(h.run(project)).resolves.toBe("asset://saved/1");
      expect(h.readCalls).toStrictEqual([VOICE_URI]);
      expect(hasDuckVocabulary(h.sentPlan())).toBe(false);
      expect(h.exportCalls[0]!.planJson).toBe(JSON.stringify(buildRenderPlan(project, settings)));
    });

    it("(c) 再ビルドが PlanError(DUCK_LIMIT) → そのエラーで失敗し、export 未呼び出し", async () => {
      const limit = new PlanError("DUCK_LIMIT" as never);
      const h = createHarness({
        capabilities: FOURTEEN,
        buildPlan: (real, args) => {
          if ((args[2] as { duck?: unknown } | undefined)?.duck) throw limit;
          return real(...args);
        },
      });
      await expect(h.run(duckProject())).rejects.toBe(limit);
      expect(h.exportCalls).toHaveLength(0);
      expect(h.runner.isRunning()).toBe(false);
      expect([...h.deleted].sort(), "作った出力は削除").toStrictEqual([...h.outputUris].sort());
    });

    it("(d) 再ビルドだけ未対応機能を返す偽 buildPlan → ExportUnsupportedError、export 未呼び出し", async () => {
      const h = createHarness({
        capabilities: FOURTEEN,
        buildPlan: (real, args) => {
          const plan = real(...args);
          if ((args[2] as { duck?: unknown } | undefined)?.duck) return { ...plan, version: 2, requires: ["zzz.future"] };
          return plan;
        },
      });
      await expectUnsupported(h.run(duckProject()), ["zzz.future"]);
      expect(h.exportCalls).toHaveLength(0);
      expect(h.buildCalls, "再ビルドまで進んだ").toHaveLength(2);
      expect(h.runner.isRunning()).toBe(false);
    });

    it("(e) planDuckSources に渡る引数列が直前の buildPlan と同じ(オプション無しなら 2 引数)", async () => {
      const project = duckProject();
      const plain = createHarness({ capabilities: FOURTEEN });
      await expect(plain.run(project)).resolves.toBe("asset://saved/1");
      expect(plain.duckSourceCalls).toHaveLength(1);
      expect(plain.duckSourceCalls[0]!.length, "オプション無しなら 2 引数").toBe(2);
      expect(plain.duckSourceCalls[0]![0]).toBe(plain.buildCalls[0]![0]);
      expect(plain.duckSourceCalls[0]![1]).toBe(plain.buildCalls[0]![1]);

      const withOmit = createHarness({ capabilities: FOURTEEN });
      await expect(withOmit.run(duckProject({ audioEq: EQ }), { omit: ["audio.fade"] })).resolves.toBe("asset://saved/1");
      expect(withOmit.duckSourceCalls).toHaveLength(1);
      const sourceArgs = withOmit.duckSourceCalls[0]!;
      const buildArgs = withOmit.buildCalls[0]!;
      expect(sourceArgs.length).toBe(3);
      expect(sourceArgs[0]).toBe(buildArgs[0]);
      expect(sourceArgs[1]).toBe(buildArgs[1]);
      expect(sourceArgs[2]).toStrictEqual({ omit: ["audio.fade"] });
      expect(sourceArgs[2]).toStrictEqual(buildArgs[2]);
      // omit が最後のオプションに残ったまま duck が足される
      const last = withOmit.buildCalls[withOmit.buildCalls.length - 1]![2] as { omit?: unknown; duck?: unknown };
      expect(last.omit).toStrictEqual(["audio.fade"]);
      expect(last.duck).toBeDefined();

      // 逆再生の再ビルドを経た場合は、最後に成功した buildPlan(derived 付き)と同じ引数列
      const reversed = createHarness({ capabilities: FOURTEEN, reverse: true });
      await expect(reversed.run(duckProject({}, { isReversed: true }))).resolves.toBe("asset://saved/1");
      expect(reversed.duckSourceCalls).toHaveLength(1);
      const derivedArgs = reversed.duckSourceCalls[0]!;
      const successfulBuild = reversed.buildCalls[1]!;
      expect(derivedArgs.length).toBe(successfulBuild.length);
      expect(derivedArgs[0]).toBe(successfulBuild[0]);
      expect(derivedArgs[1]).toBe(successfulBuild[1]);
      expect(Object.keys(derivedArgs[2] as Obj)).toStrictEqual(Object.keys(successfulBuild[2] as Obj));
      expect((derivedArgs[2] as Obj).derived).toBe((successfulBuild[2] as Obj).derived);
    });
  });
});
