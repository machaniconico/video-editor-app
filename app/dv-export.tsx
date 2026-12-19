import { Directory, File, Paths } from "expo-file-system";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState, DevSettings, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { ScreenContainer } from "@/components/screen-container";
import { useColors } from "@/hooks/use-colors";
import { loadAudioWaveform } from "@/lib/audio-waveform";
import { DEFAULT_COLOR_ADJUSTMENTS, type AdjustmentLayer, type TimelineClip, type VideoProject } from "@/lib/editor-context";
import { resolveDuckingSpeechIntervals } from "@/lib/export-ducking";
import type { ExportSettings } from "@/lib/export-service";
import type { FrameImage } from "@/lib/preview/paused-frame";
import { buildRenderPlan, PlanError, planDuckSources, type ReverseRequest } from "@/lib/render-plan";
import { reverseRequestKey } from "@/lib/render-plan/reverse";
import type { AudioSegment, RenderPlan, StickerLayer, TextLayer, VideoSegment } from "@/lib/render-plan/types";
import NativeExport from "@/modules/native-export";
import geomVectors from "@/modules/native-export/test-vectors/geom-v2-dv.json";
import lookVectors from "@/modules/native-export/test-vectors/look-v2-dv.json";

type KeyVectors = typeof import("@/modules/native-export/test-vectors/key-v2-dv.json");
const keyVectors: Pick<KeyVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/key-v2-dv.json") : { cases: [], frameCases: [] };
type TransformVectors = typeof import("@/modules/native-export/test-vectors/transform-v2-dv.json");
const transformVectors: Pick<TransformVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/transform-v2-dv.json") : { cases: [], frameCases: [] };
type TransitionVectors = typeof import("@/modules/native-export/test-vectors/transition-v2-dv.json");
const transitionVectors: Pick<TransitionVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/transition-v2-dv.json") : { cases: [], frameCases: [] };
type MotionVectors = typeof import("@/modules/native-export/test-vectors/transition-motion-v2-dv.json");
const motionVectors: Pick<MotionVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/transition-motion-v2-dv.json") : { cases: [], frameCases: [] };
type ChromaVectors = typeof import("@/modules/native-export/test-vectors/chroma-v2-dv.json");
const chromaVectors: Pick<ChromaVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/chroma-v2-dv.json") : { cases: [], frameCases: [] };
type LayerMultiVectors = typeof import("@/modules/native-export/test-vectors/layer-multi-v2-dv.json");
const layerMultiVectors: Pick<LayerMultiVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/layer-multi-v2-dv.json") : { cases: [], frameCases: [] };
type MaskVectors = typeof import("@/modules/native-export/test-vectors/mask-v2-dv.json");
const maskVectors: Pick<MaskVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/mask-v2-dv.json") : { cases: [], frameCases: [] };
type BlendVectors = typeof import("@/modules/native-export/test-vectors/blend-v2-dv.json");
const blendVectors: Pick<BlendVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/blend-v2-dv.json") : { cases: [], frameCases: [] };
type AudioFxVectors = typeof import("@/modules/native-export/test-vectors/audio-fx-v2-dv.json");
const audioFxVectors: Pick<AudioFxVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/audio-fx-v2-dv.json") : { cases: [], frameCases: [] };
type AudioDuckVectors = typeof import("@/modules/native-export/test-vectors/audio-duck-v2-dv.json");
const audioDuckVectors: Pick<AudioDuckVectors, "cases" | "frameCases"> =
  __DEV__ ? require("@/modules/native-export/test-vectors/audio-duck-v2-dv.json") : { cases: [], frameCases: [] };

function stickerCases() {
  const duration = 3;
  const block = (id: string, overrides: Partial<StickerLayer> = {}): StickerLayer => ({
    id, emoji: "█", start: 0, end: duration, x: 112, y: 84, sizePx: 64, scale: 1, rotationDeg: 0,
    ...overrides,
  });
  const text = (layer: StickerLayer, overrides: Partial<TextLayer> = {}): TextLayer => ({
    id: layer.id, text: layer.emoji, start: layer.start, end: layer.end, x: layer.x, y: layer.y,
    fontSizePx: layer.sizePx, rotationDeg: 0, fontFamily: null, bold: false, italic: false,
    align: "left", letterSpacingPx: 0, lineHeight: 1, color: [0, 0, 0, 1],
    ...overrides,
  });
  const fixture = (id: string, suffix: string, stickers: StickerLayer[], texts: TextLayer[] = []) => {
    const plan: RenderPlan = {
      version: 2, requires: ["overlay.sticker"],
      output: {
        width: 1280, height: 720, fps: 30, videoCodec: "h264", videoBitrate: 8_000_000,
        audioBitrate: 128_000, audioSampleRate: 48000, audioChannels: 2,
        durationSec: duration, background: [0, 0, 0, 1],
      },
      videoLayers: [{
        id: "video",
        segments: [{
          clipId: "white", uri: "file://{DIR}/white.mp4", start: 0, end: duration,
          sourceIn: 0, sourceOut: duration, speed: 1, fit: "contain",
        }],
      }],
      audioLayers: [], texts, stickers,
    };
    return { id, name: `sticker_${suffix}`, plan };
  };
  const flame = block("flame", { emoji: "🔥", end: 1 });
  return [
    fixture("ST-DV-01", "pos", [block("position")]),
    fixture("ST-DV-02", "scale_rot", [
      block("base", { end: 1 }),
      block("double", { start: 1, scale: 2 }),
      block("tall", { emoji: "█\n█", y: 300, end: 2 }),
      block("turned", { emoji: "█\n█", y: 300, start: 2, rotationDeg: 90 }),
    ]),
    fixture("ST-DV-03", "window", [block("timed", { start: 1, end: 2 })]),
    fixture("ST-DV-04", "order", [
      // The first second supplies unobscured reference pixels for all three overlaps.
      block("above-text", { start: 1 }),
      block("pair-flame", { emoji: "🔥", x: 308, y: 104 }),
      block("pair-block", { x: 300, y: 96, sizePx: 80, start: 1 }),
      ...[80, 152, 224].map((x, i) => block(`filler-${i}`, { x, y: 320, sizePx: 48 })),
      // Android chunks the combined text/sticker list. With one text, these are overlays 8 and 9.
      block("boundary-block", { x: 480, y: 96, sizePx: 80 }),
      block("boundary-flame", { emoji: "🔥", x: 488, y: 104, start: 1 }),
      block("filler-last", { x: 296, y: 320, sizePx: 48 }),
    ], [text(block("white-text"), {
      x: 100, y: 72, color: [1, 1, 1, 1],
      background: { color: [0.4, 0.4, 0.4, 1], padH: 12, padV: 12, radiusPx: 0 },
    })]),
    fixture("ST-DV-05", "emoji", [flame], [text(flame, { id: "flame-text", start: 1, end: duration })]),
  ];
}

function blurCases() {
  const duration = 3;
  const fixture = (id: string, name: string, mode?: NonNullable<VideoSegment["blur"]>["mode"], maskRegion = false) => {
    const segment: VideoSegment = {
      clipId: "mask-quad", uri: "file://{DIR}/mask-quad.mp4", start: 0, end: duration,
      sourceIn: 0, sourceOut: duration, speed: 1, fit: "contain",
    };
    const plan: RenderPlan = {
      version: 1,
      output: {
        width: 1280, height: 720, fps: 30, videoCodec: "h264", videoBitrate: 4_000_000,
        audioBitrate: 128_000, audioSampleRate: 48000, audioChannels: 2,
        durationSec: duration, background: [0, 0, 0, 1],
      },
      videoLayers: [{ id: "video", segments: [segment] }],
      audioLayers: [], texts: [],
    };
    if (mode) {
      plan.version = 2;
      plan.requires = ["fx.blur"];
      segment.blur = { mode, intensity: 100 };
      if (maskRegion) {
        plan.requires.push("fx.mask");
        segment.blur.target = "mask";
        segment.masks = [{ shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 0, inverted: false }];
      }
    }
    return { id, name, plan };
  };
  return [
    fixture("BL-DV-00", "control_quad"),
    fixture("BL-DV-01", "r_gauss_int_step_clip", "gaussian"),
    fixture("BL-DV-02", "r_mosaic_clip", "mosaic"),
    fixture("BL-DV-03", "r_gauss_mask_rect", "gaussian", true),
    fixture("BL-DV-04", "r_mosaic_mask_rect", "mosaic", true),
  ];
}

function adjustCases() {
  const settings: ExportSettings = { quality: "medium", fps: 30, codec: "h264" };
  const clip = (name: string, overrides: Partial<TimelineClip> = {}): TimelineClip => ({
    id: name, name, sourceUri: `file://{DIR}/${name}.mp4`, duration: 8,
    trimStart: 0, trimEnd: 8, timelineOffset: 0, speed: 1, volume: 1,
    ...overrides,
  });
  const warm = (startTime: number, endTime: number): AdjustmentLayer => ({
    id: "warm", label: "Warm", startTime, endTime, isVisible: true,
    filter: { id: "warm", name: "Warm", intensity: 100 },
    colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS },
  });
  const fixture = (id: string, suffix: string, clips: TimelineClip[], layer?: AdjustmentLayer) => {
    const name = `adjust_${suffix}`;
    const project: VideoProject = {
      id: name, title: name, videoUri: clips[0].sourceUri, thumbnailUri: null, duration: 8,
      createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 8, speed: 1, filter: null,
      bgmTrack: null, textOverlay: null, textOverlays: [], aspectRatio: "16:9",
      frameLayout: "single", frameSlots: [], adjustmentLayers: layer ? [layer] : [],
      tracks: [{ id: "video", label: "Video", type: "video", clips, isMuted: false, isSolo: false, volume: 1, color: "" }],
    };
    return { id, name, build: { project, settings } };
  };
  const counter = clip("counter", { volume: 0 });
  const tone = clip("tone_a");
  const fade = [
    { ...tone, trimEnd: 4 },
    clip("tone_b", { trimEnd: 4, timelineOffset: 4, transition: { type: "fade", duration: 1 } }),
  ];
  const slow = { ...counter, speed: 0.25, trimEnd: 2 };
  return [
    fixture("DV-AE-01 control", "base", [counter]),
    fixture("DV-AE-01", "01", [counter], warm(2, 6)),
    fixture("DV-AE-02 control", "02_base", [tone]),
    fixture("DV-AE-02", "02", [tone], warm(2, 6)),
    fixture("DV-AE-03", "03", [{ ...counter, freezeFrameAt: 3 }], warm(2, 6)),
    fixture("DV-AE-04 control", "04_base", fade),
    fixture("DV-AE-04", "04", fade, warm(2, 6)),
    fixture("DV-AE-05 control", "05_base", [slow]),
    fixture("DV-AE-05", "05", [slow], warm(2, 2.0625)),
    // The fixture video ends at 7.8s and its audio/container ends at 8s.
    fixture("DV-AE-06", "06", [clip("short_video")], warm(7.875, 8)),
  ];
}

const planVectors = {
  transform: transformVectors,
  transition: transitionVectors,
  "trans-motion": motionVectors,
  "audio-fx": audioFxVectors,
  "audio-duck": audioDuckVectors,
  chroma: chromaVectors,
  blend: blendVectors,
  mask: maskVectors,
  "layer-multi": layerMultiVectors,
  sticker: { cases: __DEV__ ? stickerCases() : [], frameCases: [] },
  blur: { cases: __DEV__ ? blurCases() : [], frameCases: [] },
  adjust: { cases: __DEV__ ? adjustCases() : [], frameCases: [] },
};
type ReverseDirectCase = {
  id: string;
  name: string;
  input: string;
  inUs: number;
  outUs: number;
  existingContent?: string;
  cancelAfterMs?: number;
  retry?: string;
  busyWith?: string;
};
type ReverseExportCase = {
  id: string;
  name: string;
  clips: Partial<TimelineClip>[];
  text?: VideoProject["textOverlays"][number];
  freezeReference?: string;
};
const reverseVectors: {
  directCases: (ReverseDirectCase | { id: string; name: string; repeat: string })[];
  exportCases: ReverseExportCase[];
  settings: ExportSettings;
} | null = __DEV__ ? require("@/modules/native-export/test-vectors/reverse-v2-dv.json") : null;

// The LUT tables are large and only this development screen needs them. A conditional require, unlike
// an import, leaves them out of release bundles.
const lookBlobs: Record<string, { id: string; data?: string }> = __DEV__
  ? require("@/modules/native-export/test-vectors/look-v2.json").blobs
  : {};
type FreezeEntry = { id: string; name: string; plan: unknown; cancelAfterMs?: number };
const freezeEntries: FreezeEntry[] = __DEV__
  ? require("@/modules/native-export/test-vectors/freeze-v2-dv.json").cases.concat(
      require("@/modules/native-export/test-vectors/freeze-v2-boundary-dv.json").cases,
    )
  : [];

// RenderPlan v2 geometry cases (RG-0..RG-10). The plans live in the shared fixture file, so the device
// run and scripts/dv-geom-check.sh read the same definitions. Output is out_<name>.mp4 / log_<name>.json.
const geomCases = [
  "geom_none", "geom_crop", "geom_crop_h", "geom_crop_v", "geom_crop_hv", "geom_rot_h",
  "geom_eof_hold", "geom_mixed_text", "geom_bad_v1", "geom_unknown_feature",
] as const;
type GeomCase = (typeof geomCases)[number];
const geomButtons: { id: Case; label: string }[] = geomCases.map((id) => {
  const entry = geomVectors.cases.find((candidate) => candidate.name === id);
  return { id, label: entry ? `${entry.id} · ${id}` : id };
});

// RenderPlan v2 look cases (RC-0..RC-14; RC-9 and RC-15 are checks over these outputs and logs).
// Run them with set=look so that scripts/dv-look-check.sh finds everything in Documents/dv-look.
const lookCases = [
  "look_none", "look_identity", "look_dir", "look_dir_crop_h", "look_dir_rot", "look_dir_eof_hold",
  "look_mixed_ref", "look_mixed", "look_two_luts", "look_bad_hash", "look_bad_missing_input",
  "look_declared_only", "look_v1_ignored", "look_built_mono",
] as const;
type LookCase = (typeof lookCases)[number];
const lookButtons: { id: Case; label: string }[] = lookCases.map((id) => {
  const entry = lookVectors.cases.find((candidate) => candidate.name === id);
  return { id, label: entry ? `${entry.id} · ${id}` : id };
});

// RenderPlan v2 freeze cases (RF-0..RF-15, RF-18; the other RF gates are checks over these outputs and
// logs). Run them with set=freeze so that scripts/dv-freeze-check.sh finds everything in Documents/dv-freeze.
const freezeCases = [
  "freeze_ref", "freeze_mid", "freeze_boundary", "freeze_zero", "freeze_last", "freeze_speed", "freeze_short",
  "freeze_after_eof_ref", "freeze_after_eof", "freeze_sparse", "freeze_rot", "freeze_stack", "freeze_mixed_text",
  "freeze_covered", "freeze_at_end", "freeze_unknown_feature", "freeze_bad_missing_input", "freeze_missing_input",
  "freeze_audio_only_source", "freeze_v1_ignored", "freeze_cancel_0", "freeze_cancel_200", "freeze_opengop",
  "freeze_trim_slow_ref", "freeze_trim_slow_a", "freeze_trim_slow_b",
] as const;
type FreezeCase = (typeof freezeCases)[number];
const freezeButtons: { id: Case; label: string }[] = freezeCases.map((id) => {
  const entry = freezeEntries.find((candidate) => candidate.name === id);
  return { id, label: entry ? `${entry.id} · ${id}` : id };
});

type LegacyCase ="A" | "B" | "C" | "L" | "cancel_0" | "cancel_200" | "cancel_1000" | "cancel_3000" | "cancel_90" | "reload"
  | "alpha" | "drift" | "drift10" | "rotation" | "background" | "collision"
  | "trailing_gap" | "source_past_end" | "short_duration_bad_output" | "outside_timeline_bad_output";
type Case = LegacyCase | GeomCase | LookCase | FreezeCase;
type RepeatedCancel = { index: number; delayMs?: number; threshold?: number };
type ProgressEvent = { jobId: string; progress: number; elapsedMs: number };
type Log = {
  capabilities: unknown;
  events: ProgressEvent[];
  result?: { uri: string; durationSec: number };
  error?: { code: string; message: string };
  cancelLatencyMs: number | null;
  filesAfter: string[];
  tempAfter?: string[];
  nextExportOk: boolean | null;
  cancelAtProgress?: number;
  cancelTrigger?: RepeatedCancel;
  cleanupCheck?: { elapsedMs: number; files: string[] };
};

const cases: { id: Case; label: string }[] = [
  { id: "A", label: "A · 字幕・隙間・BGM" },
  { id: "B", label: "B · HEVC" },
  { id: "C", label: "C · 無音" },
  { id: "L", label: "L · 30 秒" },
  { id: "cancel_0", label: "取消 · 0 ms" },
  { id: "cancel_200", label: "取消 · 200 ms" },
  { id: "cancel_1000", label: "取消 · 1,000 ms" },
  { id: "cancel_3000", label: "取消 · 3,000 ms" },
  { id: "cancel_90", label: "取消 · 90%" },
  { id: "reload", label: "JS リロード" },
];
const extraCases = ["alpha", "drift", "drift10", "rotation", "background", "collision",
  "trailing_gap", "source_past_end", "short_duration_bad_output", "outside_timeline_bad_output"] as const;
let runningMeasurement = false;

function isGeomCase(name: Case): name is GeomCase {
  return (geomCases as readonly string[]).includes(name);
}

function isLookCase(name: Case): name is LookCase {
  return (lookCases as readonly string[]).includes(name);
}

function isFreezeCase(name: Case): name is FreezeCase {
  return (freezeCases as readonly string[]).includes(name);
}

function freezeEntry(name: FreezeCase): FreezeEntry {
  const entry = freezeEntries.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`freeze-v2-dv.json has no case ${name}`);
  return entry;
}

// The fixtures name their media as file://{DIR}/<file>. Resolve those against the run directory.
function resolvedJson(dir: Directory, fixture: unknown): string {
  const prefix = "file://{DIR}/";
  return JSON.stringify(fixture, (_key, value: unknown) =>
    typeof value === "string" && value.startsWith(prefix) ? new File(dir, value.slice(prefix.length)).uri : value);
}

function geomPlanJson(dir: Directory, name: GeomCase): string {
  const entry = geomVectors.cases.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`geom-v2-dv.json has no case ${name}`);
  return resolvedJson(dir, entry.plan);
}

// Some plans are templates over the LUT blobs. The placeholders also stand for object keys, so they are
// replaced in the serialised text.
function fillBlobs(template: string, name: string): string {
  const json = template.replace(
    /\{\{(\w+)\.(id|data)(?::set\((\d+),(.)\))?\}\}/g,
    (placeholder, blob: string, field: "id" | "data", index?: string, character?: string) => {
      const value = lookBlobs[blob]?.[field];
      if (value === undefined) throw new Error(`look-v2.json cannot fill ${placeholder}`);
      return index === undefined ? value : value.slice(0, Number(index)) + character + value.slice(Number(index) + 1);
    },
  );
  if (json.includes("{{")) throw new Error(`${name} has an unknown placeholder`);
  return json;
}

function freezePlanJson(dir: Directory, name: FreezeCase): string {
  return fillBlobs(resolvedJson(dir, freezeEntry(name).plan), name);
}

// A look case with `build` runs the real builder on its project instead of using a stored plan.
function lookPlanJson(dir: Directory, name: LookCase): string {
  const entry = lookVectors.cases.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`look-v2-dv.json has no case ${name}`);
  if (entry.build) {
    const project = JSON.parse(resolvedJson(dir, entry.build.project)) as VideoProject;
    return JSON.stringify(buildRenderPlan(project, entry.build.settings as ExportSettings));
  }
  return fillBlobs(resolvedJson(dir, entry.plan), name);
}

function exportPlanJson(dir: Directory, name: Case, repeated: boolean): string {
  if (isGeomCase(name)) return geomPlanJson(dir, name);
  if (isLookCase(name)) return lookPlanJson(dir, name);
  if (isFreezeCase(name)) return freezePlanJson(dir, name);
  return JSON.stringify(fixturePlan(dir, name, repeated));
}

function fixturePlan(dir: Directory, name: LegacyCase, repeated = false): RenderPlan {
  const isComposite = name === "A" || name === "B";
  const segment = (file: string, start: number, sourceOut: number, speed = 1): VideoSegment => ({
    clipId: file, uri: new File(dir, file).uri, start, end: start + sourceOut / speed,
    sourceIn: 0, sourceOut, speed, fit: "contain",
  });
  const a = segment("a.mp4", 0, 4);
  const video = (() => {
    switch (name) {
      case "A":
      case "B": return [a, segment("b.mp4", 5, 3, 2)];
      case "C": return [segment("b.mp4", 0, 3)];
      case "alpha":
      case "trailing_gap":
      case "short_duration_bad_output": return [a];
      case "outside_timeline_bad_output": return [{ ...a, start: 5, end: 6, sourceOut: 1 }];
      case "source_past_end": return [{ ...a, end: 1, sourceIn: 5, sourceOut: 6 }];
      case "drift":
      case "drift10": return Array.from({ length: name === "drift" ? 3 : 10 }, (_, i) =>
        segment(`drift-${i % 3}.mp4`, i, 1));
      case "rotation": return [segment("rotation.mp4", 0, 3)];
      default: return [segment("long.mp4", 0, repeated ? 6 : 30)];
    }
  })();
  const durationSec = name === "trailing_gap" ? 6.5
    : name === "short_duration_bad_output" ? 1e-9
    : name === "outside_timeline_bad_output" ? 4
    : video[video.length - 1].end;
  const audio = (clip: VideoSegment, gain: number): AudioSegment => ({
    ...clip, gain, preservePitch: true,
  });
  const title = (id: string, text: string, start: number, end: number, y: number): TextLayer => ({
    id, text, start, end, x: 64, y, rotationDeg: 0, fontSizePx: 52, fontFamily: null,
    bold: false, italic: false, align: "left", letterSpacingPx: 0, lineHeight: 1,
    color: [1, 1, 1, 1], outline: { color: [0, 0, 0, 1], widthPx: 2 },
    shadow: { color: [0, 0, 0, 0.8], dx: 2, dy: 4, blurPx: 3 },
    background: { color: [0, 0, 0, 0.7], padH: 12, padV: 8, radiusPx: 8 },
  });
  return {
    version: 1,
    output: {
      width: 1280, height: 720, fps: 30, durationSec, videoCodec: name === "B" ? "hevc" : "h264",
      videoBitrate: 4_000_000, audioBitrate: 128_000, audioSampleRate: 48_000, audioChannels: 2,
      background: [0, 0, 0, 1],
    },
    videoLayers: [{ id: "video", segments: video }],
    audioLayers: isComposite ? [
      { id: "clip", kind: "clip", segments: [audio(a, 1), audio(video[1], 1)] },
      { id: "bgm", kind: "bgm", segments: [audio(segment("bgm.m4a", 0, 10), 0.5)] },
    ] : name === "trailing_gap" ? [
      { id: "bgm", kind: "bgm", segments: [audio(segment("bgm.m4a", 0, 6.5), 0.5)] },
    ] : name === "drift" || name === "drift10" ? [
      { id: "clip", kind: "clip", segments: video.map((clip) => audio(clip, 1)) },
    ] : [],
    texts: isComposite ? [
      title("T1", "日本語テスト字幕", 1, 2, 100),
      title("T2", 'He said "hi" 100%: \\', 2.5, 3.5, 220),
      { ...title("T3", "T3", 0, 0.5, 340), rotationDeg: 15 },
    ] : name === "alpha" ? [{
      ...title("alpha", "Alpha", 1, 3, 100),
      outline: undefined, shadow: undefined,
      background: { color: [1, 1, 0, 0.5], padH: 40, padV: 40, radiusPx: 0 },
    }] : [],
  };
}

function errorRecord(error: unknown): NonNullable<Log["error"]> {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "E_UNKNOWN";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function outputFiles(dir: Directory, name: string): string[] {
  return dir.list().map(({ name }) => name)
    .filter((file) => file === `out_${name}.mp4` || file.startsWith(`out_${name}.partial.`));
}

// Everything in the directory where the native exporter writes temporaries: the cache directory on
// Android, tmp on iOS.
function temporaryEntries(): string[] {
  const directory = Platform.OS === "android" ? Paths.cache : new Directory(Paths.document.parentDirectory, "tmp");
  return directory.list().map(({ name }) => name);
}

function VerifyScreen() {
  const colors = useColors();
  const { run: requestedCase, set } = useLocalSearchParams<{ run?: string; set?: string }>();
  const directoryName = typeof set === "string" && /^[a-z0-9-]+$/.test(set) ? `dv-${set}` : "dv";
  const current = useRef<Case | null>(null);
  const lastRequestedCase = useRef<string | undefined>(undefined);
  const [running, setRunning] = useState<Case | null>(null);
  const [status, setStatus] = useState(
    "Documents/dv に a.mp4、b.mp4、bgm.m4a、long.mp4 を配置してください。geom_* と look_* には quad.mp4、quad_rot.mp4、quad_short.mp4 も必要です。freeze_* は set=freeze で開き、Documents/dv-freeze に clock*.mp4 と clock_audio_only.m4a を配置してください。",
  );

  useEffect(() => {
    const dir = new Directory(Paths.document, directoryName);
    const marker = new File(dir, "reload_pending.json");
    if (!marker.exists || !NativeExport || runningMeasurement) return;
    lastRequestedCase.current = "reload";
    const native = NativeExport;
    current.current = "reload";
    runningMeasurement = true;
    setRunning("reload");
    const resume = async () => {
      const log: Log = JSON.parse(await marker.text());
      marker.delete();
      log.filesAfter = outputFiles(dir, "reload");
      const retry = new File(dir, "reload_retry.mp4");
      try {
        log.result = await native.export(JSON.stringify(fixturePlan(dir, "C")), retry.uri, `reload-retry-${Date.now()}`);
        log.nextExportOk = true;
        retry.delete();
      } catch (error) {
        log.nextExportOk = false;
        log.error = errorRecord(error);
      }
      new File(dir, "log_reload.json").write(JSON.stringify(log, null, 2));
      setStatus(`reload · 再書き出し ${log.nextExportOk ? "成功" : "失敗"}`);
    };
    void resume().catch((error: unknown) => setStatus(errorRecord(error).message)).finally(() => {
      current.current = null;
      runningMeasurement = false;
      setRunning(null);
    });
  }, [directoryName]);

  async function run(name: Case, repeat?: RepeatedCancel) {
    if (!NativeExport || current.current || runningMeasurement) return;
    const native = NativeExport;
    current.current = name;
    runningMeasurement = true;
    setRunning(name);
    setStatus(`${name} · 書き出し中…`);
    const log: Log = {
      capabilities: native.capabilities,
      events: [], cancelLatencyMs: null, filesAfter: [], nextExportOk: null,
    };
    const dir = new Directory(Paths.document, directoryName);
    const label = repeat ? `cancel_repeat_${repeat.index}` : name;
    const output = new File(dir, `out_${label}.mp4`);
    const jobId = `dv-${label}-${Date.now()}`;
    if (repeat) log.cancelTrigger = repeat;
    const startedAt = performance.now();
    let cancelAt: number | undefined;
    let cleanupCheck: Promise<Log["cleanupCheck"]> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: ReturnType<typeof native.addListener> | undefined;
    let reloading = false;
    const cancel = () => {
      if (cancelAt !== undefined) return;
      const requestedAt = performance.now();
      cancelAt = requestedAt;
      log.cancelAtProgress = log.events.at(-1)?.progress;
      void native.cancel(jobId);
      if (repeat) {
        cleanupCheck = new Promise((resolve) => {
          setTimeout(() => resolve({
            elapsedMs: performance.now() - requestedAt,
            files: outputFiles(dir, label),
          }), 2000);
        });
      }
    };

    try {
      dir.create({ idempotent: true, intermediates: true });
      if (output.exists) output.delete();
      subscription = native.addListener("onProgress", (event) => {
        if (event.jobId !== jobId) return;
        log.events.push({ ...event, elapsedMs: performance.now() - startedAt });
        const threshold = repeat ? repeat.threshold : name === "cancel_90" ? 0.9 : undefined;
        if (threshold !== undefined && event.progress >= threshold && event.progress < 1) cancel();
        if (name === "collision" && event.progress > 0 && event.progress < 1 && !output.exists) {
          output.create();
          output.write("existing destination");
        }
        if (name === "reload" && !reloading && event.progress > 0 && event.progress < 1) {
          reloading = true;
          new File(dir, "reload_pending.json").write(JSON.stringify(log));
          DevSettings.reload();
        }
      });
      const outputUri = name.endsWith("_bad_output") ? "http://bad" : output.uri;
      const cancelAfterMs = isFreezeCase(name) ? freezeEntry(name).cancelAfterMs : undefined;
      const pending = native.export(exportPlanJson(dir, name, repeat !== undefined), outputUri, jobId);
      if (repeat?.delayMs !== undefined) timer = setTimeout(cancel, repeat.delayMs);
      else if (name === "cancel_0" || cancelAfterMs === 0) cancel();
      else if (cancelAfterMs !== undefined) timer = setTimeout(cancel, cancelAfterMs);
      else if (!repeat && name.startsWith("cancel_") && name !== "cancel_90") {
        timer = setTimeout(cancel, Number(name.slice("cancel_".length)));
      }
      try {
        log.result = await pending;
      } catch (error) {
        log.error = errorRecord(error);
      }
      if (reloading) return;
      if (timer !== undefined) clearTimeout(timer);
      if (cancelAt !== undefined) log.cancelLatencyMs = performance.now() - cancelAt;
      log.filesAfter = outputFiles(dir, label);
      // Listed before any retry, whose start-up sweep would hide a leftover.
      log.tempAfter = temporaryEntries();
      if (name.startsWith("cancel_") || cancelAfterMs !== undefined) {
        const retry = new File(dir, `retry_${label}.mp4`);
        if (retry.exists) retry.delete();
        // The freeze run directory holds only its own media, so retry with the same plan, uncancelled.
        const retryPlan = isFreezeCase(name) ? freezePlanJson(dir, name) : JSON.stringify(fixturePlan(dir, "C"));
        try {
          await native.export(retryPlan, retry.uri, `${jobId}-retry`);
          log.nextExportOk = true;
          retry.delete();
        } catch {
          log.nextExportOk = false;
        }
      }
      if (cleanupCheck) log.cleanupCheck = await cleanupCheck;
      new File(dir, `log_${label}.json`).write(JSON.stringify(log, null, 2));
      setStatus(`${name} · ${log.error?.code ?? "成功"} · 進捗 ${log.events.length} 件`);
    } catch (error) {
      setStatus(errorRecord(error).message);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      subscription?.remove();
      current.current = null;
      runningMeasurement = false;
      setRunning(null);
    }
  }

  useEffect(() => {
    if (!requestedCase || requestedCase === lastRequestedCase.current || current.current || runningMeasurement) return;
    if (requestedCase === "cancel_series_r4b") {
      lastRequestedCase.current = requestedCase;
      const runSeries = async () => {
        // Seeded delays make the request timing reproducible.
        let seed = 0x4b;
        for (let index = 0; index < 30; index++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          await run("cancel_90", { index, delayMs: 20 + seed % 6000 });
        }
        const thresholds = [0.85, 0.88, 0.9, 0.92, 0.94];
        for (let index = 30; index < 45; index++) {
          await run("cancel_90", { index, threshold: thresholds[index % thresholds.length] });
        }
      };
      void runSeries();
      return;
    }
    if (requestedCase === "cancel_series") {
      lastRequestedCase.current = requestedCase;
      const runSeries = async () => {
        // Fixed pseudorandom delays keep the sample reproducible on both platforms.
        const delays = [1374, 638, 2942, 44, 1881, 3520, 247, 2288, 1172, 817];
        for (const [index, delayMs] of delays.entries()) {
          await run("cancel_90", { index, delayMs });
        }
        for (let index = 10; index < 15; index++) {
          await run("cancel_90", { index, threshold: 0.85 });
        }
      };
      void runSeries();
      return;
    }
    const id = cases.find((entry) => entry.id === requestedCase)?.id
      ?? extraCases.find((entry) => entry === requestedCase)
      ?? geomCases.find((entry) => entry === requestedCase)
      ?? lookCases.find((entry) => entry === requestedCase)
      ?? freezeCases.find((entry) => entry === requestedCase);
    if (id) {
      lastRequestedCase.current = requestedCase;
      void run(id);
    }
  });

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>書き出し検証</Text>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>
          {NativeExport ? status : "NativeExport を含む開発ビルドが必要です。"}
        </Text>
        <View style={styles.buttons}>
          {[...cases, ...geomButtons, ...lookButtons, ...freezeButtons].map(({ id, label }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ busy: running === id }}
              disabled={running !== null || !NativeExport}
              key={id}
              onPress={() => void run(id)}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.border },
                (pressed || running !== null || !NativeExport) && { opacity: 0.5 },
              ]}
            >
              <Text style={{ color: colors.foreground }}>{label}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

type KeyExportCase = KeyVectors["cases"][number];
type KeyFrameCase = KeyVectors["frameCases"][number];
type FrameAttempt = { label: string; frameIndex: number; output: string };
type AttemptLog = FrameAttempt & {
  result?: FrameImage;
  error?: NonNullable<Log["error"]>;
  fileExists: boolean;
  elapsedMs: number;
  cancelToSettleMs?: number;
};
type ExportOutcome = Pick<Log, "result" | "error">;
type Snapshot = { after: string; runDir: string[]; tempEntries: string[] };
type KeyNative = NonNullable<typeof NativeExport>;

const keyDirectory = () => new Directory(Paths.document, "dv-key");
const keyMetadata = (native: KeyNative) => ({
  capabilities: native.capabilities ?? null,
  renderFrameVersion: native.renderFrameVersion ?? null,
});
const keyLog = (dir: Directory, name: string) => new File(dir, `log_${name}.json`);
const frameAttempt = (outputName: string, frameIndex: number, label = String(frameIndex)): FrameAttempt =>
  ({ label, frameIndex, output: `frame_${outputName}_${frameIndex}.png` });

function keyExportCase(name: string): KeyExportCase {
  const entry = keyVectors.cases.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown key DV plan ${name}`);
  return entry;
}

function keyPlan(dir: Directory, entry: KeyExportCase, preview?: NonNullable<KeyFrameCase["build"]>): string {
  if (entry.build) {
    const project = JSON.parse(resolvedJson(dir, entry.build.project)) as VideoProject;
    const plan = buildRenderPlan(project, (preview?.settings ?? entry.build.settings) as ExportSettings,
      preview ? { omit: preview.omit } : undefined);
    return JSON.stringify(preview?.clearTextsAndAudio ? { ...plan, texts: [], audioLayers: [] } : plan);
  }
  return fillBlobs(resolvedJson(dir, entry.plan), entry.name);
}

function recordSnapshot(dir: Directory, native: KeyNative, after: string) {
  const file = keyLog(dir, "frame_cleanup");
  const previous: { snapshots: Snapshot[] } = file.exists ? JSON.parse(file.textSync()) : { snapshots: [] };
  const temp = new Directory(Paths.cache, "../../tmp");
  const snapshot: Snapshot = {
    after,
    runDir: dir.list().map(({ name }) => name),
    tempEntries: [...Paths.cache.list(), ...(Platform.OS === "ios" && temp.exists ? temp.list() : [])]
      .map(({ name }) => name),
  };
  file.write(JSON.stringify({
    ...keyMetadata(native),
    snapshots: [...previous.snapshots.filter((entry) => entry.after !== after), snapshot],
  }, null, 2));
}

async function settleKeyExport(native: KeyNative, json: string, output: File, id: string): Promise<ExportOutcome> {
  if (output.exists) output.delete();
  try {
    return { result: await native.export(json, output.uri, id) };
  } catch (error) {
    return { error: errorRecord(error) };
  }
}

async function runKeyFrameCase(
  dir: Directory, native: KeyNative, entry: KeyFrameCase, setStatus: (status: string) => void,
) {
  const renderFrame = native.renderFrame;
  const cancelFrame = native.cancelFrame;
  if (native.renderFrameVersion !== 1 || typeof renderFrame !== "function" || typeof cancelFrame !== "function") {
    throw new Error("renderFrameVersion 1 is unavailable");
  }
  const id = `dv-key-${entry.name}-${Date.now()}`;
  let sequence = 0;
  async function attempt(json: string, spec: FrameAttempt, options?: {
    cancelDelay?: number;
    existingContent?: string;
    reload?: boolean;
  }): Promise<AttemptLog> {
    const file = new File(dir, spec.output);
    if (file.exists) file.delete();
    if (options?.existingContent !== undefined) file.write(options.existingContent);
    const frameId = `${id}-${++sequence}`;
    const startedAt = performance.now();
    let cancelledAt: number | undefined;
    const pending = renderFrame!.call(native, json, spec.frameIndex, file.uri, frameId);
    if (options?.reload) DevSettings.reload();
    const cancel = () => {
      cancelledAt = performance.now();
      void cancelFrame!.call(native, frameId).catch(() => {});
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (options?.cancelDelay === 0) cancel();
    else if (options?.cancelDelay !== undefined) timer = setTimeout(cancel, options.cancelDelay);
    let outcome: Pick<AttemptLog, "result" | "error">;
    try {
      outcome = { result: await pending };
    } catch (error) {
      outcome = { error: errorRecord(error) };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const settledAt = performance.now();
    return {
      ...spec, ...outcome, fileExists: file.exists, elapsedMs: settledAt - startedAt,
      // A request that settles before its scheduled cancellation has zero cancellation wait.
      ...(options?.cancelDelay === undefined ? {} : {
        cancelToSettleMs: cancelledAt === undefined ? 0 : settledAt - cancelledAt,
      }),
    };
  }

  if (entry.name === "frame_cleanup") {
    const marker = new File(dir, "key_frame_reload_pending.json");
    marker.write("{}");
    await attempt(keyPlan(dir, keyExportCase("key_fade_built")), frameAttempt("cleanup_reload", 45), { reload: true });
    return;
  }

  const attempts: AttemptLog[] = [];
  let exportOutcome: ExportOutcome | undefined;
  let progressAtRequest: number | undefined;
  if (entry.targets) {
    for (const target of entry.targets) {
      const json = keyPlan(dir, keyExportCase(target.planCase));
      for (const k of target.frames) {
        attempts.push(await attempt(json, frameAttempt(target.planCase, k, `${target.planCase}:${k}`)));
      }
    }
  } else {
    const name = entry.build?.projectFromCase ?? entry.planCase;
    if (!name) throw new Error(`No plan for ${entry.name}`);
    const json = keyPlan(dir, keyExportCase(name), entry.build);

    if (entry.name === "frame_during_export" && entry.exportOutput && entry.attempts) {
      let pending: Promise<AttemptLog> | undefined;
      const spec = entry.attempts[0];
      const subscription = native.addListener("onProgress", ({ jobId, progress }) => {
        if (jobId !== id || pending || progress < (entry.minProgress ?? 0.1) || progress >= 1) return;
        progressAtRequest = progress;
        pending = attempt(json, spec);
      });
      try {
        exportOutcome = await settleKeyExport(native, json, new File(dir, entry.exportOutput), id);
        if (pending) attempts.push(await pending);
      } finally {
        subscription.remove();
      }
    } else if (entry.name === "frame_cancelled_by_export" && entry.exportOutput && entry.attempts) {
      const [frame, exported] = await Promise.all([
        attempt(json, entry.attempts[0]),
        settleKeyExport(native, json, new File(dir, entry.exportOutput), id),
      ]);
      attempts.push(frame);
      exportOutcome = exported;
    } else if (entry.name === "frame_busy" && entry.attempts) {
      attempts.push(...await Promise.all(entry.attempts.map((spec) => attempt(json, spec))));
    } else if (entry.name === "frame_background" && entry.attempts) {
      setStatus("frame_background · 端末のホーム画面に移動し、この画面に戻ってください");
      const [during, after] = entry.attempts;
      // Keep one request in flight until the tester leaves the app. Preserve the request that
      // straddled the lifecycle transition and run the second assertion only after resuming.
      let backgrounded = false;
      let resume!: () => void;
      const resumed = new Promise<void>((resolve) => { resume = resolve; });
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "background") backgrounded = true;
        if (state === "active" && backgrounded) resume();
      });
      try {
        let first: AttemptLog;
        do {
          first = await attempt(json, during);
          if (!backgrounded && first.error) throw new Error(first.error.message);
        } while (!backgrounded);
        attempts.push(first);
        await resumed;
        attempts.push(await attempt(json, after));
      } finally {
        subscription.remove();
      }
    } else if (entry.pairs) {
      for (const pair of entry.pairs) {
        attempts.push(await attempt(json, pair.cancel, { cancelDelay: pair.delayMs }));
        attempts.push(await attempt(json, pair.next));
      }
    } else if (entry.attempts) {
      for (const spec of entry.attempts) {
        attempts.push(await attempt(json, spec, {
          existingContent: spec.label === "existing_file" ? entry.existingContent : undefined,
        }));
      }
    } else {
      for (const k of entry.frames ?? []) attempts.push(await attempt(json, frameAttempt(entry.name, k)));
    }
  }
  keyLog(dir, entry.name).write(JSON.stringify({
    ...keyMetadata(native), attempts, export: exportOutcome, progressAtRequest,
  }, null, 2));
  const cleanup = keyVectors.frameCases.find((candidate) => candidate.name === "frame_cleanup");
  if (cleanup?.after?.includes(entry.name)) recordSnapshot(dir, native, entry.name);
}

type DuckResolveSpec = { project: unknown; settings: unknown; omit?: string[] };
type BuildOptions = NonNullable<Parameters<typeof buildRenderPlan>[2]>;

// AD-DV-05..08: the same front half as the export runner (SPEC 5.3), with every step logged. The plan sent to
// native.export and its control (the same build without options.duck) are both exported for the checker.
async function runDuckResolve(dir: Directory, native: KeyNative, name: string, spec: DuckResolveSpec, id: string) {
  const project = JSON.parse(resolvedJson(dir, spec.project)) as VideoProject;
  const settings = spec.settings as ExportSettings;
  const started = performance.now();
  const events: { type: "renderReverse" | "readWaveform"; uri: string; atMs: number }[] = [];
  const stamp = (type: "renderReverse" | "readWaveform", uri: string) =>
    events.push({ type, uri: uri.split("/").pop() ?? uri, atMs: performance.now() - started });
  let options: BuildOptions = spec.omit ? { omit: spec.omit } : {};
  const requests: ReverseRequest[] = [];
  try {
    buildRenderPlan(project, settings, options);
  } catch (error) {
    if (!(error instanceof PlanError) || error.code !== "DERIVED_MISSING" || !error.missing?.length) throw error;
    requests.push(...error.missing);
  }
  const files = requests.map((_request, index) => new File(dir, `derived_${name}${index ? `_${index + 1}` : ""}.mp4`));
  for (const file of files) if (file.exists) file.delete();
  const uris = new Map(requests.map((request, index) => [reverseRequestKey(request), files[index].uri]));
  if (requests.length) options = { ...options, derived: (request) => uris.get(reverseRequestKey(request)) };
  const control = buildRenderPlan(project, settings, options);
  const sources = planDuckSources(project, settings, options);
  try {
    for (const [index, request] of requests.entries()) {
      if (native.reverseVersion !== 1 || !native.renderReverse) throw new Error("reverseVersion 1 is unavailable");
      await native.renderReverse(request.uri, request.inUs, request.outUs, files[index].uri, `${id}-derived-${index}`);
      stamp("renderReverse", files[index].uri);
    }
    const speech = await resolveDuckingSpeechIntervals(sources, (uri) => {
      stamp("readWaveform", uri);
      return loadAudioWaveform(uri);
    });
    const plan = speech.length > 0 ? buildRenderPlan(project, settings, { ...options, duck: { speech } }) : control;
    const planJson = JSON.stringify(plan);
    const controlJson = JSON.stringify(control);
    new File(dir, `plan_${name}.json`).write(planJson);
    new File(dir, `plan_${name}_ctl.json`).write(controlJson);
    const outcome = await settleKeyExport(native, planJson, new File(dir, `out_${name}.mp4`), id);
    const controlOutcome = await settleKeyExport(native, controlJson, new File(dir, `out_${name}_ctl.mp4`), `${id}-ctl`);
    return {
      ...outcome, filesAfter: outputFiles(dir, name),
      control: { ...controlOutcome, filesAfter: outputFiles(dir, `${name}_ctl`) },
      resolve: { sources, events, speech, rebuilt: speech.length > 0 },
    };
  } finally {
    for (const file of files) if (file.exists) file.delete();
  }
}

async function runPlanCase(dir: Directory, native: KeyNative, set: keyof typeof planVectors, name: string) {
  const vectors = planVectors[set];
  const frame = vectors.frameCases.find((candidate) => candidate.name === name);
  const entry = vectors.cases.find((candidate) => candidate.name === (frame?.planCase ?? name));
  if (!entry) throw new Error(`Unknown ${set} DV plan ${name}`);
  const logFile = keyLog(dir, name);
  if (logFile.exists) logFile.delete();
  const id = `dv-${set}-${name}-${Date.now()}`;
  let details;
  const duckResolve = (entry as unknown as { resolve?: DuckResolveSpec }).resolve;
  if (duckResolve) {
    details = await runDuckResolve(dir, native, name, duckResolve, id);
  } else if (frame && "plan" in entry) {
    const json = resolvedJson(dir, { ...entry.plan, texts: [] });
    const specs = "frames" in frame
      ? frame.frames.map((index) => frameAttempt(name, index))
      : [{ label: String(frame.frameIndex), frameIndex: frame.frameIndex, output: frame.output }];
    const attempts: AttemptLog[] = [];
    for (const spec of specs) {
      const file = new File(dir, spec.output);
      if (file.exists) file.delete();
      const startedAt = performance.now();
      let outcome: Pick<AttemptLog, "result" | "error">;
      try {
        if (native.renderFrameVersion !== 1 || typeof native.renderFrame !== "function") {
          throw new Error("renderFrameVersion 1 is unavailable");
        }
        const frameId = "frames" in frame ? `${id}-${spec.frameIndex}` : id;
        outcome = { result: await native.renderFrame(json, spec.frameIndex, file.uri, frameId) };
      } catch (error) {
        outcome = { error: errorRecord(error) };
      }
      attempts.push({ ...spec, ...outcome, fileExists: file.exists, elapsedMs: performance.now() - startedAt });
    }
    details = { attempts };
  } else {
    let json: string;
    if ("build" in entry && entry.build) {
      const project = JSON.parse(resolvedJson(dir, entry.build.project)) as VideoProject;
      json = JSON.stringify(buildRenderPlan(project, entry.build.settings as ExportSettings));
      new File(dir, `plan_${name}.json`).write(json);
    } else {
      json = resolvedJson(dir, entry.plan);
    }
    const startedAt = performance.now();
    const outcome = await settleKeyExport(native, json, new File(dir, `out_${name}.mp4`), id);
    details = { ...outcome, elapsedMs: performance.now() - startedAt, filesAfter: outputFiles(dir, name) };
  }
  logFile.write(JSON.stringify({ ...keyMetadata(native), ...details, tempAfter: temporaryEntries() }, null, 2));
}

function reverseProject(dir: Directory, entry: Pick<ReverseExportCase, "name" | "clips" | "text">): VideoProject {
  const videoUri = new File(dir, "clock.mp4").uri;
  const clips = entry.clips.map((clip, index) => ({
    id: `clock-${index}`, name: "clock", duration: 3,
    trimStart: 0, trimEnd: 3, timelineOffset: 0, speed: 1, volume: 1,
    ...clip,
    sourceUri: clip.sourceUri?.startsWith("file://{DIR}/")
      ? new File(dir, clip.sourceUri.slice("file://{DIR}/".length)).uri
      : (clip.sourceUri ?? videoUri),
  }));
  return {
    id: entry.name, title: entry.name, videoUri, thumbnailUri: null, duration: 3, createdAt: "", updatedAt: "",
    trimStart: 0, trimEnd: 3, speed: 1, filter: null, bgmTrack: null, textOverlay: null,
    textOverlays: entry.text ? [entry.text] : [], aspectRatio: "16:9", frameLayout: "single", frameSlots: [],
    tracks: [{ id: "video", label: "Video", type: "video", clips, isMuted: false, isSolo: false, volume: 1, color: "" }],
  };
}

async function runReverseCase(dir: Directory, native: KeyNative, name: string) {
  if (!reverseVectors) throw new Error("Reverse DV vectors are unavailable");
  const { directCases, exportCases, settings } = reverseVectors;
  const direct = directCases.find((entry) => entry.name === name);
  const exported = exportCases.find((entry) => entry.name === name);
  const logFile = keyLog(dir, name);
  if (logFile.exists) logFile.delete();
  const runId = `dv-reverse-${name}-${Date.now()}`;
  const output = new File(dir, `out_${name}.mp4`);
  const derived = (suffix = name) => new File(dir, `derived_${suffix}.mp4`);
  const renderReverse = native.renderReverse;
  const trackedFiles = new Set<string>();
  const observedTemps = new Set<string>();
  const cancel = async (jobId: string) => {
    try { await native.cancel(jobId); } catch (error) { return errorRecord(error); }
  };
  const directInput = (caseName: string) => {
    const entry = directCases.find((candidate) => candidate.name === caseName);
    if (!entry || "repeat" in entry) throw new Error(`No direct input for ${caseName}`);
    return entry;
  };
  const requestOf = ({ input, inUs, outUs }: ReverseDirectCase): ReverseRequest => ({
    uri: new File(dir, input).uri, inUs, outUs,
  });
  const snapshotTemps = (files = dir.list().map(({ name: file }) => file)) => {
    for (const file of [...temporaryEntries(), ...files.filter((file) => file.includes(".partial"))]) {
      observedTemps.add(file);
    }
  };
  const writeLog = (details: object) => {
    const filesAfter = dir.list().map(({ name: file }) => file);
    snapshotTemps(filesAfter);
    logFile.write(JSON.stringify({
      ...keyMetadata(native), reverseVersion: native.reverseVersion ?? null, ...details,
      filesAfter: filesAfter.filter((file) => trackedFiles.has(file)),
      tempAfter: [...observedTemps],
    }, null, 2));
  };
  async function attempt(request: ReverseRequest, file: File, jobId: string) {
    trackedFiles.add(file.name);
    const started = performance.now();
    let outcome: {
      result?: Awaited<ReturnType<NonNullable<KeyNative["renderReverse"]>>>;
      error?: NonNullable<Log["error"]>;
    };
    try {
      if (native.reverseVersion !== 1 || !renderReverse) throw new Error("reverseVersion 1 is unavailable");
      outcome = { result: await renderReverse.call(native, request.uri, request.inUs, request.outUs, file.uri, jobId) };
    } catch (error) {
      outcome = { error: errorRecord(error) };
    }
    return { ...outcome, output: file.name, fileExists: file.exists, elapsedMs: performance.now() - started };
  }
  function prepare(file: File) {
    if (file.exists) file.delete();
    return file;
  }

  try {
    if (direct && "repeat" in direct) {
      const request = requestOf(directInput(direct.repeat));
      const attempts = [await attempt(request, prepare(derived()), runId)];
      snapshotTemps();
      attempts.push(await attempt(request, prepare(derived(`${name}_2`)), `${runId}-2`));
      writeLog({ attempts });
    } else if (direct) {
      const file = prepare(derived());
      if (direct.existingContent !== undefined) file.write(direct.existingContent);
      let settled = false;
      const pending = attempt(requestOf(direct), file, runId).finally(() => { settled = true; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let cancellation: ReturnType<typeof cancel> | undefined;
      let cancelledWhilePending: boolean | undefined;
      let busy;
      const cancelPrimary = () => {
        cancelledWhilePending = !settled;
        cancellation = cancel(runId);
      };
      try {
        if (direct.busyWith) {
          const plan = buildRenderPlan(reverseProject(dir, { name, clips: [{}] }), settings);
          const busyExportFile = new File(dir, `out_${name}_probe.mp4`);
          trackedFiles.add(busyExportFile.name);
          const [exportProbe, reverseProbe] = await Promise.all([
            settleKeyExport(native, JSON.stringify(plan), busyExportFile, `${runId}-export`),
            attempt(requestOf(directInput(direct.busyWith)), prepare(derived(`${name}_probe`)), `${runId}-probe`),
          ]);
          busy = { export: exportProbe, reverse: reverseProbe };
        } else if (direct.cancelAfterMs === 0) {
          cancelPrimary();
        } else if (direct.cancelAfterMs !== undefined) {
          timer = setTimeout(cancelPrimary, direct.cancelAfterMs);
        }
      } finally {
        if (direct.busyWith) cancelPrimary();
      }
      const primary = await pending;
      if (timer !== undefined) clearTimeout(timer);
      const cancelError = await cancellation;
      // The next native job may sweep leaked files, so capture the cancelled job's cleanup now.
      if (direct.retry) snapshotTemps();
      const retry = direct.retry
        ? await attempt(requestOf(directInput(direct.retry)), prepare(derived(`${name}_retry`)), `${runId}-retry`)
        : undefined;
      const existingUnchanged = direct.existingContent !== undefined && file.exists
        ? file.textSync() === direct.existingContent : undefined;
      writeLog({ primary, cancelledWhilePending, cancelError, retry, busy, existingUnchanged });
    } else if (exported) {
      trackedFiles.add(output.name);
      prepare(output);
      const project = reverseProject(dir, exported);
      const requests: ReverseRequest[] = [];
      try {
        buildRenderPlan(project, settings);
      } catch (error) {
        if (!(error instanceof PlanError) || error.code !== "DERIVED_MISSING" || !error.missing?.length) throw error;
        requests.push(...error.missing);
      }
      const files = requests.map((_request, index) => prepare(derived(index === 0 ? name : `${name}_${index + 1}`)));
      const uris = new Map(requests.map((request, index) => [reverseRequestKey(request), files[index].uri]));
      const plan = buildRenderPlan(project, settings, { derived: (request) => uris.get(reverseRequestKey(request)) });
      // RF-10 uses the synthetic DIR LUT, which is not an editor preset. Keep its effect identical.
      if (exported.freezeReference === "RF-10") {
        const reference = JSON.parse(freezePlanJson(dir, "freeze_stack")) as RenderPlan;
        plan.luts = reference.luts;
        plan.requires = reference.requires;
        plan.videoLayers[0].segments[0].look = reference.videoLayers[0].segments[0].look;
      }
      const stages = [];
      let outcome: ExportOutcome;
      try {
        for (const [index, request] of requests.entries()) {
          const stage = await attempt(request, files[index], `${runId}-derived-${index}`);
          stages.push(stage);
          snapshotTemps();
          if (stage.error) throw Object.assign(new Error(stage.error.message), stage.error);
          if (!stage.fileExists || stage.result?.uri !== files[index].uri ||
              !Number.isFinite(stage.result.durationSec) ||
              Math.abs(stage.result.durationSec - (request.outUs - request.inUs) / 1e6) > 1e-6) {
            throw new Error("Invalid derived result");
          }
        }
        outcome = await settleKeyExport(native, JSON.stringify(plan), output, runId);
      } catch (error) {
        outcome = { error: errorRecord(error) };
      } finally {
        for (const file of files) if (file.exists) file.delete();
      }
      writeLog({ ...outcome, planVersion: plan.version, requests, stages });
    } else {
      throw new Error(`Unknown reverse DV case ${name}`);
    }
  } catch (error) {
    writeLog({ error: errorRecord(error) });
    throw error;
  }
}

const proxyCases = [
  { id: "PX-DV-01", name: "balanced", input: "av.mp4", resolution: 720, quality: "balanced" },
  { id: "PX-DV-02", name: "fast", input: "av.mp4", resolution: 480, quality: "fast" },
  { id: "PX-DV-03", name: "portrait", input: "rotated.mp4", resolution: 720, quality: "balanced" },
  { id: "PX-DV-04", name: "silent", input: "silent.mp4", resolution: 720, quality: "balanced" },
  { id: "PX-DV-05", name: "cancel", input: "long.mp4", resolution: 720, quality: "balanced" },
] as const;

async function runProxyCase(dir: Directory, native: KeyNative, name: string) {
  const entry = proxyCases.find((candidate) => candidate.name === name);
  if (!entry) throw new Error(`Unknown proxy DV case ${name}`);
  const { transcodeProxy, proxyVersion } = native;
  const log = keyLog(dir, name);
  if (log.exists) log.delete();
  if (proxyVersion !== 1 || !transcodeProxy) {
    log.write(JSON.stringify({ proxyVersion, error: { code: "E_UNAVAILABLE", message: "proxyVersion 1 is unavailable" } }));
    return;
  }

  const transcode = transcodeProxy.bind(native);
  const runId = `proxy_dv_${name}_${Date.now()}`;
  async function attempt(spec: (typeof proxyCases)[number], jobId: string) {
    const source = new File(dir, spec.input);
    const output = new File(Paths.cache, `${jobId}.mp4`);
    const partial = new File(Paths.cache, `${jobId}.partial.mp4`);
    let settled = false;
    let cancelRequested = false;
    let partialBytesAtCancel = 0;
    let progressAtCancel = 0;
    let cancelError: ReturnType<typeof errorRecord> | undefined;
    const canCancelOnProgress = Platform.OS === "ios";
    const sub = canCancelOnProgress && spec.name === "cancel" && typeof native.addListener === "function"
      ? native.addListener("onProgress", (event) => {
        if (!cancelRequested && event.jobId === jobId && typeof event.progress === "number" && event.progress > progressAtCancel) {
          progressAtCancel = event.progress;
        }
      })
      : undefined;
    try {
      const pending = transcode(source.uri, output.uri, spec.resolution, spec.quality, jobId)
        .then((result) => ({ result, error: undefined }), (error: unknown) => ({ result: undefined, error: errorRecord(error) }))
        .finally(() => { settled = true; });
      if (spec.name === "cancel") {
        // iOS can report encoded frames before AVAssetWriter flushes bytes to the partial file.
        while (!settled && !(partialBytesAtCancel = partial.size ?? 0) && !(canCancelOnProgress && progressAtCancel > 0)) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (!settled) {
          cancelRequested = true;
          try { await native.cancel(jobId); } catch (error) { cancelError = errorRecord(error); }
        }
      }
      const outcome = await pending;
      return { ...outcome, jobId, output: output.name, outputExists: output.exists, partialExists: partial.exists,
        cancelRequested, partialBytesAtCancel, progressAtCancel, cancelError };
    } finally {
      sub?.remove();
    }
  }

  const primary = await attempt(entry, runId);
  const cancelledCleanly = primary.cancelRequested && primary.error?.code === "E_CANCELLED" && !primary.outputExists;
  const completed = primary.result && primary.outputExists && primary.result.sizeBytes > 0;
  const retry = entry.name === "cancel" && !primary.partialExists && !primary.cancelError && (cancelledCleanly || completed)
    ? await attempt(proxyCases[0], `${runId}_retry`)
    : undefined;
  log.write(JSON.stringify({ id: entry.id, proxyVersion, primary, retry }, null, 2));
}

function KeyVerifyScreen({ planSet }: { planSet?: keyof typeof planVectors | "reverse" | "proxy" }) {
  const native = NativeExport;
  const colors = useColors();
  const { run: requestedCase, fixture } = useLocalSearchParams<{ run?: string; fixture?: string }>();
  const lastRequested = useRef<string | undefined>(undefined);
  const [running, setRunning] = useState<string | null>(null);
  const [status, setStatus] = useState(planSet
    ? planSet === "reverse"
      ? "Documents/dv-reverse に逆再生検証フィクスチャを配置してください。"
      : planSet === "proxy"
        ? "Documents/dv-proxy に av.mp4、rotated.mp4、silent.mp4、long.mp4 を配置してください。"
        : planSet === "adjust"
        ? "Documents/dv-adjust に counter.mp4、tone_a.mp4、tone_b.mp4、short_video.mp4 を配置してください。"
        : `Documents/dv-${planSet} に ${planSet === "sticker" ? "white.mp4" : planSet === "audio-fx" ? "tones.mp4" : planSet === "audio-duck" ? "voice.mp4・bed.m4a・silent.mp4" : planSet === "chroma" ? "chroma.mp4" : planSet === "blur" ? "mask-quad.mp4" : planSet === "mask" ? "mask-quad.mp4・mask-base.mp4・chroma.mp4" : planSet === "blend" ? "blend-*.mp4" : planSet === "layer-multi" ? "layer-*.mp4 と chroma.mp4" : "quad.mp4"} を配置してください。`
    : "Documents/dv-key に white.mp4、quad.mp4、quad_short.mp4 を配置してください。");
  const [resumeFailed, setResumeFailed] = useState(false);

  useEffect(() => {
    if (!native || planSet) return;
    const dir = keyDirectory();
    const marker = new File(dir, "key_frame_reload_pending.json");
    if (!marker.exists) return;
    lastRequested.current = "frame_cleanup";
    try {
      const png = new File(dir, "frame_cleanup_reload_45.png");
      if (png.exists) png.delete();
      marker.delete();
      recordSnapshot(dir, native, "reload");
      setStatus("frame_cleanup · 再起動後のファイル一覧を記録しました");
    } catch (error) {
      setResumeFailed(true);
      setStatus(errorRecord(error).message);
    }
  }, [native, planSet]);

  async function run(name: string) {
    if (!native || runningMeasurement) return;
    runningMeasurement = true;
    setRunning(name);
    setStatus(`${name} · 実行中…`);
    try {
      let dir = planSet ? new Directory(Paths.document, `dv-${planSet}`) : keyDirectory();
      if (planSet === "proxy" && typeof fixture === "string" && /^[a-z0-9]+$/.test(fixture)) {
        dir = new Directory(dir, fixture);
      }
      dir.create({ idempotent: true, intermediates: true });
      if (planSet === "reverse") {
        await runReverseCase(dir, native, name);
      } else if (planSet === "proxy") {
        await runProxyCase(dir, native, name);
      } else if (planSet) {
        await runPlanCase(dir, native, planSet, name);
      } else {
        const frame = keyVectors.frameCases.find((entry) => entry.name === name);
        if (frame) {
          await runKeyFrameCase(dir, native, frame, setStatus);
        } else {
          const entry = keyExportCase(name);
          const json = keyPlan(dir, entry);
          const outcome = await settleKeyExport(native, json, new File(dir, `out_${name}.mp4`), `dv-key-${name}-${Date.now()}`);
          keyLog(dir, name).write(JSON.stringify({
            ...keyMetadata(native), ...outcome, filesAfter: outputFiles(dir, name),
            ...(entry.build ? { plan: JSON.parse(json) } : {}),
          }, null, 2));
        }
      }
      setStatus(`${name} · ログを記録しました`);
    } catch (error) {
      setStatus(`${name} · ${errorRecord(error).message}`);
    } finally {
      runningMeasurement = false;
      setRunning(null);
    }
  }

  const vectors = planSet && planSet !== "reverse" && planSet !== "proxy" ? planVectors[planSet] : keyVectors;
  const title = {
    key: "透明度キーフレーム検証",
    transform: "変形キーフレーム検証",
    transition: "フェード切替検証",
    "trans-motion": "ワイプ・スライド・ズーム切替検証",
    "audio-fx": "音声イコライザー・フェード検証",
    "audio-duck": "自動ダッキング検証",
    chroma: "クロマキー書き出し検証",
    mask: "マスク書き出し検証",
    blend: "ブレンドモード書き出し検証",
    "layer-multi": "映像トラック重ね合わせ書き出し検証",
    sticker: "ステッカー書き出し検証",
    blur: "ぼかし・モザイク書き出し検証",
    adjust: "調整レイヤー書き出し検証",
    reverse: "逆再生書き出し検証",
    proxy: "プロキシ変換検証",
  }[planSet ?? "key"];
  const buttons = planSet === "reverse"
    ? [...(reverseVectors?.directCases ?? []), ...(reverseVectors?.exportCases ?? [])]
    : planSet === "proxy" ? proxyCases : [...vectors.cases, ...vectors.frameCases];
  useEffect(() => {
    if (!native || !requestedCase || requestedCase === lastRequested.current || resumeFailed || (planSet && runningMeasurement)) return;
    if (buttons.some((entry) => entry.name === requestedCase)) {
      lastRequested.current = requestedCase;
      void run(requestedCase);
    }
  });

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>
          {title}
        </Text>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>
          {native ? status : "NativeExport を含む開発ビルドが必要です。"}
        </Text>
        <View style={styles.buttons}>
          {buttons.map(({ id, name }) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              accessibilityState={{ busy: running === name }}
              disabled={running !== null || !native}
              onPress={() => void run(name)}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.border },
                (pressed || running !== null || !native) && { opacity: 0.5 },
              ]}
            >
              <Text style={{ color: colors.foreground }}>{id} · {name}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

export default function DVExportScreen() {
  const { set } = useLocalSearchParams<{ set?: string }>();
  if (!__DEV__ || (Platform.OS !== "android" && Platform.OS !== "ios")) return null;
  if (set === "proxy") return <KeyVerifyScreen key={set} planSet={set} />;
  if (set === "trans-motion" || set === "transition-motion") return <KeyVerifyScreen key="trans-motion" planSet="trans-motion" />;
  if (set === "audio-fx" || set === "audio-duck" || set === "chroma" || set === "layer-multi" || set === "blend" || set === "mask") return <KeyVerifyScreen key={set} planSet={set} />;
  if (set === "adjust") return <KeyVerifyScreen key={set} planSet={set} />;
  if (set === "transform" || set === "transition" || set === "reverse" || set === "sticker" || set === "blur") return <KeyVerifyScreen key={set} planSet={set} />;
  return set === "key" ? <KeyVerifyScreen key="key" /> : <VerifyScreen />;
}


const styles = StyleSheet.create({
  content: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: "700" },
  buttons: { gap: 8 },
  button: { justifyContent: "center", minHeight: 48, paddingHorizontal: 12, borderWidth: 1, borderRadius: 8 },
});
