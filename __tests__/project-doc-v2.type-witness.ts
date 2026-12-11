/**
 * ProjectDocV2 型境界のコンパイル証人(AM-7〜AM-11)。
 *
 * `pnpm check`(tsc --noEmit)だけが検査する。ファイル名は Vitest の
 * `*.test.*` / `*.spec.*` に一致せず、どこからも import しないので、
 * ここの関数が実行されることはない。
 *
 * - W-P: `Expect<Equal<A, B>>` と、型が通らなければならない代入。
 * - W-N: 型エラーにならなければならない式。`@ts-expect-error` 1 つにつき 1 式。
 */
import type { TextOverlay, TimelineClip, VideoProject } from "../lib/editor-context";
import { migrateProject, type MigrationReport } from "../lib/project/migrate";
import type { JsonValue, ProjectDocV2, StoredEffect } from "../lib/project/schema";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

type Opaque = JsonValue | undefined;

// ---------------------------------------------------------------------------
// W-P4: migrateProject のシグネチャ
// ---------------------------------------------------------------------------

export type SignatureWitness = [
  Expect<Equal<Parameters<typeof migrateProject>["length"], 1>>,
  Expect<Equal<Parameters<typeof migrateProject>[0], unknown>>,
  Expect<Equal<ReturnType<typeof migrateProject>, { project: ProjectDocV2; report: MigrationReport }>>,
];

export function witnessResult(input: unknown): void {
  const result = migrateProject(input);
  const project: ProjectDocV2 = result.project;
  const report: MigrationReport = result.report;
  void project;
  void report;
}

// ---------------------------------------------------------------------------
// root
// ---------------------------------------------------------------------------

export function witnessRoot(input: unknown): void {
  const doc = migrateProject(input).project;

  // W-P1: 強い項目
  type Strong = [
    Expect<Equal<typeof doc.schemaVersion, 2>>,
    Expect<Equal<typeof doc.id, string>>,
    Expect<Equal<typeof doc.title, string>>,
    Expect<Equal<typeof doc.createdAt, string>>,
    Expect<Equal<typeof doc.updatedAt, string>>,
    Expect<Equal<typeof doc.aspectRatio, string>>,
    Expect<Equal<typeof doc.thumbnailUri, string | null>>,
    Expect<Equal<typeof doc.textRefWidth, number>>,
    Expect<Equal<(typeof doc.tracks)[number]["type"], "video" | "audio" | "bgm" | "adjustment">>,
  ];
  const tracks: readonly unknown[] = doc.tracks;
  const overlays: readonly unknown[] = doc.textOverlays;
  void tracks;
  void overlays;

  // W-P2: 不透明な項目(持ち越し 8 項目と未知キー)
  type OpaqueRoot = [
    Expect<Equal<typeof doc.stickers, Opaque>>,
    Expect<Equal<typeof doc.markers, Opaque>>,
    Expect<Equal<typeof doc.beatMarkers, Opaque>>,
    Expect<Equal<typeof doc.voiceOvers, Opaque>>,
    Expect<Equal<typeof doc.loudnessSettings, Opaque>>,
    Expect<Equal<typeof doc.audioMixerState, Opaque>>,
    Expect<Equal<typeof doc.frameLayout, Opaque>>,
    Expect<Equal<typeof doc.frameSlots, Opaque>>,
    Expect<Equal<typeof doc.futureKey, Opaque>>,
  ];

  // W-N1
  // @ts-expect-error stickers は不透明
  doc.stickers.map(String);
  // @ts-expect-error optional chain でも配列とはみなせない
  doc.stickers?.map(String);
  // @ts-expect-error frameSlots は不透明
  doc.frameSlots.length;
  // @ts-expect-error optional chain でも length は読めない
  doc.frameSlots?.length;
  // @ts-expect-error loudnessSettings は不透明
  doc.loudnessSettings.target;
  // @ts-expect-error optional chain でも target は読めない
  doc.loudnessSettings?.target;
  // @ts-expect-error frameLayout は不透明
  doc.frameLayout.toUpperCase();
  // @ts-expect-error optional chain でも string とはみなせない
  doc.frameLayout?.toUpperCase();

  // W-N6: 絞り込んだ後も要素は無検査にならない
  if (Array.isArray(doc.stickers)) {
    // @ts-expect-error 要素は JsonValue のままで any ではない
    doc.stickers[0].id;
  }

  // W-N7
  // @ts-expect-error v2 文書は v1 の VideoProject ではない
  const legacyProject: VideoProject = doc;
  void legacyProject;
}

// ---------------------------------------------------------------------------
// media track / media clip
// ---------------------------------------------------------------------------

export function witnessMedia(input: unknown): void {
  const doc = migrateProject(input).project;
  const entry = doc.tracks[0];

  if (entry.type !== "adjustment") {
    const track = entry;
    const clip = track.clips[0];

    // W-P1: media track
    type StrongTrack = [
      Expect<Equal<typeof track.id, string>>,
      Expect<Equal<typeof track.label, string>>,
      Expect<Equal<typeof track.color, string>>,
      Expect<Equal<typeof track.type, "video" | "audio" | "bgm">>,
      Expect<Equal<typeof track.isMuted, boolean>>,
      Expect<Equal<typeof track.isSolo, boolean>>,
      Expect<Equal<typeof track.volume, number>>,
    ];

    // W-P1: media clip
    type StrongClip = [
      Expect<Equal<typeof clip.id, string>>,
      Expect<Equal<typeof clip.sourceUri, string>>,
      Expect<Equal<typeof clip.name, string>>,
      Expect<Equal<typeof clip.trimStart, number>>,
      Expect<Equal<typeof clip.timelineOffset, number>>,
      Expect<Equal<typeof clip.speed, number>>,
      Expect<Equal<typeof clip.volume, number>>,
      Expect<Equal<typeof clip.duration, number | null>>,
      Expect<Equal<typeof clip.trimEnd, number | null>>,
    ];

    // W-P2: media track / clip の不透明項目
    type OpaqueMedia = [
      Expect<Equal<typeof track.isHidden, Opaque>>,
      Expect<Equal<typeof track.futureKey, Opaque>>,
      Expect<Equal<typeof clip.effects, Opaque>>,
      Expect<Equal<typeof clip.linkGroupId, Opaque>>,
      Expect<Equal<typeof clip.transition, Opaque>>,
      Expect<Equal<typeof clip.keyframes, Opaque>>,
      Expect<Equal<typeof clip.speedCurve, Opaque>>,
      Expect<Equal<typeof clip.isReversed, Opaque>>,
      Expect<Equal<typeof clip.freezeFrameAt, Opaque>>,
      Expect<Equal<typeof clip.chromaKey, Opaque>>,
      Expect<Equal<typeof clip.blendMode, Opaque>>,
      Expect<Equal<typeof clip.isStabilized, Opaque>>,
      Expect<Equal<typeof clip.isFlippedH, Opaque>>,
      Expect<Equal<typeof clip.isFlippedV, Opaque>>,
      Expect<Equal<typeof clip.crop, Opaque>>,
      Expect<Equal<typeof clip.masks, Opaque>>,
      Expect<Equal<typeof clip.futureKey, Opaque>>,
    ];

    // W-N2
    // @ts-expect-error crop は不透明
    clip.crop.bottom;
    // @ts-expect-error crop.bottom は数値と保証されない
    clip.crop?.bottom.toFixed();
    // @ts-expect-error keyframes は不透明
    clip.keyframes[0];
    // @ts-expect-error keyframes は配列と保証されない
    clip.keyframes?.map(String);
    // @ts-expect-error transition は不透明
    clip.transition.type;
    // @ts-expect-error optional chain でも type は読めない
    clip.transition?.type;
    // @ts-expect-error freezeFrameAt は不透明
    clip.freezeFrameAt.toFixed();
    // @ts-expect-error optional chain でも数値とはみなせない
    clip.freezeFrameAt?.toFixed();
    // @ts-expect-error linkGroupId は不透明
    clip.linkGroupId.length;
    // @ts-expect-error optional chain でも length は読めない
    clip.linkGroupId?.length;
    // @ts-expect-error media clip の effects は不透明
    clip.effects.map(String);
    // @ts-expect-error optional chain でも配列とはみなせない
    clip.effects?.map(String);
    // @ts-expect-error isReversed は boolean と保証されない
    const reversed: boolean = clip.isReversed;
    // @ts-expect-error undefined を許しても boolean ではない
    const maybeReversed: boolean | undefined = clip.isReversed;
    void reversed;
    void maybeReversed;

    // W-N3
    // @ts-expect-error media track の isHidden は boolean と保証されない
    const hidden: boolean = track.isHidden;
    // @ts-expect-error undefined を許しても boolean ではない
    const maybeHidden: boolean | undefined = track.isHidden;
    void hidden;
    void maybeHidden;

    // 絞り込み後の安全性(W-N6 と同じ性質を clip 側でも確認する)
    if (Array.isArray(clip.effects)) {
      // @ts-expect-error 要素は JsonValue のままで any ではない
      clip.effects[0].type;
    }
    if (Array.isArray(clip.keyframes)) {
      // @ts-expect-error 要素は JsonValue のままで any ではない
      clip.keyframes[0].time;
    }
    if (typeof clip.crop === "object" && clip.crop !== null && !Array.isArray(clip.crop)) {
      // @ts-expect-error object に絞っても中の値は数値と保証されない
      clip.crop.bottom.toFixed();
    }

    // W-P3
    if (typeof clip.linkGroupId === "string") {
      const narrowed = clip.linkGroupId;
      type Narrowed = Expect<Equal<typeof narrowed, string>>;
      const linkGroupId: string = clip.linkGroupId;
      clip.linkGroupId.toUpperCase();
      void linkGroupId;
    }

    // W-N7
    // @ts-expect-error v2 の media clip は v1 の TimelineClip ではない
    const legacyClip: TimelineClip = clip;
    void legacyClip;
  }
}

// ---------------------------------------------------------------------------
// text overlay
// ---------------------------------------------------------------------------

export function witnessOverlay(input: unknown): void {
  const doc = migrateProject(input).project;
  const o = doc.textOverlays[0];

  // W-P1
  type Strong = [
    Expect<Equal<typeof o.id, string>>,
    Expect<Equal<typeof o.text, string>>,
    Expect<Equal<typeof o.fontSize, number>>,
    Expect<Equal<typeof o.x, number>>,
    Expect<Equal<typeof o.y, number>>,
    Expect<Equal<typeof o.rotation, number>>,
    Expect<Equal<typeof o.startTime, number>>,
    Expect<Equal<typeof o.endTime, number | null>>,
  ];

  // W-P2
  type OpaqueOverlay = [
    Expect<Equal<typeof o.color, Opaque>>,
    Expect<Equal<typeof o.position, Opaque>>,
    Expect<Equal<typeof o.bold, Opaque>>,
    Expect<Equal<typeof o.italic, Opaque>>,
    Expect<Equal<typeof o.fontFamily, Opaque>>,
    Expect<Equal<typeof o.alignment, Opaque>>,
    Expect<Equal<typeof o.letterSpacing, Opaque>>,
    Expect<Equal<typeof o.lineHeight, Opaque>>,
    Expect<Equal<typeof o.outline, Opaque>>,
    Expect<Equal<typeof o.shadow, Opaque>>,
    Expect<Equal<typeof o.background, Opaque>>,
    Expect<Equal<typeof o.animationIn, Opaque>>,
    Expect<Equal<typeof o.animationOut, Opaque>>,
    Expect<Equal<typeof o.futureKey, Opaque>>,
  ];

  // W-N4
  // @ts-expect-error color は不透明
  o.color.length;
  // @ts-expect-error optional chain でも length は読めない
  o.color?.length;
  // @ts-expect-error bold は boolean と保証されない
  const bold: boolean = o.bold;
  // @ts-expect-error undefined を許しても boolean ではない
  const maybeBold: boolean | undefined = o.bold;
  // @ts-expect-error position はリテラル union と保証されない
  const position: "top" | "center" | "bottom" = o.position;
  // @ts-expect-error undefined を許してもリテラル union ではない
  const maybePosition: "top" | "center" | "bottom" | undefined = o.position;
  // @ts-expect-error outline は不透明
  o.outline.width;
  // @ts-expect-error optional chain でも width は読めない
  o.outline?.width;
  // @ts-expect-error fontFamily は不透明
  o.fontFamily.length;
  // @ts-expect-error optional chain でも length は読めない
  o.fontFamily?.length;
  void bold;
  void maybeBold;
  void position;
  void maybePosition;

  // W-P3
  if (typeof o.color === "string") {
    const narrowed = o.color;
    type Narrowed = Expect<Equal<typeof narrowed, string>>;
    const color: string = o.color;
    o.color.toUpperCase();
    void color;
  }

  // W-N7
  // @ts-expect-error v2 の overlay は v1 の TextOverlay ではない
  const legacyOverlay: TextOverlay = o;
  void legacyOverlay;
}

// ---------------------------------------------------------------------------
// adjustment track / clip / effect
// ---------------------------------------------------------------------------

export function witnessAdjustment(input: unknown): void {
  const doc = migrateProject(input).project;
  const entry = doc.tracks[0];

  if (entry.type === "adjustment") {
    const track = entry;
    const clip = track.clips[0];
    const e = clip.effects[0];

    // W-P1: adjustment track / clip / effect
    type StrongTrack = [
      Expect<Equal<typeof track.id, string>>,
      Expect<Equal<typeof track.label, string>>,
      Expect<Equal<typeof track.color, string>>,
      Expect<Equal<typeof track.type, "adjustment">>,
      Expect<Equal<typeof track.isHidden, boolean>>,
    ];
    type StrongClip = [
      Expect<Equal<typeof clip.id, string>>,
      Expect<Equal<typeof clip.timelineOffset, number>>,
      Expect<Equal<typeof clip.endTime, number | null>>,
      Expect<Equal<typeof clip.effects, StoredEffect[]>>,
    ];
    type StrongEffect = [
      Expect<Equal<typeof e.id, string>>,
      Expect<Equal<typeof e.type, string>>,
      Expect<Equal<typeof e.enabled, boolean>>,
    ];
    // AM-9: 文書から到達するエフェクトは StoredEffect の 1 種類だけ
    type SingleEffectType = Expect<Equal<typeof e, StoredEffect>>;

    // W-P2: 未知キーと effect の残り全部
    type OpaqueAdjustment = [
      Expect<Equal<typeof track.futureKey, Opaque>>,
      Expect<Equal<typeof clip.futureKey, Opaque>>,
      Expect<Equal<typeof e.presetId, Opaque>>,
      Expect<Equal<typeof e.lutUri, Opaque>>,
      Expect<Equal<typeof e.fx, Opaque>>,
      Expect<Equal<typeof e.intensity, Opaque>>,
      Expect<Equal<typeof e.amount, Opaque>>,
      Expect<Equal<typeof e.params, Opaque>>,
      Expect<Equal<typeof e.futureKey, Opaque>>,
    ];

    // W-N5
    // @ts-expect-error presetId は不透明
    e.presetId.length;
    // @ts-expect-error optional chain でも length は読めない
    e.presetId?.length;
    if (e.type === "preset") {
      // @ts-expect-error type の比較では presetId は string にならない
      const presetId: string = e.presetId;
      // @ts-expect-error type の比較では intensity は number にならない
      const intensity: number = e.intensity;
      void presetId;
      void intensity;
    }
    if (e.type === "color") {
      // @ts-expect-error type の比較では params は object にならない
      e.params.brightness;
      // @ts-expect-error optional chain でも brightness は読めない
      e.params?.brightness;
    }
    // Effect が export されていなくても、この行は型エラーになる
    // @ts-expect-error StoredEffect はドメイン union の Effect に代入できない
    const domainEffect: import("../lib/project/schema").Effect = e;
    void domainEffect;
  }
}

// AM-9: UnknownEffect は export しない
// @ts-expect-error UnknownEffect の export は削除されている
export type RemovedUnknownEffect = import("../lib/project/schema").UnknownEffect;
