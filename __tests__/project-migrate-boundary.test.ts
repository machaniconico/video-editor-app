/**
 * ProjectDocV2 型境界の JSON 互換テスト(AM-10 / AM-12、MB-01〜09)。
 *
 * 型を弱めても実行時の保持・修復・拒否が変わらないことを固定する。
 * フィクスチャは凍結テストから import せず、このファイル内で定義する。
 * コンパイル証人(project-doc-v2.type-witness.ts)は import しない。
 */
import { describe, expect, it } from "vitest";

import { MigrationError, migrateProject } from "../lib/project/migrate";

type Fields = Record<string, unknown>;

// ---------------------------------------------------------------------------
// 正準な v2 フィクスチャ(そのまま移行すると migrated:false になる形)
// ---------------------------------------------------------------------------

function mediaClip(extra: Fields = {}) {
  return {
    id: "c1",
    sourceUri: "file:///a.mp4",
    name: "クリップ",
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...extra,
  };
}

function videoTrack(clips: unknown[], extra: Fields = {}) {
  return {
    id: "v1",
    type: "video",
    label: "ビデオ 1",
    color: "#6366F1",
    isMuted: false,
    isSolo: false,
    volume: 1,
    clips,
    ...extra,
  };
}

function adjustmentTrack(effects: unknown[]) {
  return {
    id: "adj1",
    type: "adjustment",
    label: "調整 1",
    color: "#9CA3AF",
    isHidden: false,
    clips: [{ id: "adj1:0", timelineOffset: 0, endTime: null, effects }],
  };
}

function overlay(extra: Fields = {}) {
  return {
    id: "text1",
    text: "A",
    fontSize: 24,
    x: 50,
    y: 50,
    rotation: 0,
    startTime: 0,
    endTime: null,
    ...extra,
  };
}

function projectBase() {
  return {
    id: "p1",
    title: "テスト",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    thumbnailUri: null,
    aspectRatio: "16:9",
  };
}

function v2Doc(extra: Fields = {}) {
  return {
    ...projectBase(),
    schemaVersion: 2,
    textRefWidth: 360,
    tracks: [videoTrack([mediaClip()])] as unknown[],
    textOverlays: [] as unknown[],
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// MB-01 / MB-04 の入力と期待値(MB-09 でも使う)
// ---------------------------------------------------------------------------

const sparseOverlayDoc = () => v2Doc({ textOverlays: [{ id: "text1", text: "A" }] });

const sparseEffectsDoc = () =>
  v2Doc({
    tracks: [
      adjustmentTrack([
        { id: "e1", type: "preset" },
        { id: "e2", type: "lut", lutUri: 5, intensity: 40, enabled: false },
        { id: "e3", type: "fx", fx: null },
        { id: "", type: "hologram" },
      ]),
    ],
  });

const cleanReport = () => ({ migrated: false, dropped: [], repaired: [] });

/** 入力と完全一致し、何も変更・報告されず、入力自体も書き換わらないこと。 */
function expectPreserved(makeInput: () => unknown) {
  const input = makeInput();
  const { project, report } = migrateProject(input);

  expect(project).toStrictEqual(makeInput());
  expect(report).toStrictEqual(cleanReport());
  expect(input).toStrictEqual(makeInput());
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("例外が投げられませんでした");
}

describe("migrateProject の型境界", () => {
  describe("前提: 注入前のフィクスチャは正準", () => {
    it.each([
      ["media track", () => v2Doc()],
      ["overlay", () => v2Doc({ textOverlays: [overlay()] })],
      [
        "adjustment track",
        () =>
          v2Doc({
            tracks: [adjustmentTrack([{ id: "e1", type: "preset", enabled: true, intensity: 100 }])],
          }),
      ],
    ])("%s を含む v2 文書は migrated:false", (_label, makeInput) => {
      expectPreserved(makeInput);
    });
  });

  it("MB-01 複数形 overlay の欠落スタイルは補わない", () => {
    const { project, report } = migrateProject(sparseOverlayDoc());

    expect(project).toStrictEqual(v2Doc({ textOverlays: [overlay()] }));
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  it("MB-02 複数形 overlay の不正なスタイルは保持する", () => {
    expectPreserved(() =>
      v2Doc({
        textOverlays: [
          overlay({
            color: 5,
            position: "middle",
            bold: "yes",
            italic: null,
            alignment: 7,
            outline: 3,
            fontFamily: null,
          }),
        ],
      }),
    );
  });

  it("MB-03 v1 入力でも複数形 overlay に旧単数の既定値を適用しない", () => {
    const { project } = migrateProject({
      ...projectBase(),
      tracks: [videoTrack([mediaClip()])],
      textOverlays: [{ id: "text1", text: "A" }],
    });

    expect(project.schemaVersion).toBe(2);
    expect(project.textOverlays).toStrictEqual([overlay()]);
  });

  it("MB-04 adjustment effect のリソース欠落・不正は保持する", () => {
    const { project, report } = migrateProject(sparseEffectsDoc());

    expect(project).toStrictEqual(
      v2Doc({
        tracks: [
          adjustmentTrack([
            { id: "e1", type: "preset", enabled: true, intensity: 100 },
            { id: "e2", type: "lut", lutUri: 5, intensity: 40, enabled: false },
            { id: "e3", type: "fx", fx: null, enabled: true, intensity: 100 },
            { id: "", type: "hologram", enabled: true },
          ]),
        ],
      }),
    );
    expect(report).toStrictEqual({ migrated: true, dropped: [], repaired: [] });
  });

  describe("MB-05 adjustment effect の id / type 不正は INVALID", () => {
    const docWithEffect = (effect: unknown) => v2Doc({ tracks: [adjustmentTrack([effect])] });

    it("対照: id と type が文字列なら受理する", () => {
      expect(() => migrateProject(docWithEffect({ id: "e", type: "preset" }))).not.toThrow();
    });

    it.each([
      ["id が数値", { id: 5, type: "preset" }, "tracks[0].clips[0].effects[0].id"],
      ["id が欠落", { type: "preset" }, "tracks[0].clips[0].effects[0].id"],
      ["type が null", { id: "e", type: null }, "tracks[0].clips[0].effects[0].type"],
    ])("%s", (_label, effect, path) => {
      const error = thrownBy(() => migrateProject(docWithEffect(effect)));

      expect(error).toBeInstanceOf(MigrationError);
      expect(error).toMatchObject({ code: "INVALID", path });
    });
  });

  describe("MB-06 media clip の effects / linkGroupId は検査せず保持する", () => {
    it.each([
      ["非コンテナ値", () => ({ effects: 5, linkGroupId: 7 })],
      ["不正な要素の配列と null", () => ({ effects: [{ type: "preset" }, null], linkGroupId: null })],
    ])("%s", (_label, makeFields) => {
      expectPreserved(() => v2Doc({ tracks: [videoTrack([mediaClip(makeFields())])] }));
    });
  });

  it("MB-07 持ち越し 8 項目は非コンテナ値でも保持する", () => {
    expectPreserved(() =>
      v2Doc({
        stickers: 42,
        markers: "x",
        beatMarkers: null,
        voiceOvers: { a: 1 },
        loudnessSettings: [],
        audioMixerState: false,
        frameLayout: 7,
        frameSlots: null,
      }),
    );
  });

  it("MB-08 media track の isHidden と clip 編集属性は任意の JSON 値を保持する", () => {
    expectPreserved(() =>
      v2Doc({
        tracks: [
          videoTrack([mediaClip({ crop: 5, keyframes: "x", transition: null, masks: 3 })], {
            isHidden: "yes",
          }),
        ],
      }),
    );
  });

  describe("MB-09 境界入力でも冪等", () => {
    it.each([
      ["MB-01 の出力", sparseOverlayDoc],
      ["MB-04 の出力", sparseEffectsDoc],
    ])("%s を再移行しても変わらない", (_label, makeInput) => {
      const first = migrateProject(makeInput()).project;
      const snapshot = structuredClone(first);
      const second = migrateProject(first);

      expect(second.project).toStrictEqual(snapshot);
      expect(second.report).toStrictEqual(cleanReport());
    });
  });
});
