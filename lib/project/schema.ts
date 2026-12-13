/**
 * ProjectDocV2 の型と、移行の入力に対する構造検査。
 *
 * 型の import は type-only なので、実行時の React Native 依存は持たない。
 */
import { z } from "zod";

/** v1 のルートにだけ存在し、v2 には残さないキー(閉じた集合。これ以外の未知キーは素通しする) */
export const LEGACY_PROJECT_KEYS = [
  "videoUri",
  "duration",
  "trimStart",
  "trimEnd",
  "speed",
  "filter",
  "textOverlay",
  "bgmTrack",
  "effects",
  "colorAdjustments",
] as const;

/** LUT 化できる色パラメータ。vignette と sharpness は独立したエフェクトになる */
export const COLOR_PARAM_KEYS = [
  "brightness",
  "contrast",
  "saturation",
  "exposure",
  "temperature",
  "highlights",
  "shadows",
  "fade",
] as const;

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

/** JSON で表現できる値 */
export type JsonValue = null | boolean | number | string | JsonValue[] | OpaqueFields;

/**
 * `Object.prototype` と同じ名前のキー。型では own の JSON 値と継承されたメンバーを区別できないので、
 * 読み取りは unknown にする。own かどうかは `Object.prototype.hasOwnProperty.call` で確かめる。
 */
type ObjectMemberFields = {
  constructor?: unknown;
  hasOwnProperty?: unknown;
  isPrototypeOf?: unknown;
  propertyIsEnumerable?: unknown;
  toLocaleString?: unknown;
  toString?: unknown;
  valueOf?: unknown;
  __proto__?: unknown;
  __defineGetter__?: unknown;
  __defineSetter__?: unknown;
  __lookupGetter__?: unknown;
  __lookupSetter__?: unknown;
};

/**
 * 移行が型を保証しない項目と未知キー。入力の値を保持しうるので、利用側が自分の境界で検査してから使う。
 * 各層の型は、移行が保証する項目だけを明示する。JsonValue のオブジェクトも同じ型。
 */
type OpaqueFields = { [key: string]: JsonValue | undefined } & ObjectMemberFields;

/** エフェクト固有の項目は、既知の type でも不透明として扱う */
export type StoredEffect = OpaqueFields & {
  id: string;
  type: string;
  enabled: boolean;
};

export type MediaClip = OpaqueFields & {
  id: string;
  sourceUri: string;
  name: string;
  /** null は「長さ不明」 */
  duration: number | null;
  trimStart: number;
  /** null は「長さ不明」 */
  trimEnd: number | null;
  timelineOffset: number;
  speed: number;
  volume: number;
};

export type MediaTrack = OpaqueFields & {
  id: string;
  type: "video" | "audio" | "bgm";
  label: string;
  color: string;
  isMuted: boolean;
  isSolo: boolean;
  volume: number;
  clips: MediaClip[];
};

export type AdjustmentClip = OpaqueFields & {
  id: string;
  timelineOffset: number;
  /** null = 終端まで */
  endTime: number | null;
  effects: StoredEffect[];
};

export type AdjustmentTrack = OpaqueFields & {
  id: string;
  type: "adjustment";
  label: string;
  color: string;
  isHidden: boolean;
  clips: AdjustmentClip[];
};

export type ProjectTrack = MediaTrack | AdjustmentTrack;

export type TextOverlayV2 = OpaqueFields & {
  id: string;
  text: string;
  fontSize: number;
  x: number;
  y: number;
  rotation: number;
  startTime: number;
  /** null は「終端まで」 */
  endTime: number | null;
};

export type ProjectDocV2 = OpaqueFields & {
  schemaVersion: 2;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  thumbnailUri: string | null;
  aspectRatio: string;
  /** 文字サイズの基準キャンバス幅 */
  textRefWidth: number;
  /** 配列順 = 下→上 */
  tracks: ProjectTrack[];
  textOverlays: TextOverlayV2[];
};

// ---------------------------------------------------------------------------
// 構造検査(JSON 正規化後の入力に適用する)
//
// ここで弾くのは「直しようがない形」だけ。フィールド値の修復は migrate.ts が行う。
// 検査にのみ使い、parse 結果は使わない。
// ---------------------------------------------------------------------------

const mediaClipShape = z.looseObject({ id: z.string() });

const adjustmentClipShape = z.looseObject({
  id: z.string(),
  effects: z.array(z.looseObject({ id: z.string(), type: z.string() })).nullish(),
});

const trackShape = z.discriminatedUnion("type", [
  z.looseObject({
    id: z.string(),
    type: z.enum(["video", "audio", "bgm"]),
    clips: z.array(mediaClipShape).nullish(),
  }),
  z.looseObject({
    id: z.string(),
    type: z.literal("adjustment"),
    clips: z.array(adjustmentClipShape).nullish(),
  }),
]);

export const projectStructureSchema = z.looseObject({
  tracks: z.array(trackShape).nullish(),
  textOverlays: z.array(z.looseObject({})).nullish(),
});
