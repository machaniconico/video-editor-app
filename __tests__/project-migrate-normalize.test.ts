// AM-17〜AM-20(正規化の不動点・最終直列化)の可搬テスト NM-01〜NM-12。
// 仕様: .omc/plans/project-doc-v2-json-stability.md
// 実物の JSON.rawJSON と 10,000 段の実測(LP-1〜3)はここに含めない。
import { afterEach, describe, expect, it, vi } from "vitest";

import { MigrationError, migrateProject, type MigrationReport } from "../lib/project/migrate";
import type { ProjectDocV2 } from "../lib/project/schema";

const EPOCH = "1970-01-01T00:00:00.000Z";

const emptyReport = (): MigrationReport => ({ migrated: false, dropped: [], repaired: [] });

/** NM-01 の出力と同じ内容・同じキー順の、手書きの正準な v2 文書。 */
function canonicalDoc(textRefWidth = 360) {
  return {
    "1": "one",
    "2": "two",
    id: "p",
    zeta: 1,
    alpha: 2,
    title: "",
    createdAt: EPOCH,
    updatedAt: EPOCH,
    thumbnailUri: null,
    aspectRatio: "16:9",
    textRefWidth,
    tracks: [],
    textOverlays: [],
    schemaVersion: 2,
  };
}

/** 既知項目をすべて持つ media clip を 1 本含む、手書きの正準な v2 文書。 */
function canonicalDocWithClip(textRefWidth = 360, timelineOffset = 0) {
  return {
    ...canonicalDoc(textRefWidth),
    tracks: [
      {
        id: "v1",
        type: "video",
        label: "V1",
        clips: [
          {
            id: "c1",
            sourceUri: "file:///a.mp4",
            name: "a",
            duration: 10,
            trimStart: 0,
            trimEnd: 10,
            timelineOffset,
            speed: 1,
            volume: 1,
          },
        ],
        isMuted: false,
        isSolo: false,
        volume: 1,
        color: "#000000",
      },
    ],
  };
}

const legacyInput = () => ({ id: "p", 2: "two", 1: "one", zeta: 1, filter: null, alpha: 2 });

const NM01_KEY_ORDER = [
  "1",
  "2",
  "id",
  "zeta",
  "alpha",
  "title",
  "createdAt",
  "updatedAt",
  "thumbnailUri",
  "aspectRatio",
  "textRefWidth",
  "tracks",
  "textOverlays",
  "schemaVersion",
];

/** AM-17 の N(x)。 */
function normalizeToFixedPoint(value: unknown): unknown {
  return JSON.parse(JSON.stringify(JSON.parse(JSON.stringify(value))));
}

/** 対照: 手書きの正準文書そのものは、無変更・報告なしで通る。 */
function expectCanonicalControl(doc: object): void {
  const control = migrateProject(doc);
  expect(control.report).toStrictEqual(emptyReport());
  expect(control.project).toStrictEqual(doc);
  expect(JSON.stringify(control.project)).toBe(JSON.stringify(doc));
}

/** 出力は JSON 往復で不変で、再移行しても内容・キー順が変わらず report は空。 */
function expectStable(project: ProjectDocV2): void {
  const text = JSON.stringify(project);
  expect(JSON.parse(text)).toStrictEqual(project);

  const second = migrateProject(project);
  expect(second.report).toStrictEqual(emptyReport());
  expect(second.project).toStrictEqual(project);
  expect(JSON.stringify(second.project)).toBe(text);
}

/**
 * run の間だけ JSON.stringify を差し替える。
 * stub が文字列を返した呼び出しはその文字列を返し、undefined なら本物へ委譲する。
 * inputCalls は第 1 引数が input そのもの(同一参照)だった呼び出し回数。
 */
function runWithStringifyStub<T>(
  input: object,
  stub: (value: unknown) => string | undefined,
  run: () => T,
): { result: T; inputCalls: number } {
  const realStringify = JSON.stringify;
  let inputCalls = 0;
  const spy = vi.spyOn(JSON, "stringify").mockImplementation((...args: Parameters<typeof JSON.stringify>) => {
    const value: unknown = args[0];
    if (value === input) inputCalls += 1;
    const substituted = stub(value);
    return substituted === undefined ? realStringify(...args) : substituted;
  });
  try {
    const result = run();
    return { result, inputCalls };
  } finally {
    spy.mockRestore();
  }
}

/** 入力の直列化結果だけを preparedText にすり替えて移行する。 */
function migrateWithPreparedText(input: object, preparedText: string) {
  const { result, inputCalls } = runWithStringifyStub(
    input,
    (value) => (value === input ? preparedText : undefined),
    () => migrateProject(input),
  );
  expect(inputCalls).toBe(1);
  return result;
}

/** p + future:<raw> の初回テキストを与えた時の結果を、expected と照合する。 */
function expectRawFutureCanonicalized(raw: string, expected: number | null): void {
  expectCanonicalControl({ ...canonicalDoc(), future: expected });

  // stub を通らずに入力が読まれた場合は、この値が出力に現れて失敗する。
  const input = { ...canonicalDoc(), future: "unstubbed" };
  const preparedText = `${JSON.stringify(canonicalDoc()).slice(0, -1)},"future":${raw}}`;

  const { project, report } = migrateWithPreparedText(input, preparedText);

  expect(Object.is(project.future, expected)).toBe(true);
  expect(project).toStrictEqual({ ...canonicalDoc(), future: expected });
  expect(Object.keys(project)).toStrictEqual([...Object.keys(canonicalDoc()), "future"]);
  expect(report).toStrictEqual(emptyReport());
  expectStable(project);
}

function replaceExactlyOnce(text: string, search: string, replacement: string): string {
  expect(text.split(search)).toHaveLength(2);
  return text.replace(search, replacement);
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

function expectInvalid(error: unknown): void {
  expect(error).toBeInstanceOf(MigrationError);
  expect(error).toMatchObject({ code: "INVALID" });
}

const isObjectValue = (value: unknown): value is object => typeof value === "object" && value !== null;

/** shouldThrow に当たる値(入力以外)の直列化で RangeError を起こして移行する。 */
function expectSerializerFailureIsInvalid(shouldThrow: (value: unknown) => boolean): void {
  const input = { id: "p", filter: null };
  let thrown = 0;

  const { result: error, inputCalls } = runWithStringifyStub(
    input,
    (value) => {
      if (value !== input && shouldThrow(value)) {
        thrown += 1;
        throw new RangeError("Maximum call stack size exceeded");
      }
      return undefined;
    },
    () => captureError(() => migrateProject(input)),
  );

  expectInvalid(error);
  expect(thrown).toBeGreaterThanOrEqual(1);
  expect(inputCalls).toBe(1);
}

describe("migrateProject: 正規化の不動点と最終直列化 (AM-17〜AM-20)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("NM-01 通常入力の出力キー順は不変", () => {
    const { project, report } = migrateProject(legacyInput());

    expect(Object.keys(project)).toStrictEqual(NM01_KEY_ORDER);
    expect(project).toStrictEqual(canonicalDoc());
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
    expectStable(project);
  });

  it("NM-02 正準な v2 は migrated:false のまま、キー順も入力どおり", () => {
    const p = migrateProject(legacyInput()).project;

    const { project, report } = migrateProject(p);

    expect(Object.keys(project)).toStrictEqual(Object.keys(p));
    expect(project).toStrictEqual(p);
    expect(JSON.stringify(project)).toBe(JSON.stringify(p));
    expect(report).toStrictEqual(emptyReport());
    expectStable(project);
  });

  it("NM-03 入力の toJSON と getter は 1 回だけ呼ぶ", () => {
    let toJsonCalls = 0;
    let getterCalls = 0;
    const input = {
      id: "p",
      future: {
        toJSON() {
          toJsonCalls += 1;
          return { value: 1 };
        },
      },
      get title() {
        getterCalls += 1;
        return "T";
      },
    };

    const { project } = migrateProject(input);

    expect(toJsonCalls).toBe(1);
    expect(getterCalls).toBe(1);
    expect(project.future).toStrictEqual({ value: 1 });
    expect(project.title).toBe("T");
  });

  it("NM-04 整数キーを逆順に列挙する Proxy ルートは N(x) と同じ結果", () => {
    expectCanonicalControl(canonicalDoc());
    const x = new Proxy(canonicalDoc(), {
      ownKeys: (target) => ["2", "1", ...Reflect.ownKeys(target).filter((key) => key !== "1" && key !== "2")],
    });
    // 対照: この Proxy は実際に "2" を先に直列化する。
    expect(JSON.stringify(x).startsWith('{"2":"two","1":"one",')).toBe(true);

    const { project, report } = migrateProject(x);
    const viaN = migrateProject(normalizeToFixedPoint(x));

    expect(report).toStrictEqual(emptyReport());
    expect(project).toStrictEqual(canonicalDoc());
    expect(Object.keys(project)).toStrictEqual(Object.keys(canonicalDoc()));
    expect(Object.keys(project).slice(0, 2)).toStrictEqual(["1", "2"]);
    expect(project).toStrictEqual(viaN.project);
    expect(JSON.stringify(project)).toBe(JSON.stringify(viaN.project));
    expect(report).toStrictEqual(viaN.report);
    expectStable(project);
  });

  it("NM-05 入れ子の Proxy が逆順でも同じ", () => {
    const plainFuture = () => ({ "1": "one", "2": "two", beta: 1, gamma: 2 });
    expectCanonicalControl({ ...canonicalDoc(), future: plainFuture() });
    const future = new Proxy(plainFuture(), {
      ownKeys: (target) => Reflect.ownKeys(target).reverse(),
    });
    const x = { ...canonicalDoc(), future };
    // 対照: この Proxy は実際に逆順で直列化する。
    expect(JSON.stringify(future)).toBe('{"gamma":2,"beta":1,"2":"two","1":"one"}');

    const { project, report } = migrateProject(x);
    const viaN = migrateProject(normalizeToFixedPoint(x));

    expect(report).toStrictEqual(emptyReport());
    expect(project).toStrictEqual({ ...canonicalDoc(), future: plainFuture() });
    expect(Object.keys(project.future ?? {})).toStrictEqual(["1", "2", "gamma", "beta"]);
    expect(project).toStrictEqual(viaN.project);
    expect(JSON.stringify(project)).toBe(JSON.stringify(viaN.project));
    expect(report).toStrictEqual(viaN.report);
    expectStable(project);
  });

  it("NM-06 初回テキストの -0 は 0 に正準化する", () => {
    expectRawFutureCanonicalized("-0", 0);
  });

  it("NM-07 初回テキストの 1e400 は null に正準化する", () => {
    expectRawFutureCanonicalized("1e400", null);
  });

  it("NM-08 初回テキストの表記ゆれは正準化する", () => {
    expectRawFutureCanonicalized("1.50", 1.5);
  });

  it("NM-09 既知項目でも通常入力と同じ修復になる", () => {
    expectCanonicalControl(canonicalDocWithClip());
    const input = canonicalDocWithClip();
    const withWidth = replaceExactlyOnce(
      JSON.stringify(canonicalDocWithClip()),
      '"textRefWidth":360',
      '"textRefWidth":1e400',
    );
    const preparedText = replaceExactlyOnce(withWidth, '"timelineOffset":0', '"timelineOffset":-0');

    const { project, report } = migrateWithPreparedText(input, preparedText);
    const ordinary = migrateProject(canonicalDocWithClip(Infinity, -0));

    const expectedReport = { migrated: true, dropped: [], repaired: ["textRefWidth"] };
    expect(ordinary.report).toStrictEqual(expectedReport);
    expect(report).toStrictEqual(expectedReport);
    expect(project.textRefWidth).toBe(360);
    expect(Object.is(project.tracks[0]?.clips[0]?.timelineOffset, 0)).toBe(true);
    expect(Object.is(ordinary.project.tracks[0]?.clips[0]?.timelineOffset, 0)).toBe(true);
    expect(project).toStrictEqual(canonicalDocWithClip());
    expect(project).toStrictEqual(ordinary.project);
    expect(JSON.stringify(project)).toBe(JSON.stringify(ordinary.project));
    expect(report).toStrictEqual(ordinary.report);
    expectStable(project);
  });

  it("NM-10 最終比較の直列化が失敗しても native 例外を漏らさない", () => {
    expectSerializerFailureIsInvalid((value) => isObjectValue(value) && Reflect.get(value, "schemaVersion") === 2);
  });

  it("NM-11 正準化の再直列化が失敗しても INVALID", () => {
    expectSerializerFailureIsInvalid(
      (value) => !(isObjectValue(value) && Object.prototype.hasOwnProperty.call(value, "schemaVersion")),
    );
  });

  it("NM-12 200 段の入れ子 + legacy キーは成功する", () => {
    const nested = (depth: number): unknown => {
      let value: unknown = "leaf";
      for (let level = 0; level < depth; level += 1) value = { child: value };
      return value;
    };

    const { project, report } = migrateProject({ id: "p", future: nested(200), filter: null });

    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
    expect(project.future).toStrictEqual(nested(200));
    expect(Object.prototype.hasOwnProperty.call(project, "filter")).toBe(false);
    expectStable(project);
  });
});
