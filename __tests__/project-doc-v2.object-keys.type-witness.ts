// AM-14 のコンパイル証人。`pnpm check`(tsc --noEmit)だけで検査し、実行はしない。
// 仕様: .omc/plans/project-doc-v2-prototype-contract.md
import { migrateProject } from "../lib/project/migrate";
import type { JsonValue } from "../lib/project/schema";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;
type ExpectNone<T extends never> = T;

type ObjectMemberName =
  | "constructor"
  | "hasOwnProperty"
  | "isPrototypeOf"
  | "propertyIsEnumerable"
  | "toLocaleString"
  | "toString"
  | "valueOf"
  | "__proto__"
  | "__defineGetter__"
  | "__defineSetter__"
  | "__lookupGetter__"
  | "__lookupSetter__";

type Read<T, K extends PropertyKey> = K extends keyof T ? T[K] : never;

// 読み取り型が unknown と完全一致しないメンバー名。エラー文に該当名が出る。
type NamesNotUnknown<T> = {
  [K in ObjectMemberName]: Equal<Read<T, K>, unknown> extends true ? never : K;
}[ObjectMemberName];

export function objectKeysWitness(input: unknown): void {
  const doc = migrateProject(input).project;

  // ---- 層 1: root ----
  // @ts-expect-error root.hasOwnProperty は unknown
  doc.hasOwnProperty("id");
  // @ts-expect-error root.toString は unknown
  doc.toString();
  // @ts-expect-error root.valueOf は unknown
  doc.valueOf();
  // @ts-expect-error root.toLocaleString は unknown
  doc.toLocaleString();
  // @ts-expect-error root.isPrototypeOf は unknown
  doc.isPrototypeOf(doc);
  // @ts-expect-error root.propertyIsEnumerable は unknown
  doc.propertyIsEnumerable("id");
  // @ts-expect-error root.constructor は unknown
  doc.constructor.name;
  // @ts-expect-error root.__proto__ は unknown
  doc.__proto__.x;

  type RootNames = ExpectNone<NamesNotUnknown<typeof doc>>;
  type RootConstructor = Expect<Equal<typeof doc.constructor, unknown>>;
  type RootToString = Expect<Equal<typeof doc.toString, unknown>>;
  type RootProto = Expect<Equal<typeof doc.__proto__, unknown>>;
  type RootFutureKey = Expect<Equal<typeof doc.futureKey, JsonValue | undefined>>;

  const hasId: boolean = Object.prototype.hasOwnProperty.call(doc, "id");
  const serialized: string = JSON.stringify(doc);

  const track = doc.tracks[0];
  if (track.type === "adjustment") {
    // ---- 層 4: adjustment track ----
    // @ts-expect-error adjustmentTrack.hasOwnProperty は unknown
    track.hasOwnProperty("id");
    // @ts-expect-error adjustmentTrack.toString は unknown
    track.toString();
    type AdjustmentTrackNames = ExpectNone<NamesNotUnknown<typeof track>>;
    type AdjustmentTrackFutureKey = Expect<Equal<typeof track.futureKey, JsonValue | undefined>>;

    // ---- 層 5: adjustment clip ----
    const adjustmentClip = track.clips[0];
    // @ts-expect-error adjustmentClip.hasOwnProperty は unknown
    adjustmentClip.hasOwnProperty("id");
    // @ts-expect-error adjustmentClip.toString は unknown
    adjustmentClip.toString();
    type AdjustmentClipNames = ExpectNone<NamesNotUnknown<typeof adjustmentClip>>;
    type AdjustmentClipFutureKey = Expect<
      Equal<typeof adjustmentClip.futureKey, JsonValue | undefined>
    >;

    // ---- 層 6: effect ----
    const effect = adjustmentClip.effects[0];
    // @ts-expect-error effect.hasOwnProperty は unknown
    effect.hasOwnProperty("id");
    // @ts-expect-error effect.toString は unknown
    effect.toString();
    type EffectNames = ExpectNone<NamesNotUnknown<typeof effect>>;
    type EffectFutureKey = Expect<Equal<typeof effect.futureKey, JsonValue | undefined>>;
  } else {
    // ---- 層 2: media track ----
    // @ts-expect-error mediaTrack.hasOwnProperty は unknown
    track.hasOwnProperty("id");
    // @ts-expect-error mediaTrack.toString は unknown
    track.toString();
    type MediaTrackNames = ExpectNone<NamesNotUnknown<typeof track>>;
    type MediaTrackFutureKey = Expect<Equal<typeof track.futureKey, JsonValue | undefined>>;

    // ---- 層 3: media clip ----
    const mediaClip = track.clips[0];
    // @ts-expect-error mediaClip.hasOwnProperty は unknown
    mediaClip.hasOwnProperty("id");
    // @ts-expect-error mediaClip.toString は unknown
    mediaClip.toString();
    type MediaClipNames = ExpectNone<NamesNotUnknown<typeof mediaClip>>;
    type MediaClipFutureKey = Expect<Equal<typeof mediaClip.futureKey, JsonValue | undefined>>;

    // 層の持ち越し項目を絞り込んだ JsonValue オブジェクト
    const crop = mediaClip.crop;
    if (typeof crop === "object" && crop !== null && !Array.isArray(crop)) {
      // @ts-expect-error crop.hasOwnProperty は unknown
      crop.hasOwnProperty("x");
      // @ts-expect-error crop.toString は unknown
      crop.toString();
      type CropNames = ExpectNone<NamesNotUnknown<typeof crop>>;
    }
  }

  // ---- 層 7: overlay ----
  const overlay = doc.textOverlays[0];
  // @ts-expect-error overlay.hasOwnProperty は unknown
  overlay.hasOwnProperty("id");
  // @ts-expect-error overlay.toString は unknown
  overlay.toString();
  type OverlayNames = ExpectNone<NamesNotUnknown<typeof overlay>>;
  type OverlayFutureKey = Expect<Equal<typeof overlay.futureKey, JsonValue | undefined>>;

  // ---- 持ち越し項目を絞り込んだ JsonValue オブジェクト ----
  const stickers = doc.stickers;
  if (typeof stickers === "object" && stickers !== null && !Array.isArray(stickers)) {
    // @ts-expect-error stickers.hasOwnProperty は unknown
    stickers.hasOwnProperty("x");
    // @ts-expect-error stickers.toString は unknown
    stickers.toString();
    type StickersNames = ExpectNone<NamesNotUnknown<typeof stickers>>;
    type StickersToString = Expect<Equal<typeof stickers.toString, unknown>>;

    // 再帰: さらに一段下のオブジェクト
    const nested = stickers.nested;
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      // @ts-expect-error nested.hasOwnProperty は unknown
      nested.hasOwnProperty("x");
      // @ts-expect-error nested.toString は unknown
      nested.toString();
      type NestedNames = ExpectNone<NamesNotUnknown<typeof nested>>;
    }
  }

  // ---- 未知キーを絞り込んだ JsonValue オブジェクト ----
  const future = doc.futureKey;
  if (typeof future === "object" && future !== null && !Array.isArray(future)) {
    // @ts-expect-error futureKey.hasOwnProperty は unknown
    future.hasOwnProperty("x");
    // @ts-expect-error futureKey.toString は unknown
    future.toString();
    type FutureNames = ExpectNone<NamesNotUnknown<typeof future>>;
  }

  // ---- 配列要素を絞り込んだ JsonValue オブジェクト ----
  const markers = doc.markers;
  if (Array.isArray(markers)) {
    const marker = markers[0];
    if (typeof marker === "object" && marker !== null && !Array.isArray(marker)) {
      // @ts-expect-error marker.hasOwnProperty は unknown
      marker.hasOwnProperty("x");
      // @ts-expect-error marker.toString は unknown
      marker.toString();
      type MarkerNames = ExpectNone<NamesNotUnknown<typeof marker>>;
    }
  }

  // ---- 書き込み側: own 衝突キーを持つリテラルは JsonValue に代入できる ----
  const written: JsonValue = { toString: 1, a: [null] };
  const writtenAll: JsonValue = {
    constructor: "c",
    hasOwnProperty: 7,
    isPrototypeOf: true,
    propertyIsEnumerable: false,
    toLocaleString: null,
    toString: "s",
    valueOf: [1],
    __proto__: { x: 1 },
    __defineGetter__: 1,
    __defineSetter__: 2,
    __lookupGetter__: 3,
    __lookupSetter__: 4,
  };
}
