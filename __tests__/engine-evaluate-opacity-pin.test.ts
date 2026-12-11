/**
 * G004 不透明度キーフレーム R3: 評価器は key.opacity を対応済みに見せない。
 * 正本は SPEC `.omc/plans/keyframe-opacity-preview-spec.md` §4 と §10.1(KO-EV-01 / 02)。
 *
 * KO-EV-01 は PIN(実装前から通る番兵)で、RED の証拠に数えない。
 * KO-EV-02 は builder が key.opacity を出すまで RED。
 */
import { describe, expect, it } from "vitest";
import { EvaluateError, evaluateFrame } from "../lib/engine/evaluate";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import type { RenderPlan } from "../lib/render-plan";

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const T = "2026-01-01T00:00:00.000Z";

const KA = [
  { prop: "opacity", t: 1, v: 0, ease: "ease-out" },
  { prop: "opacity", t: 2, v: 1, ease: "ease-out" },
];

const HAND_PLAN = {
  version: 2,
  requires: ["key.opacity"],
  output: {
    width: 1920, height: 1080, videoBitrate: 12_000_000, audioBitrate: 192_000, fps: 30, videoCodec: "h264",
    audioSampleRate: 48000, audioChannels: 2, durationSec: 3, background: [0, 0, 0, 1],
  },
  videoLayers: [{
    id: "v1",
    segments: [{
      clipId: "c1", uri: "file:///white.mp4", start: 1, end: 3, sourceIn: 0, sourceOut: 2, speed: 1, fit: "contain",
      keyframes: KA,
    }],
  }],
  audioLayers: [],
  texts: [],
} as unknown as RenderPlan;

const CANON = {
  id: "p1", title: "t", videoUri: "file:///a.mp4", thumbnailUri: null, duration: 10, createdAt: T, updatedAt: T,
  trimStart: 0, trimEnd: 10, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
  frameLayout: "single", frameSlots: [],
  tracks: [{
    id: "v1", type: "video", label: "V1", isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false,
    clips: [{
      id: "c1", sourceUri: "file:///white.mp4", name: "c1", duration: 2, trimStart: 0, trimEnd: 2, timelineOffset: 1,
      speed: 1, volume: 1,
      keyframes: [
        { id: "kf_0", time: 0, property: "opacity", value: 0, easing: "ease-out" },
        { id: "kf_1", time: 1, property: "opacity", value: 100, easing: "ease-out" },
      ],
    }],
  }],
} as unknown as Parameters<typeof buildRenderPlan>[0];

function expectUnsupportedOpacity(plan: RenderPlan, t: number): void {
  let error: unknown;
  try {
    evaluateFrame(plan, t);
  } catch (caught) {
    error = caught;
  }
  expect(error, `t=${t}: 評価器は拒否すること`).toBeInstanceOf(EvaluateError);
  expect((error as EvaluateError).code).toBe("UNSUPPORTED_FEATURE");
  expect((error as EvaluateError).features).toStrictEqual(["key.opacity"]);
}

describe("evaluateFrame と key.opacity (KO-EV)", () => {
  it("KO-EV-01(PIN)評価器は key.opacity を対応済みに見せない", () => {
    expectUnsupportedOpacity(HAND_PLAN, 1.5);
    expectUnsupportedOpacity(HAND_PLAN, -1);
  });

  it("KO-EV-02 builder の実出力でも同じ", () => {
    expectUnsupportedOpacity(buildRenderPlan(CANON, S), 1.5);
  });
});
