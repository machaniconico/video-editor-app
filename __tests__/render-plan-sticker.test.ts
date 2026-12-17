/**
 * overlay.sticker(ステッカーのネイティブ書き出し)R3 受け入れテスト — builder 部。ST-B-01〜ST-B-15。
 * 正本は SPEC `.omc/plans/render-plan-v2-overlay-sticker-spec.md` §4・§5・§6・§11・§12.1。
 *
 * SPEC から書いた凍結 RED スイート。編集せず SPEC 改訂へエスカレーション。
 * 実装(lib/render-plan/types.ts・build.ts)より先に作成した。実装前は `stickers` が出ないため、ST-B-03(0 件は v1 互換のガード)を除いて失敗する。
 * 共有ベクタは scripts/gen-sticker-vectors.mjs が生成する modules/native-export/test-vectors/sticker-v2.json。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
type RawProject = Parameters<typeof buildRenderPlan>[0];
type Options = { omit?: readonly string[] | "v2" };

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T0 = "2026-01-01T00:00:00.000Z";
const STICKER = "overlay.sticker";

/** SPEC §4.1: 厳密昇順(バイト順)の全 8 名 */
const EIGHT = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", STICKER, "time.freeze", "trans.fade"];
/** SPEC §4.2: キーの出力順 */
const STICKER_KEYS = ["id", "emoji", "start", "end", "x", "y", "sizePx", "scale", "rotationDeg"];

const base = (o: Obj = {}): Obj => ({
  id: "p1",
  title: "t",
  videoUri: "file:///a.mp4",
  thumbnailUri: null,
  duration: 10,
  createdAt: T0,
  updatedAt: T0,
  trimStart: 0,
  trimEnd: 10,
  filter: null,
  textOverlay: null,
  textOverlays: [],
  bgmTrack: null,
  speed: 1,
  frameLayout: "single",
  frameSlots: [],
  tracks: [],
  ...o,
});

const clip = (id: string, o: Obj = {}): Obj => ({
  id,
  sourceUri: "file:///white.mp4",
  name: id,
  duration: 10,
  trimStart: 0,
  trimEnd: 10,
  timelineOffset: 0,
  speed: 1,
  volume: 1,
  ...o,
});

const vtrack = (clips: Obj[], o: Obj = {}): Obj => ({
  id: "v1",
  type: "video",
  label: "V1",
  clips,
  isMuted: false,
  isSolo: false,
  volume: 1,
  color: "#000",
  isHidden: false,
  ...o,
});

const kf = (time: number, value: number, easing: string, property: string): Obj => ({
  id: `kf_${property}_${time}`,
  time,
  property,
  value,
  easing,
});

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};

/** ステッカー入力(StickerOverlay)。既定値は SPEC §5 の例 1 行目 */
const stk = (o: Obj = {}): Obj => ({
  id: "stk_1", emoji: "🔥", x: 50, y: 50, scale: 1, rotation: 0, startTime: 0, endTime: 3, ...o,
});

/** 1 クリップ 10 秒・無音の 1920x1080(quality high)プロジェクト。`stickers` キーは付けない */
const plain = (clipOverrides: Obj = {}, root: Obj = {}): Obj =>
  base({ tracks: [vtrack([clip("c1", clipOverrides)], { isMuted: true })], ...root });
/** `stickers` キーを必ず付ける(値は undefined でもよい) */
const withStickers = (stickers: unknown, clipOverrides: Obj = {}, root: Obj = {}): Obj => ({ ...plain(clipOverrides, root), stickers });

const build = (raw: Obj, settings: ExportSettings = S, options?: Options): any =>
  buildRenderPlan(raw as unknown as RawProject, settings, options);
const stickersOf = (raw: Obj, settings: ExportSettings = S, options?: Options): any[] => build(raw, settings, options).stickers;
const one = (o: Obj = {}, settings: ExportSettings = S): any => stickersOf(withStickers([stk(o)]), settings)[0];
const hasOwn = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const text = (plan: unknown) => JSON.stringify(plan);

function deepFreeze<V>(value: V): V {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** 8 機能すべてを使うクリップ上書きとルート上書き */
const ALL_CLIP: Obj = {
  crop: { top: 10, right: 20, bottom: 30, left: 35 },
  isFlippedH: true,
  keyframes: [kf(0, 0, "ease-out", "opacity"), kf(1, 100, "ease-out", "opacity"), kf(0, -100, "ease-out", "x"), kf(0.5, 0, "ease-out", "x")],
  freezeFrameAt: 0.5,
  transition: { type: "fade", duration: 0.5 },
};
const ALL_ROOT: Obj = { colorAdjustments: { ...ZERO_ADJ, saturation: -100 } };

// ---------------------------------------------------------------------------
// ST-B-01 .. ST-B-13
// ---------------------------------------------------------------------------

describe("buildRenderPlan overlay.sticker (ST-B)", () => {
  it("ST-B-01 ステッカー 1 枚: version 2・requires・stickers・キー順", () => {
    const plan = build(withStickers([stk()]));
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual([STICKER]);
    expect(plan.stickers).toStrictEqual([
      { id: "stk_1", emoji: "🔥", start: 0, end: 3, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 },
    ]);
    expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts", "stickers"]);
    expect(Object.keys(plan.stickers[0])).toStrictEqual(STICKER_KEYS);
    expect(plan.output.width).toBe(1920);
    expect(plan.output.height).toBe(1080);
    expect(plan.output.durationSec).toBe(10);
  });

  it("ST-B-02 座標と基準サイズ", () => {
    // SPEC §5 の例(W=1920, H=1080)
    expect(one({ x: 33.3, y: 66.6 })).toMatchObject({ x: 639, y: 719 });
    expect(one({ x: 250, y: -250 })).toMatchObject({ x: 3840, y: -1080 });
    expect(one({ x: -100, y: 200 })).toMatchObject({ x: -1920, y: 2160 });
    expect(one({ x: -500, y: 900 })).toMatchObject({ x: -1920, y: 2160 });
    const negativeZero = one({ x: -0.01, y: -0.01 });
    expect(Object.is(negativeZero.x, 0)).toBe(true);
    expect(Object.is(negativeZero.y, 0)).toBe(true);
    expect(Object.is(one({ x: -0, y: -0 }).x, 0)).toBe(true);

    // x, y は出力フレームの幅・高さ基準
    const medium: ExportSettings = { ...S, quality: "medium" };
    expect(one({ x: 25, y: 75 }, medium)).toMatchObject({ x: 320, y: 540, sizePx: 128 });

    // 基準サイズ
    expect(one({}, { ...S, previewWidth: 390 }).sizePx).toBe(177);
    expect(one({}, { ...S, previewWidth: 1 }).sizePx).toBe(4096);
    for (const previewWidth of [0, Number.NaN, -5]) {
      expect(one({}, { ...S, previewWidth }).sizePx, String(previewWidth)).toBe(192);
    }
    expect(one().sizePx).toBe(192);

    // NaN / Infinity / 文字列は 50%
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "12"]) {
      expect(one({ x: value, y: value }), String(value)).toMatchObject({ x: 960, y: 540 });
    }
  });

  it("ST-B-03 0 件は v1 互換: stickers キーなし・requires なし・version 1・JSON 一致", () => {
    const reference = text(build(plain()));
    expect(build(plain()).version).toBe(1);
    for (const value of [undefined, [], 42, {}, null]) {
      const plan = build(withStickers(value));
      expect("stickers" in plan, String(JSON.stringify(value))).toBe(false);
      expect("requires" in plan, String(JSON.stringify(value))).toBe(false);
      expect(plan.version, String(JSON.stringify(value))).toBe(1);
      expect(text(plan), String(JSON.stringify(value))).toBe(reference);
    }
  });

  it("ST-B-04 emoji の除外と原文保持", () => {
    const sixtyFour = "🔥".repeat(32);
    expect(sixtyFour.length).toBe(64);
    const excluded: unknown[] = ["", "   ", "\n", 5, null, undefined, "a".repeat(65), `${sixtyFour}a`, "\ud83d", "\udd25"];
    for (const emoji of excluded) {
      const plan = build(withStickers([stk({ emoji })]));
      expect("stickers" in plan, `excluded ${JSON.stringify(emoji)}`).toBe(false);
      expect(plan.version, `excluded ${JSON.stringify(emoji)}`).toBe(1);
    }
    // 全件除外なら ST-B-03 と同じ v1
    expect(text(build(withStickers(excluded.map((emoji) => stk({ emoji })))))).toBe(text(build(plain())));

    for (const emoji of [sixtyFour, "❤️", "👨‍👩‍👧‍👦", " 🔥 ", "a".repeat(64)]) {
      expect(one({ emoji }).emoji, JSON.stringify(emoji)).toBe(emoji);
    }
  });

  it("ST-B-05 非有限・型違いは既定値", () => {
    for (const scale of [Number.NaN, Number.POSITIVE_INFINITY, "2"]) expect(one({ scale }).scale, String(scale)).toBe(1);
    expect(one({ rotation: Number.NaN }).rotationDeg).toBe(0);
    expect(one({ startTime: Number.NaN }).start).toBe(0);
    for (const endTime of [Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      expect(one({ endTime }).end, String(endTime)).toBe(10);
    }
    expect(one({ startTime: Number.NaN, endTime: Number.POSITIVE_INFINITY })).toMatchObject({ start: 0, end: 10 });
  });

  it("ST-B-06 scale: 0 以下は除外、[0.1, 10] にクランプ", () => {
    for (const scale of [0, -1]) {
      const plan = build(withStickers([stk({ scale })]));
      expect("stickers" in plan, String(scale)).toBe(false);
      expect(plan.version, String(scale)).toBe(1);
    }
    expect(one({ scale: 0.05 }).scale).toBe(0.1);
    expect(one({ scale: 25 }).scale).toBe(10);
    for (const scale of [0.1, 10, 1.5]) expect(one({ scale }).scale, String(scale)).toBe(scale);
  });

  it("ST-B-07 rotationDeg: (r % 360) で (-360, 360) に収め、-0 は +0", () => {
    const cases: [number, number][] = [[450, 90], [-450, -90], [359.5, 359.5], [Number.NaN, 0], [90, 90], [-90, -90]];
    for (const [rotation, want] of cases) expect(one({ rotation }).rotationDeg, String(rotation)).toBe(want);
    for (const rotation of [360, -360, 0, -0, 720]) {
      expect(Object.is(one({ rotation }).rotationDeg, 0), String(rotation)).toBe(true);
    }
    const huge = one({ rotation: 1e308 }).rotationDeg;
    expect(Number.isFinite(huge)).toBe(true);
    expect(Math.abs(huge)).toBeLessThan(360);
  });

  it("ST-B-08 可視窓: [0, durationSec] にクリップし、空なら除外", () => {
    expect(one({ startTime: -5, endTime: 25 })).toMatchObject({ start: 0, end: 10 });
    expect(one({ startTime: Number.NaN, endTime: Number.POSITIVE_INFINITY })).toMatchObject({ start: 0, end: 10 });
    expect(one({ startTime: 1.5, endTime: 4.25 })).toMatchObject({ start: 1.5, end: 4.25 });
    expect(Object.is(one({ startTime: -0 }).start, 0)).toBe(true);
    expect(Object.is(one({ startTime: -3 }).start, 0)).toBe(true);
    for (const endTime of [10, 11, 1e9]) expect(one({ endTime }).end, String(endTime)).toBeLessThanOrEqual(10);

    const excluded: Obj[] = [
      { startTime: 10 }, { startTime: 11 }, { startTime: 2, endTime: 2 }, { startTime: 3, endTime: 1 }, { endTime: -1 },
      { endTime: 0 }, { startTime: 9, endTime: 9 },
    ];
    for (const o of excluded) {
      const plan = build(withStickers([stk(o)]));
      expect("stickers" in plan, JSON.stringify(o)).toBe(false);
      expect(plan.version, JSON.stringify(o)).toBe(1);
    }
  });

  it("ST-B-09 要素の除外・id の代替・重複 id", () => {
    const input = [
      null,
      stk({ id: "a" }),
      42,
      stk({ id: "" }),
      "x",
      stk({ id: 5 }),
      [],
      stk({ id: "x".repeat(129) }),
      stk({ id: "\ud83d" }),
      stk({ id: "dup", emoji: "🎉" }),
      stk({ id: "dup", emoji: "❤️" }),
      stk({ id: "y".repeat(128) }),
    ];
    const plan = build(withStickers(input));
    expect(plan.stickers.map((s: any) => s.id)).toStrictEqual([
      "a", "sticker-3", "sticker-5", "sticker-7", "sticker-8", "dup", "dup", "y".repeat(128),
    ]);
    expect(plan.stickers.map((s: any) => s.emoji)).toStrictEqual(["🔥", "🔥", "🔥", "🔥", "🔥", "🎉", "❤️", "🔥"]);
    // 除外された要素も index に数える
    expect(build(withStickers([null, null, stk({ id: 0 })])).stickers[0].id).toBe("sticker-2");
    expect(build(withStickers([stk({ emoji: "" }), stk({ id: undefined })])).stickers[0].id).toBe("sticker-1");
  });

  it("ST-B-10 上限 64 枚・入力を変更しない・出力は別オブジェクト", () => {
    const seventy = Array.from({ length: 70 }, (_, i) => stk({ id: `s${i}`, x: i }));
    const plan = build(withStickers(seventy));
    expect(plan.stickers).toHaveLength(64);
    expect(plan.stickers.map((s: any) => s.id)).toStrictEqual(seventy.slice(0, 64).map((s) => s.id));
    // 無効な要素が混ざっても、残った有効な要素の先頭 64 枚
    const mixed = [...Array.from({ length: 5 }, () => stk({ emoji: "" })), ...seventy];
    expect(build(withStickers(mixed)).stickers.map((s: any) => s.id)).toStrictEqual(seventy.slice(0, 64).map((s) => s.id));
    expect(build(withStickers(seventy.slice(0, 64))).stickers).toHaveLength(64);

    const input = deepFreeze(withStickers([stk({ id: "a" }), stk({ id: "b", x: 10 })]));
    const before = text(input);
    let first: any;
    expect(() => {
      first = build(input);
    }).not.toThrow();
    expect(text(input)).toBe(before);
    expect(first.stickers).toHaveLength(2);
    expect(build(input)).toStrictEqual(first);
    expect(first.stickers[0]).not.toBe((input.stickers as unknown[])[0]);
    expect(first.stickers[1]).not.toBe((input.stickers as unknown[])[1]);
    expect(build(input).stickers[0]).not.toBe(first.stickers[0]);
  });

  it("ST-B-11 requires は厳密昇順で、使用機能と一致する", () => {
    const plan = build(withStickers([stk()], ALL_CLIP, ALL_ROOT));
    expect(plan.requires).toStrictEqual(EIGHT);
    expect(plan.version).toBe(2);
    expect(plan.stickers).toHaveLength(1);

    const lookFreeze = build(withStickers([stk()], { freezeFrameAt: 0.5 }, ALL_ROOT));
    expect(lookFreeze.requires).toStrictEqual(["look.lut33", STICKER, "time.freeze"]);

    // luts があるとき stickers は luts の直前
    expect(plan.luts).toBeDefined();
    expect(Object.keys(plan).slice(-3)).toStrictEqual(["texts", "stickers", "luts"]);
    expect(Object.keys(lookFreeze).slice(-3)).toStrictEqual(["texts", "stickers", "luts"]);
    expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts", "stickers", "luts"]);

    // ステッカーが無ければ overlay.sticker は入らない
    expect(build(withStickers([], ALL_CLIP, ALL_ROOT)).requires).toStrictEqual(EIGHT.filter((name) => name !== STICKER));
  });

  it("ST-B-12 omit overlay.sticker: ステッカーを作らず、他の機能は残る", () => {
    const crop: Obj = { crop: { top: 10, right: 20, bottom: 30, left: 35 } };
    const omit = { omit: [STICKER] };
    const plan = build(withStickers([stk()], crop), S, omit);
    expect(plan.requires).toStrictEqual(["geom.crop"]);
    expect("stickers" in plan).toBe(false);
    expect(plan.version).toBe(2);
    expect(text(plan)).toBe(text(build(plain(crop), S, omit)));

    const only = build(withStickers([stk()]), S, omit);
    expect(only.version).toBe(1);
    expect("stickers" in only).toBe(false);
    expect("requires" in only).toBe(false);
    expect(text(only)).toBe(text(build(plain())));

    // 他の機能を omit してもステッカーは残る
    const keepSticker = build(withStickers([stk()], crop), S, { omit: ["geom.crop"] });
    expect(keepSticker.requires).toStrictEqual([STICKER]);
    expect(keepSticker.stickers).toHaveLength(1);
  });

  it('ST-B-13 omit "v2" と未知名', () => {
    const project = withStickers([stk()], ALL_CLIP, ALL_ROOT);
    const v2 = build(project, S, { omit: "v2" });
    expect(v2.version).toBe(1);
    expect("requires" in v2).toBe(false);
    expect("stickers" in v2).toBe(false);
    expect("luts" in v2).toBe(false);
    expect(text(v2)).toBe(text(build(plain(), S, { omit: "v2" })));
    expect(text(build(withStickers([stk()]), S, { omit: "v2" }))).toBe(text(build(plain())));

    const unknown = build(project, S, { omit: ["zz.unknown"] });
    expect(unknown.requires).toStrictEqual(EIGHT);
    expect(unknown.stickers).toHaveLength(1);
    expect(text(build(project, S, { omit: [] }))).toBe(text(build(project)));
    expect(text(build(project, S, {}))).toBe(text(build(project)));
  });
});

// ---------------------------------------------------------------------------
// ST-B-14 既存互換
// ---------------------------------------------------------------------------

type Golden = { name: string; project: Obj; settings: ExportSettings; planJson: string };

describe("既存互換 (ST-B-14)", () => {
  it("ST-B-14 v1 golden とバイト互換・texts 不変・レガシー経路", () => {
    const goldenPath = join(__dirname, "fixtures", "plan-v1-golden.json");
    expect(existsSync(goldenPath), `plan-v1-golden.json がありません: ${goldenPath}`).toBe(true);
    const { entries } = JSON.parse(readFileSync(goldenPath, "utf8")) as { entries: Golden[] };
    expect(entries.length).toBeGreaterThanOrEqual(12);
    for (const { name, project, settings, planJson } of entries) {
      expect(text(build({ ...project, stickers: [] }, settings)), `${name} (stickers: [])`).toBe(planJson);
      expect(text(build({ ...project, stickers: [stk()] }, settings, { omit: [STICKER] })), `${name} (omit sticker)`).toBe(planJson);
      expect(text(build({ ...project, stickers: [stk(), stk({ id: "b", x: 10 })] }, settings, { omit: "v2" })), `${name} (omit v2)`).toBe(planJson);
    }

    // ステッカーの有無で plan.texts は変わらない
    const overlays = [
      { id: "t1", text: "hello", x: 20, y: 30, fontSize: 30, startTime: 0, endTime: 5 },
      { id: "t2", text: "world", x: 60, y: 70, startTime: 1, endTime: 9 },
    ];
    const without = build(plain({}, { textOverlays: overlays }));
    const withSticker = build(withStickers([stk(), stk({ id: "b", x: 20 })], {}, { textOverlays: overlays }));
    expect(without.texts).toHaveLength(2);
    expect(withSticker.texts).toStrictEqual(without.texts);
    expect(withSticker.stickers).toHaveLength(2);

    // レガシー経路(tracks 無し・videoUri のみ)でもステッカーが出る
    const legacy = { ...base({ tracks: [] }), stickers: [stk()] };
    const legacyPlan = build(legacy);
    expect(legacyPlan.version).toBe(2);
    expect(legacyPlan.requires).toStrictEqual([STICKER]);
    expect(legacyPlan.stickers).toStrictEqual([
      { id: "stk_1", emoji: "🔥", start: 0, end: 3, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 },
    ]);
    const noTracks = base();
    delete noTracks.tracks;
    expect(build({ ...noTracks, stickers: [stk()] }).stickers).toHaveLength(1);
    expect(text(build({ ...base({ tracks: [] }), stickers: [] }))).toBe(text(build(base({ tracks: [] }))));
    expect(build(base({ tracks: [] })).version).toBe(1);

    // トラックの mute / hide / solo はステッカーに影響しない
    const muted = build({ ...base({ tracks: [vtrack([clip("c1")], { isMuted: true, isSolo: true })] }), stickers: [stk()] });
    expect(muted.stickers).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// ST-B-15 共有ベクタ
// ---------------------------------------------------------------------------

interface VectorFile {
  schema: number;
  capabilities: string[];
  supportedFeatures: string[];
  limits: Record<string, number>;
  plans: {
    valid: { id: string; plan: string; stickers: Obj[] }[];
    v1Ignored: { id: string; plan: string }[];
    invalid: { id: string; group: string; expect: string; plan: string }[];
  };
  points: { id: string; x: number; y: number; boxWidth: number; boxHeight: number; scale: number; rotationDeg: number; u: number; v: number; px: number; py: number }[];
  raster: { boxWidth: number; boxHeight: number; scale: number; rasterScale: number }[];
  windows: { start: number; end: number; timeUs: number; visible: boolean }[];
}

describe("共有ベクタ (ST-B-15)", () => {
  it("ST-B-15 sticker-v2.json が SPEC §11 と一致", () => {
    const path = join(process.cwd(), "modules/native-export/test-vectors/sticker-v2.json");
    expect(existsSync(path), "sticker-v2.json がありません。`node scripts/gen-sticker-vectors.mjs` で生成してください").toBe(true);
    const vectors = JSON.parse(readFileSync(path, "utf8")) as VectorFile;

    expect(vectors.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.chroma", "fx.mask", "fx.blur", "fx.mask.poly", ...EIGHT, "layer.multi", "trans.motion", "key.mask"].sort());
    expect(vectors.supportedFeatures).toStrictEqual(["geom.crop", "geom.flip"]);
    expect(vectors.limits).toStrictEqual({
      maxCount: 64, maxEmojiUnits: 64, maxIdUnits: 128, minScale: 0.1, maxScale: 10, maxSizePx: 4096, maxRasterSide: 1024,
    });

    // canonical は ST-B-01 の JSON.stringify(plan) と一致
    const canonical = vectors.plans.valid.find((entry) => entry.id === "canonical");
    expect(canonical, "canonical").toBeDefined();
    expect(canonical!.plan).toBe(text(build(withStickers([stk()]))));
    expect(canonical!.stickers).toStrictEqual([
      { id: "stk_1", emoji: "🔥", start: 0, end: 3, x: 960, y: 540, sizePx: 192, scale: 1, rotationDeg: 0 },
    ]);

    // 必須 id
    const ids = (list: { id: string }[]) => list.map((entry) => entry.id);
    expect(ids(vectors.plans.valid)).toEqual(expect.arrayContaining([
      "canonical", "two_ordered", "with_crop", "with_texts", "bounds_min", "bounds_max", "count_64", "emoji_64_units",
      "id_128_units", "emoji_zwj", "emoji_space", "emoji_multiline", "negative_xy", "dup_root_last_valid", "dup_member_last_valid",
    ]));
    expect(ids(vectors.plans.v1Ignored)).toEqual(expect.arrayContaining(["v1_valid_stickers", "v1_garbage_stickers"]));
    const required: Record<string, string[]> = {
      "requires-mismatch": ["stickers_without_requires", "requires_without_stickers"],
      shape: [
        "stickers_null", "stickers_object", "stickers_empty", "stickers_65", "entry_null", "entry_array", "entry_number",
        ...STICKER_KEYS.map((key) => `missing_${key}`), "extra_key",
      ],
      type: ["emoji_number", "id_number", "x_string", "scale_true", "start_null", "rotation_array"],
      range: [
        "scale_zero", "scale_negative", "scale_below_min", "scale_above_max", "size_zero", "size_negative", "size_above_max",
        "rotation_above", "rotation_below", "start_negative", "end_above_day", "end_equals_start", "end_before_start",
        "emoji_empty", "emoji_65_units", "id_empty", "id_129_units",
      ],
      nonfinite: ["x_1e999", "y_neg_1e999", "scale_1e999", "x_1e39"],
      unicode: ["emoji_lone_high", "emoji_lone_low", "id_lone_high"],
      duplicate: ["dup_root_last_invalid", "dup_member_last_invalid"],
      "version-order": ["unknown_feature_with_bad_stickers", "v2_without_requires"],
    };
    for (const [group, wanted] of Object.entries(required)) {
      const entries = vectors.plans.invalid.filter((entry) => entry.group === group);
      expect(ids(entries), `group ${group}`).toEqual(expect.arrayContaining(wanted));
      for (const entry of entries) {
        expect(entry.expect, entry.id).toBe(group === "version-order" ? "E_PLAN_VERSION" : "E_PLAN_INVALID");
      }
    }
    expect(new Set(vectors.plans.invalid.map((entry) => entry.group))).toStrictEqual(new Set(Object.keys(required)));

    // plans.valid の全 plan は JSON として読め、requires に overlay.sticker を含む
    for (const entry of vectors.plans.valid) {
      const parsed = JSON.parse(entry.plan) as { version: number; requires: string[]; stickers: unknown[] };
      expect(parsed.version, entry.id).toBe(2);
      expect(parsed.requires, entry.id).toContain(STICKER);
      expect(parsed.stickers.length, entry.id).toBeGreaterThanOrEqual(1);
      expect(parsed.stickers.length, entry.id).toBeLessThanOrEqual(64);
    }
    for (const entry of vectors.plans.v1Ignored) expect(JSON.parse(entry.plan).version, entry.id).toBe(1);
    for (const entry of vectors.plans.invalid) expect(() => JSON.parse(entry.plan), entry.id).not.toThrow();
    const count64 = vectors.plans.valid.find((entry) => entry.id === "count_64")!;
    expect(count64.stickers).toHaveLength(64);

    // points(x=100, y=200, boxWidth=40, boxHeight=60, 許容 1e-9)
    const pointRows: [string, number, number, number, number, number, number][] = [
      ["identity_tl", 1, 0, 0, 0, 100, 200],
      ["scale2_tl", 2, 0, 0, 0, 80, 170],
      ["scale2_br", 2, 0, 1, 1, 160, 290],
      ["rot90_tl", 1, 90, 0, 0, 150, 210],
      ["rot180_scale2_tl", 2, 180, 0, 0, 160, 290],
      ["rot_neg90_tr", 1, -90, 1, 0, 90, 210],
      ["center_any", 7.5, 33, 0.5, 0.5, 120, 230],
    ];
    for (const [id, scale, rotationDeg, u, v, px, py] of pointRows) {
      const row = vectors.points.find((entry) => entry.id === id);
      expect(row, `points ${id}`).toBeDefined();
      expect(row).toMatchObject({ x: 100, y: 200, boxWidth: 40, boxHeight: 60, scale, rotationDeg, u, v });
      expect(Math.abs(row!.px - px), `${id} px`).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(row!.py - py), `${id} py`).toBeLessThanOrEqual(1e-9);
    }

    // raster
    const rasterRows: [number, number, number, number][] = [
      [40, 60, 1, 1], [40, 60, 10, 10], [200, 240, 10, 4.266666666666667], [2000, 100, 1, 0.512], [0.5, 0.5, 10, 10],
    ];
    for (const [boxWidth, boxHeight, scale, want] of rasterRows) {
      const row = vectors.raster.find((entry) => entry.boxWidth === boxWidth && entry.boxHeight === boxHeight && entry.scale === scale);
      expect(row, `raster ${boxWidth}x${boxHeight} @${scale}`).toBeDefined();
      expect(Math.abs(row!.rasterScale - want), `raster ${boxWidth}x${boxHeight} @${scale}`).toBeLessThanOrEqual(1e-12);
    }

    // windows
    const windowRows: [number, number, number, boolean][] = [
      [1, 2, 999999, false], [1, 2, 1000000, true], [1, 2, 1999999, true], [1, 2, 2000000, false],
      [0, 0.5, 0, true], [0, 0.5, 500000, false],
      [0.1, 0.3, 100000, true], [0.1, 0.3, 299999, true], [0.1, 0.3, 300000, false],
    ];
    for (const [start, end, timeUs, visible] of windowRows) {
      const row = vectors.windows.find((entry) => entry.start === start && entry.end === end && entry.timeUs === timeUs);
      expect(row, `window [${start}, ${end}) @${timeUs}`).toBeDefined();
      expect(row!.visible, `window [${start}, ${end}) @${timeUs}`).toBe(visible);
    }
  });
});
