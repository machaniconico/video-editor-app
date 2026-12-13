/**
 * RenderPlan の時刻 `t`(秒)における状態を返す純関数。参照上の理想算術であり、
 * ネイティブ書き出しの µs 丸めや素材実長による EOF 保持は扱わない。
 *
 * 入力は型付きの正規プラン(`buildRenderPlan` の戻り値、またはその JSON 往復)に限る。
 * 完全な検証はネイティブ `PlanParser` の役目で、ここでは版と `requires` だけを fail-closed で確認する。
 */
import { checkPlanSupport } from "../render-plan/support";
import type { Feature, RenderPlan, RGBA, Sec, TextLayer, VideoSegment } from "../render-plan/types";

const SUPPORTED_FEATURES: readonly Feature[] = ["geom.crop", "geom.flip", "look.lut33"];

export interface FrameState {
  t: Sec;
  /** 長さ 0 か 1。空なら背景と有効なテキストだけが映る。 */
  video: VideoLayerState[];
  /** プラン順(描画順)。 */
  texts: TextLayer[];
  /** `plan.audioLayers` の順。 */
  audio: AudioState[];
}

export interface VideoLayerState {
  layerId: string;
  clipId: string;
  uri: string;
  sourceTime: Sec;
  crop: { t: number; r: number; b: number; l: number };
  flipH: boolean;
  flipV: boolean;
  /** 画素が通る LUT の識別子だけ。表の中身は `plan.luts` にある。 */
  look: { lutId: string } | null;
}

export interface AudioState {
  layerId: string;
  uri: string;
  sourceTime: Sec;
  gain: number;
}

export class EvaluateError extends Error {
  constructor(
    public code: "UNSUPPORTED_VERSION" | "UNSUPPORTED_FEATURE",
    public features: string[],
  ) {
    super(features.length > 0 ? `${code}: ${features.join(", ")}` : code);
    this.name = "EvaluateError";
  }
}

/**
 * 戻り値は `plan` とオブジェクト参照を共有しない。
 *
 * @throws {RangeError} `t` が有限の数値でない(版の検査より先)
 * @throws {EvaluateError} 未知の版、または v2 の `requires` に未対応の機能がある(`t` が出力窓の外でも投げる)
 */
export function evaluateFrame(plan: RenderPlan, t: Sec): FrameState {
  if (!Number.isFinite(t)) throw new RangeError("t must be a finite number");
  assertSupported(plan);

  // -0 を +0 にそろえる
  const time = t === 0 ? 0 : t;
  if (time < 0 || time >= plan.output.durationSec) return { t: time, video: [], texts: [], audio: [] };

  return {
    t: time,
    video: plan.videoLayers.flatMap((layer) => {
      const segment = layer.segments.find((candidate) => covers(candidate, time));
      return segment ? [videoState(plan.version, layer.id, segment, time)] : [];
    }),
    texts: plan.texts.filter((text) => covers(text, time)).map(cloneText),
    audio: plan.audioLayers.flatMap((layer) => {
      const segment = layer.segments.find((candidate) => covers(candidate, time));
      return segment
        ? [{ layerId: layer.id, uri: segment.uri, sourceTime: sourceTimeAt(segment, time), gain: segment.gain }]
        : [];
    }),
  };
}

function assertSupported(plan: RenderPlan): void {
  if (plan.version !== 1 && plan.version !== 2) throw new EvaluateError("UNSUPPORTED_VERSION", []);
  if (plan.version === 2) {
    const missing = checkPlanSupport(plan, SUPPORTED_FEATURES);
    if (missing.length > 0) throw new EvaluateError("UNSUPPORTED_FEATURE", missing);
  }
}

/** 半開区間 `[start, end)`。 */
function covers(range: { start: Sec; end: Sec }, t: Sec): boolean {
  return range.start <= t && t < range.end;
}

/** `speed` が再生速度を決め、`sourceOut` は超えない上限。演算順は変えないこと。 */
function sourceTimeAt(
  segment: { start: Sec; sourceIn: Sec; sourceOut: Sec; speed: number },
  t: Sec,
): Sec {
  return Math.min(segment.sourceIn + (t - segment.start) * segment.speed, segment.sourceOut);
}

function videoState(
  version: RenderPlan["version"],
  layerId: string,
  segment: VideoSegment,
  t: Sec,
): VideoLayerState {
  const { geom } = segment;
  const crop = geom?.crop;
  // v1 の look はネイティブと同じく無視する(プロパティ自体を読まない)
  const look = version === 2 ? segment.look : undefined;
  return {
    layerId,
    clipId: segment.clipId,
    uri: segment.uri,
    sourceTime: sourceTimeAt(segment, t),
    crop: crop ? { t: crop.t, r: crop.r, b: crop.b, l: crop.l } : { t: 0, r: 0, b: 0, l: 0 },
    flipH: geom?.flipH === true,
    flipV: geom?.flipV === true,
    look: look ? { lutId: look.lutId } : null,
  };
}

/** 深い複製。キー順を保ち、元に無い任意キーは作らない。 */
function cloneText(text: TextLayer): TextLayer {
  const copy: TextLayer = { ...text, color: cloneColor(text.color) };
  if (text.outline) copy.outline = { ...text.outline, color: cloneColor(text.outline.color) };
  if (text.shadow) copy.shadow = { ...text.shadow, color: cloneColor(text.shadow.color) };
  if (text.background) copy.background = { ...text.background, color: cloneColor(text.background.color) };
  return copy;
}

function cloneColor([r, g, b, a]: RGBA): RGBA {
  return [r, g, b, a];
}
