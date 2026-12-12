/**
 * 逆再生書き出し(renderReverse)R3 受け入れテスト(凍結対象): ランナー(createExportRunner)の派生の要求発見・事前交渉・
 * 順次生成・進捗・取消・後始末。正本は SPEC `.omc/plans/render-plan-v2-reverse-spec.md` §7.1・§9.1 のファイル B(RV-B-28〜48)。
 * ハーネスは native-export-contract.test.ts を写した手書きの fake。実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 未実装の間は、逆再生の経路を通るテストが期待どおり失敗する(収集は落ちない)。
 * RV-B-32 / 36 は「逆再生の無い実行は変わらない」ことを確かめる PIN で、実装前から通ってよい。
 */
import { describe, expect, it } from "vitest";
import { PlanError } from "../lib/render-plan";
import { createExportRunner, ExportError, ExportUnsupportedError } from "../lib/export-runner";
import type { ExportDeps, NativeExportModule } from "../lib/export-runner";

// ---------------------------------------------------------------------------
// Hand-written fakes
// ---------------------------------------------------------------------------

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type NativeResult = { uri: string; durationSec: number };
type ReverseResult = { uri: string; durationSec: number; frameCount: number };
type ProgressEvent = { phase: string; progress: number; message?: string };
type Req = { uri: string; inUs: number; outUs: number };
type ReverseCall = { sourceUri: string; inUs: number; outUs: number; outputUri: string; jobId: string; d: Deferred<ReverseResult> };

const nativeError = (code?: string, message = `native ${code}`): Error => Object.assign(new Error(message), code ? { code } : {});
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(cond: () => boolean, what = "condition"): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

const SEVEN = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze", "trans.fade"];
const REQ: Req = { uri: "file:///clock.mp4", inUs: 2_000_000, outUs: 6_000_000 };
const REQ2: Req = { uri: "file:///other.mp4", inUs: 0, outUs: 1_000_000 };
const PLAN = { version: 1, marker: "plan-under-test", nested: { list: [1, 2, 3], text: "日本語" } } as never;

const project = { id: "project" } as never;
const settings = { quality: "high", fps: 30, codec: "h264" } as never;

const PlanErrorCtor = PlanError as unknown as new (code: string, missing?: unknown) => Error & { code: string };
const missingError = (requests: unknown): Error => new PlanErrorCtor("DERIVED_MISSING", requests);

interface HarnessOptions {
  /** 1 回目の buildPlan が DERIVED_MISSING で返す要求。空なら 1 回目から plan を返す(逆再生なし) */
  requests?: Req[];
  plan?: unknown;
  capabilities?: unknown;
  reverse?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  const requests = options.requests ?? [REQ];
  const log: string[] = [];
  let jobSeq = 0;
  let outSeq = 0;

  const exportCalls: Array<{ planJson: string; outputUri: string; jobId: string; d: Deferred<NativeResult> }> = [];
  const renderCalls: ReverseCall[] = [];
  const cancelCalls: string[] = [];
  const listeners: Array<{ cb: (e: { jobId: string; progress: number }) => void; removed: number }> = [];
  const permissionCalls: number[] = [];
  const saveCalls: string[] = [];
  const deleteCalls: string[] = [];
  const buildPlanCalls: unknown[][] = [];
  const jobIds: string[] = [];
  const outputUris: string[] = [];

  const plan = options.plan ?? PLAN;
  const impl = {
    buildPlan: (args: unknown[]): unknown => {
      const derived = (args[2] as { derived?: unknown } | undefined)?.derived;
      if (requests.length > 0 && typeof derived !== "function") throw missingError(requests);
      return plan;
    },
    permission: (): Promise<boolean> => Promise.resolve(true),
    save: (): Promise<string> => Promise.resolve("asset://saved/1"),
    del: (_uri: string): Promise<void> => Promise.resolve(),
    reverse: (call: ReverseCall): Promise<unknown> =>
      Promise.resolve({ uri: call.outputUri, durationSec: (call.outUs - call.inUs) / 1_000_000, frameCount: 1 }),
  };
  /** renderReverse を手動で決着させる */
  const manualReverse = () => {
    impl.reverse = (call) => call.d.promise;
  };

  const native: Record<string, unknown> = {
    capabilities: options.capabilities ?? SEVEN,
    export(planJson: string, outputUri: string, jobId: string) {
      log.push("native.export");
      const d = deferred<NativeResult>();
      exportCalls.push({ planJson, outputUri, jobId, d });
      return d.promise;
    },
    cancel(jobId: string) {
      log.push("native.cancel");
      cancelCalls.push(jobId);
      return Promise.resolve();
    },
    addListener(_name: "onProgress", cb: (e: { jobId: string; progress: number }) => void) {
      log.push("native.addListener");
      const entry = { cb, removed: 0 };
      listeners.push(entry);
      return {
        remove() {
          log.push("listener.remove");
          entry.removed += 1;
        },
      };
    },
  };
  if (options.reverse !== false) {
    native.reverseVersion = 1;
    native.renderReverse = (sourceUri: string, inUs: number, outUs: number, outputUri: string, jobId: string) => {
      log.push("native.renderReverse");
      const d = deferred<ReverseResult>();
      const call = { sourceUri, inUs, outUs, outputUri, jobId, d };
      renderCalls.push(call);
      return impl.reverse(call) as Promise<ReverseResult>;
    };
  }

  const deps = {
    native: native as unknown as NativeExportModule,
    buildPlan(...args: unknown[]) {
      log.push("buildPlan");
      buildPlanCalls.push(args);
      return impl.buildPlan(args);
    },
    requestSavePermission() {
      log.push("requestSavePermission");
      permissionCalls.push(1);
      return impl.permission();
    },
    newJobId() {
      const id = `job-${++jobSeq}`;
      jobIds.push(id);
      return id;
    },
    newOutputUri() {
      const uri = `file:///cache/export_${++outSeq}.mp4`;
      outputUris.push(uri);
      return uri;
    },
    sweepStale() {
      log.push("sweepStale");
      return Promise.resolve();
    },
    deleteFile(uri: string) {
      log.push("deleteFile");
      deleteCalls.push(uri);
      return impl.del(uri);
    },
    saveToLibrary(uri: string) {
      log.push("saveToLibrary");
      saveCalls.push(uri);
      return impl.save();
    },
  } as unknown as ExportDeps;

  const runner = createExportRunner(deps);

  /** Emit a native progress event to every listener ever registered (even removed ones). */
  const emit = (jobId: string, progress: number) => {
    for (const l of listeners) l.cb({ jobId, progress });
  };

  function start(runOptions?: { omit?: readonly string[] }) {
    const events: ProgressEvent[] = [];
    const onProgress = (p: ProgressEvent) => {
      events.push({ phase: p.phase, progress: p.progress, message: p.message });
      log.push(`progress:${p.phase}:${p.progress}`);
    };
    const p = runner.run(project, settings, onProgress as never, runOptions);
    p.catch(() => undefined);
    return { p, events };
  }

  const toReverse = async (index = 0) => {
    await until(() => renderCalls.length > index, `native.renderReverse call #${index + 1}`);
    return renderCalls[index]!;
  };
  const toExport = async (index = 0) => {
    await until(() => exportCalls.length > index, `native.export call #${index + 1}`);
    return exportCalls[index]!;
  };
  const succeedExport = (index = 0) => {
    const call = exportCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: 5 });
  };
  const finishReverse = (index = 0) => {
    const call = renderCalls[index]!;
    call.d.resolve({ uri: call.outputUri, durationSec: (call.outUs - call.inUs) / 1_000_000, frameCount: 1 });
  };

  return {
    log, runner, native, impl, exportCalls, renderCalls, cancelCalls, listeners, permissionCalls, saveCalls, deleteCalls,
    buildPlanCalls, jobIds, outputUris, emit, start, toReverse, toExport, succeedExport, finishReverse, manualReverse,
  };
}
type Harness = ReturnType<typeof createHarness>;

async function rejection(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error("expected rejection but promise resolved");
    },
    (e: unknown) => e,
  );
}

async function expectCode(p: Promise<unknown>, code: string): Promise<ExportError> {
  const err = await rejection(p);
  expect(err).toBeInstanceOf(ExportError);
  expect((err as ExportError).code).toBe(code);
  return err as ExportError;
}

async function expectUnsupported(p: Promise<unknown>, reason: string | undefined, missing = ["time.reverse"]): Promise<ExportUnsupportedError> {
  const err = (await rejection(p)) as ExportUnsupportedError;
  expect(err).toBeInstanceOf(ExportUnsupportedError);
  expect(err.missing).toStrictEqual(missing);
  expect((err as unknown as { reverseReason: unknown }).reverseReason).toBe(reason);
  return err;
}

const valuesOf = (events: ProgressEvent[], phase: string) => events.filter((e) => e.phase === phase).map((e) => e.progress);
const REVERSE_MESSAGE = "逆再生を準備中…";

function expectNothingNative(h: Harness) {
  expect(h.permissionCalls).toHaveLength(0);
  expect(h.jobIds).toHaveLength(0);
  expect(h.renderCalls).toHaveLength(0);
  expect(h.exportCalls).toHaveLength(0);
  expect(h.cancelCalls).toHaveLength(0);
  expect(h.saveCalls).toHaveLength(0);
  expect(h.deleteCalls).toHaveLength(0);
}

/** 1 本の派生を作って書き出しまで通す */
async function runToSuccess(h: Harness, runOptions?: { omit?: readonly string[] }) {
  const { p, events } = h.start(runOptions);
  await h.toExport();
  h.succeedExport();
  await expect(p).resolves.toBe("asset://saved/1");
  return events;
}

// ---------------------------------------------------------------------------
// 成功経路(RV-B-28〜32)
// ---------------------------------------------------------------------------

describe("runner: 逆再生の成功経路 (RV-B-28〜32)", () => {
  it("RV-B-28 成功の順序(R = 1): sweep → build ×2 → 権限 → renderReverse → export → 保存 → 削除 ×2", async () => {
    const h = createHarness();
    h.impl.save = () => Promise.resolve("asset://saved/42");
    const { p } = h.start();
    await h.toExport();
    h.succeedExport();

    await expect(p).resolves.toBe("asset://saved/42");
    const names = ["sweepStale", "buildPlan", "requestSavePermission", "native.renderReverse", "native.export", "saveToLibrary", "deleteFile"];
    expect(h.log.filter((l) => names.includes(l))).toStrictEqual([
      "sweepStale", "buildPlan", "buildPlan", "requestSavePermission", "native.renderReverse", "native.export", "saveToLibrary",
      "deleteFile", "deleteFile",
    ]);
    expect(h.runner.isRunning()).toBe(false);
  });

  it("RV-B-29 buildPlan の引数: 1 回目は従来の形、2 回目は derived だけを足す", async () => {
    const plain = createHarness();
    await runToSuccess(plain);
    expect(plain.buildPlanCalls).toHaveLength(2);
    expect(plain.buildPlanCalls[0]).toHaveLength(2);
    const third = plain.buildPlanCalls[1]![2] as { derived: (r: Req) => string | undefined };
    expect(Object.keys(third)).toStrictEqual(["derived"]);
    expect(third.derived(REQ)).toBe(plain.outputUris[0]);
    expect(third.derived({ ...REQ, inUs: REQ.inUs + 1 })).toBeUndefined();
    expect(third.derived({ ...REQ, outUs: REQ.outUs - 1 })).toBeUndefined();
    expect(third.derived({ ...REQ, uri: "file:///elsewhere.mp4" })).toBeUndefined();

    const omit = ["geom.crop"] as const;
    const withOmit = createHarness();
    await runToSuccess(withOmit, { omit });
    expect(withOmit.buildPlanCalls).toHaveLength(2);
    expect(withOmit.buildPlanCalls[0]![2]).toStrictEqual({ omit });
    const second = withOmit.buildPlanCalls[1]![2] as { omit: unknown; derived: unknown };
    expect(Object.keys(second)).toStrictEqual(["omit", "derived"]);
    expect(second.omit).toBe(omit);
  });

  it("RV-B-30 renderReverse の引数と export の引数", async () => {
    const h = createHarness();
    await runToSuccess(h);
    const call = h.renderCalls[0]!;
    expect([call.sourceUri, call.inUs, call.outUs, call.outputUri]).toStrictEqual([REQ.uri, REQ.inUs, REQ.outUs, h.outputUris[0]]);
    const exportCall = h.exportCalls[0]!;
    expect(h.jobIds).toContain(call.jobId);
    expect(h.jobIds).toContain(exportCall.jobId);
    expect(call.jobId).not.toBe(exportCall.jobId);
    expect(exportCall.planJson).toBe(JSON.stringify(PLAN));
    expect(exportCall.outputUri).toBe(h.outputUris[1]);
  });

  it("RV-B-31 R = 2: 1 件ずつ要求順に生成し、削除は [出力, 派生 0, 派生 1]", async () => {
    const h = createHarness({ requests: [REQ, REQ2] });
    h.manualReverse();
    const { p } = h.start();
    const first = await h.toReverse(0);
    for (let i = 0; i < 5; i++) await tick();
    expect(h.renderCalls).toHaveLength(1);
    expect([first.sourceUri, first.inUs, first.outUs]).toStrictEqual([REQ.uri, REQ.inUs, REQ.outUs]);

    h.finishReverse(0);
    const second = await h.toReverse(1);
    expect([second.sourceUri, second.inUs, second.outUs]).toStrictEqual([REQ2.uri, REQ2.inUs, REQ2.outUs]);
    expect(h.exportCalls).toHaveLength(0);
    h.finishReverse(1);
    const exportCall = await h.toExport();
    h.succeedExport();
    await expect(p).resolves.toBe("asset://saved/1");

    expect(new Set([first.jobId, second.jobId, exportCall.jobId]).size).toBe(3);
    expect(first.outputUri).toBe(h.outputUris[0]);
    expect(second.outputUri).toBe(h.outputUris[1]);
    expect(exportCall.outputUri).toBe(h.outputUris[2]);
    expect(h.deleteCalls).toStrictEqual([h.outputUris[2], h.outputUris[0], h.outputUris[1]]);
  });

  it("RV-B-32 PIN: 逆再生なし(R = 0)は呼び出し列も進捗も変わらない", async () => {
    const h = createHarness({ requests: [] });
    const { p, events } = h.start();
    const call = await h.toExport();
    h.emit(call.jobId, 0);
    h.emit(call.jobId, 0.5);
    h.emit(call.jobId, 1);
    h.succeedExport();
    await p;

    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.buildPlanCalls[0]).toHaveLength(2);
    expect(h.renderCalls).toHaveLength(0);
    expect(h.deleteCalls).toStrictEqual([h.outputUris[0]]);
    expect(h.outputUris).toHaveLength(1);
    const encoding = valuesOf(events, "encoding");
    expect(encoding).toHaveLength(3);
    [0.05, 0.475, 0.9].forEach((v, i) => expect(encoding[i]).toBeCloseTo(v, 6));
    expect(events.some((e) => e.message === REVERSE_MESSAGE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 事前交渉(RV-B-33〜36)
// ---------------------------------------------------------------------------

describe("runner: 権限プロンプトの前の交渉 (RV-B-33〜36)", () => {
  it("RV-B-33 ネイティブが逆再生に未対応: ExportUnsupportedError(unavailable)、ネイティブは 1 回も呼ばれない", async () => {
    const mutations: [string, (h: Harness) => void][] = [
      ["reverseVersion undefined", (h) => void delete h.native.reverseVersion],
      ["reverseVersion 2", (h) => void (h.native.reverseVersion = 2)],
      ['reverseVersion "1"', (h) => void (h.native.reverseVersion = "1")],
      ["renderReverse 無し", (h) => void delete h.native.renderReverse],
      ["renderReverse が関数でない", (h) => void (h.native.renderReverse = "not a function")],
      ["reverseVersion の getter が例外", (h) =>
        void Object.defineProperty(h.native, "reverseVersion", { configurable: true, get() { throw new Error("boom"); } })],
    ];
    for (const [label, mutate] of mutations) {
      const h = createHarness();
      mutate(h);
      const { p } = h.start();
      await expectUnsupported(p, "unavailable");
      expectNothingNative(h);
      expect(h.runner.isRunning(), label).toBe(false);
    }
  });

  it("RV-B-34 不足の合流: time.reverse を他の不足と一緒にバイト昇順で返す", async () => {
    const requires = { version: 2, requires: ["key.opacity", "time.freeze", "trans.fade"] };
    const limited = createHarness({ plan: requires, capabilities: ["geom.crop", "geom.flip"], reverse: false });
    await expectUnsupported(limited.start().p, "unavailable", ["key.opacity", "time.freeze", "time.reverse", "trans.fade"]);
    expectNothingNative(limited);

    const supported = createHarness({ plan: requires, capabilities: ["geom.crop", "geom.flip"] });
    await expectUnsupported(supported.start().p, undefined, ["key.opacity", "time.freeze", "trans.fade"]);
    expectNothingNative(supported);
  });

  it("RV-B-35 上限: 60000001 µs は limit、ちょうど 60000000 µs は成功、未対応と重なれば unavailable", async () => {
    const over = createHarness({ requests: [{ uri: REQ.uri, inUs: 0, outUs: 60_000_001 }] });
    await expectUnsupported(over.start().p, "limit");
    expectNothingNative(over);

    const exact = createHarness({ requests: [{ uri: REQ.uri, inUs: 0, outUs: 60_000_000 }] });
    await runToSuccess(exact);
    expect(exact.renderCalls).toHaveLength(1);

    const both = createHarness({ requests: [{ uri: REQ.uri, inUs: 0, outUs: 60_000_001 }], reverse: false });
    await expectUnsupported(both.start().p, "unavailable");
    expectNothingNative(both);
  });

  it("RV-B-36 PIN: omit: time.reverse で plan が返れば buildPlan 1 回、renderReverse 0 回", async () => {
    const h = createHarness({ requests: [] });
    const omit = ["time.reverse"] as const;
    await runToSuccess(h, { omit });
    expect(h.buildPlanCalls).toHaveLength(1);
    expect(h.buildPlanCalls[0]![2]).toStrictEqual({ omit });
    expect(h.renderCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 生成の失敗・不正な結果(RV-B-37〜39)
// ---------------------------------------------------------------------------

describe("runner: 派生の失敗と検査 (RV-B-37〜39)", () => {
  it("RV-B-37 生成失敗の伝播: 既知コードはそのまま、未知・コード無しは E_UNKNOWN。後始末と再実行", async () => {
    const known = ["E_BUSY", "E_PLAN_INVALID", "E_INPUT_UNREADABLE", "E_OUTPUT_UNWRITABLE", "E_ENCODER", "E_INTERRUPTED"];
    const cases: [string | undefined, string][] = [...known.map((c): [string, string] => [c, c]), [undefined, "E_UNKNOWN"], ["E_SOMETHING_NEW", "E_UNKNOWN"]];
    for (const [nativeCode, want] of cases) {
      const h = createHarness();
      h.impl.reverse = () => Promise.reject(nativeError(nativeCode));
      const { p } = h.start();
      await expectCode(p, want);
      expect(h.exportCalls, String(nativeCode)).toHaveLength(0);
      expect(h.saveCalls, String(nativeCode)).toHaveLength(0);
      expect(h.deleteCalls, String(nativeCode)).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
      expect(h.listeners).toHaveLength(1);
      expect(h.listeners[0]!.removed, String(nativeCode)).toBe(1);
      expect(h.runner.isRunning(), String(nativeCode)).toBe(false);

      h.impl.reverse = (call) => Promise.resolve({ uri: call.outputUri, durationSec: (call.outUs - call.inUs) / 1_000_000, frameCount: 1 });
      const again = h.start();
      await h.toExport();
      h.succeedExport();
      await expect(again.p, String(nativeCode)).resolves.toBe("asset://saved/1");
    }
  });

  it("RV-B-38 素材の拒否: E_CODEC_UNSUPPORTED は ExportUnsupportedError(source)", async () => {
    const h = createHarness();
    h.impl.reverse = () => Promise.reject(nativeError("E_CODEC_UNSUPPORTED"));
    await expectUnsupported(h.start().p, "source");
    expect(h.exportCalls).toHaveLength(0);
    expect(h.deleteCalls).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
  });

  it("RV-B-39 不正な結果は E_ENCODER、窓との差 1 µs までは許容", async () => {
    const bad: [string, (call: { outputUri: string }) => unknown][] = [
      ["uri 不一致", () => ({ uri: "file:///cache/other.mp4", durationSec: 4, frameCount: 1 })],
      ["durationSec NaN", (c) => ({ uri: c.outputUri, durationSec: Number.NaN, frameCount: 1 })],
      ["durationSec 0", (c) => ({ uri: c.outputUri, durationSec: 0, frameCount: 1 })],
      ["durationSec −1", (c) => ({ uri: c.outputUri, durationSec: -1, frameCount: 1 })],
      ["2 µs 長い", (c) => ({ uri: c.outputUri, durationSec: 4.000002, frameCount: 1 })],
      ["2 µs 短い", (c) => ({ uri: c.outputUri, durationSec: 3.999998, frameCount: 1 })],
      ["結果なし", () => undefined],
    ];
    for (const [label, make] of bad) {
      const h = createHarness();
      h.impl.reverse = (call) => Promise.resolve(make(call));
      await expectCode(h.start().p, "E_ENCODER");
      expect(h.exportCalls, label).toHaveLength(0);
      expect(h.deleteCalls, label).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
    }
    for (const durationSec of [4.000001, 3.999999]) {
      const h = createHarness();
      h.impl.reverse = (call) => Promise.resolve({ uri: call.outputUri, durationSec, frameCount: 1 });
      await runToSuccess(h);
    }
  });
});

// ---------------------------------------------------------------------------
// 取消(RV-B-40〜42)
// ---------------------------------------------------------------------------

describe("runner: 取消 (RV-B-40〜42)", () => {
  it("RV-B-40 生成中の取消: native.cancel は派生の jobId で 1 回、reject でも resolve でも E_CANCELLED", async () => {
    for (const mode of ["reject", "resolve"] as const) {
      const h = createHarness();
      h.manualReverse();
      const { p } = h.start();
      const call = await h.toReverse();
      expect(h.runner.cancel(), mode).toBe(true);
      expect(h.cancelCalls, mode).toStrictEqual([call.jobId]);
      if (mode === "reject") call.d.reject(nativeError("E_CANCELLED"));
      else h.finishReverse();
      await expectCode(p, "E_CANCELLED");
      expect(h.exportCalls, mode).toHaveLength(0);
      expect(h.saveCalls, mode).toHaveLength(0);
      expect(h.deleteCalls, mode).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
      expect(h.runner.isRunning(), mode).toBe(false);
    }
  });

  it("RV-B-41 ネイティブ呼び出しの前の取消: 権限プロンプト中と派生の間", async () => {
    const asking = createHarness();
    const gate = deferred<boolean>();
    asking.impl.permission = () => gate.promise;
    const first = asking.start();
    await until(() => asking.permissionCalls.length > 0, "permission prompt");
    expect(asking.runner.cancel()).toBe(true);
    gate.resolve(true);
    await expectCode(first.p, "E_CANCELLED");
    expect(asking.renderCalls).toHaveLength(0);
    expect(asking.cancelCalls).toHaveLength(0);
    expect(asking.deleteCalls).toHaveLength(0);

    const between = createHarness({ requests: [REQ, REQ2] });
    between.manualReverse();
    const second = between.start();
    await between.toReverse(0);
    // 1 件目の決着の直後、継続が走る前に取消す
    between.finishReverse(0);
    between.runner.cancel();
    await expectCode(second.p, "E_CANCELLED");
    expect(between.renderCalls).toHaveLength(1);
    expect(between.exportCalls).toHaveLength(0);
    expect(between.saveCalls).toHaveLength(0);
  });

  it("RV-B-42 書き出し中の取消(R = 1): native.cancel は書き出しの jobId で 1 回", async () => {
    const h = createHarness();
    const { p } = h.start();
    const exportCall = await h.toExport();
    expect(h.runner.cancel()).toBe(true);
    expect(h.cancelCalls).toStrictEqual([exportCall.jobId]);
    exportCall.d.reject(nativeError("E_CANCELLED"));
    await expectCode(p, "E_CANCELLED");
    expect(h.deleteCalls).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
    expect(h.saveCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 進捗(RV-B-43)
// ---------------------------------------------------------------------------

describe("runner: 進捗 (RV-B-43)", () => {
  it("RV-B-43 R = 2: 派生は 0.05 + 0.35(j + p)/R、書き出しは 0.4 + 0.5p。無効なイベントは無視", async () => {
    const h = createHarness({ requests: [REQ, REQ2] });
    h.manualReverse();
    const { p, events } = h.start();
    const d0 = await h.toReverse(0);
    const startEvent = events.find((e) => e.message === REVERSE_MESSAGE);
    expect(startEvent).toStrictEqual({ phase: "preparing", progress: 0.05, message: REVERSE_MESSAGE });

    h.emit(d0.jobId, 0);
    h.emit(d0.jobId, 0.5);
    h.emit(d0.jobId, 1);
    h.emit(d0.jobId, Number.NaN);
    h.emit(d0.jobId, Number.POSITIVE_INFINITY);
    h.emit("job-unknown", 0.9);
    h.finishReverse(0);

    const d1 = await h.toReverse(1);
    h.emit(d1.jobId, 0.5);
    h.emit(d1.jobId, 0.2); // 同一ジョブ内で減る値
    h.emit(d0.jobId, 0.9); // 終了済みジョブ
    h.finishReverse(1);

    const exportCall = await h.toExport();
    h.emit(exportCall.jobId, 0);
    h.emit(exportCall.jobId, 0.5);
    h.emit(exportCall.jobId, 1);
    h.emit(d1.jobId, 0.9); // 終了済みジョブ
    h.succeedExport();
    await p;

    const preparing = events.filter((e) => e.message === REVERSE_MESSAGE);
    expect(preparing.every((e) => e.phase === "preparing")).toBe(true);
    const wanted = [0.05, 0.05, 0.1375, 0.225, 0.3125];
    let cursor = 0;
    for (const e of preparing) if (cursor < wanted.length && Math.abs(e.progress - wanted[cursor]!) < 1e-9) cursor += 1;
    expect(cursor, `準備中の値 ${JSON.stringify(preparing.map((e) => e.progress))} に ${JSON.stringify(wanted)} が順に含まれる`).toBe(wanted.length);
    for (const bad of [0.2075, 0.26, 0.3825]) {
      expect(events.some((e) => Math.abs(e.progress - bad) < 1e-9), `無視すべき値 ${bad}`).toBe(false);
    }
    expect(preparing.every((e) => e.progress <= 0.4 + 1e-9)).toBe(true);

    const encoding = valuesOf(events, "encoding");
    expect(encoding).toHaveLength(3);
    [0.4, 0.65, 0.9].forEach((v, i) => expect(encoding[i]).toBeCloseTo(v, 9));

    const all = events.map((e) => e.progress);
    for (let i = 1; i < all.length; i++) expect(all[i]!).toBeGreaterThanOrEqual(all[i - 1]!);
    const savingStart = events.findIndex((e) => e.phase === "saving");
    expect(events.slice(0, savingStart).every((e) => e.progress < 1)).toBe(true);
    expect(events.filter((e) => e.progress === 1)).toHaveLength(1);
    expect(events[events.length - 1]).toStrictEqual({ phase: "saving", progress: 1, message: "保存しました" });
  });
});

// ---------------------------------------------------------------------------
// 派生の後の失敗・壊れた入力・並行・後始末(RV-B-44〜48)
// ---------------------------------------------------------------------------

describe("runner: 失敗・不正入力・後始末 (RV-B-44〜48)", () => {
  it("RV-B-44 派生の後の失敗: export の E_ENCODER も保存の失敗も、削除は [出力, 派生 0]", async () => {
    const encoder = createHarness();
    const first = encoder.start();
    const call = await encoder.toExport();
    call.d.reject(nativeError("E_ENCODER"));
    await expectCode(first.p, "E_ENCODER");
    expect(encoder.deleteCalls).toStrictEqual([encoder.outputUris[1], encoder.outputUris[0]]);

    const save = createHarness();
    save.impl.save = () => Promise.reject(new Error("photos denied"));
    const second = save.start();
    await save.toExport();
    save.succeedExport();
    await expectCode(second.p, "E_SAVE");
    expect(save.deleteCalls).toStrictEqual([save.outputUris[1], save.outputUris[0]]);
  });

  it("RV-B-45 壊れた DERIVED_MISSING は E_PLAN_INVALID、再発も E_PLAN_INVALID、EMPTY_TIMELINE はそのまま", async () => {
    const broken: [string, unknown][] = [
      ["空配列", []],
      ["配列でない(文字列)", "oops"],
      ["配列でない(オブジェクト)", { uri: REQ.uri, inUs: 0, outUs: 1 }],
      ["undefined", undefined],
      ["uri が空", [{ uri: "", inUs: 0, outUs: 1 }]],
      ["inUs が小数", [{ uri: REQ.uri, inUs: 0.5, outUs: 1 }]],
      ["inUs >= outUs", [{ uri: REQ.uri, inUs: 5, outUs: 5 }]],
      ["inUs が負", [{ uri: REQ.uri, inUs: -1, outUs: 5 }]],
      ["outUs が NaN", [{ uri: REQ.uri, inUs: 0, outUs: Number.NaN }]],
      ["要素の 2 件目が不正", [REQ, { uri: REQ.uri, inUs: 2, outUs: 1 }]],
    ];
    for (const [label, missing] of broken) {
      const h = createHarness();
      h.impl.buildPlan = () => {
        const error = missingError([REQ]);
        Object.defineProperty(error, "missing", { value: missing, configurable: true });
        throw error;
      };
      await expectCode(h.start().p, "E_PLAN_INVALID");
      expect(h.permissionCalls, label).toHaveLength(0);
      expect(h.buildPlanCalls, label).toHaveLength(1);
      expect(h.renderCalls, label).toHaveLength(0);
    }

    const again = createHarness();
    again.impl.buildPlan = () => {
      throw missingError([REQ]);
    };
    await expectCode(again.start().p, "E_PLAN_INVALID");
    expect(again.buildPlanCalls).toHaveLength(2);
    expect(again.permissionCalls).toHaveLength(0);
    expect(again.renderCalls).toHaveLength(0);

    const empty = new PlanErrorCtor("EMPTY_TIMELINE");
    const secondEmpty = createHarness();
    secondEmpty.impl.buildPlan = (args) => {
      if (typeof (args[2] as { derived?: unknown } | undefined)?.derived === "function") throw empty;
      throw missingError([REQ]);
    };
    expect(await rejection(secondEmpty.start().p)).toBe(empty);
    expect(secondEmpty.buildPlanCalls).toHaveLength(2);

    const firstEmpty = createHarness();
    firstEmpty.impl.buildPlan = () => {
      throw empty;
    };
    expect(await rejection(firstEmpty.start().p)).toBe(empty);
    expect(firstEmpty.buildPlanCalls).toHaveLength(1);
  });

  it("RV-B-46 権限拒否: E_PERMISSION、派生は作られず削除もされない", async () => {
    const h = createHarness();
    h.impl.permission = () => Promise.resolve(false);
    await expectCode(h.start().p, "E_PERMISSION");
    expect(h.renderCalls).toHaveLength(0);
    expect(h.deleteCalls).toHaveLength(0);
  });

  it("RV-B-47 多重実行: 派生の生成中の 2 回目は E_BUSY で、1 回目は影響を受けない", async () => {
    const h = createHarness();
    h.manualReverse();
    const first = h.start();
    await h.toReverse();
    await expectCode(h.start().p, "E_BUSY");
    expect(h.runner.isRunning()).toBe(true);
    expect(h.renderCalls).toHaveLength(1);
    h.finishReverse();
    await h.toExport();
    h.succeedExport();
    await expect(first.p).resolves.toBe("asset://saved/1");
  });

  it("RV-B-48 後始末の失敗は無視: deleteFile(派生) が reject しても結果は変わらない", async () => {
    const h = createHarness();
    h.impl.del = (uri) => (uri === h.outputUris[0] ? Promise.reject(new Error("disk")) : Promise.resolve());
    await runToSuccess(h);
    expect(h.deleteCalls).toStrictEqual([h.outputUris[1], h.outputUris[0]]);
    expect(h.runner.isRunning()).toBe(false);
  });
});
