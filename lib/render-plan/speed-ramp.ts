import { computeSpeedRampDuration, mapSourceToTimelineTime, mapTimelineToSourceTime } from "../speed-ramp";
import type { SpeedRamp } from "../speed-ramp";

/** Shortest piece, and the least source a final piece may cover. */
export const SPEED_RAMP_MIN_PIECE_SEC = 0.125;
/** Most constant-speed pieces one ramped clip compiles to. */
export const SPEED_RAMP_MAX_PIECES = 64;

// 1 / (8 x 1/120 s): sqrt(15 T rho) pieces keep the in-piece drift within 1/120 s.
const ACCURACY_FACTOR = 15;
const FLAT_SPEED_DELTA = 1e-9;
const COUNT_EPSILON = 1e-9;

interface Group {
  from: number;
  to: number;
  flat: boolean;
}

/** One kept piece start: plan time `start`, clip-relative time `tau`, and source offset from the trim start `source`. */
export interface SpeedRampCut {
  start: number;
  tau: number;
  source: number;
}

export interface SpeedRampRange {
  start: number;
  end: number;
  sourceIn: number;
  sourceOut: number;
  speed: number;
}

/** Nominal cut times (seconds from the clip start, ascending) of the whole clip. `ramp` must be sanitized. */
export function speedRampNominalCuts(span: number, ramp: SpeedRamp): number[] {
  const P = ramp.points;
  const m = P.length - 1;
  const D = computeSpeedRampDuration(span, ramp);
  const E = (i: number) => (i === 0 ? 0 : i === m ? D : mapSourceToTimelineTime(P[i].position * span, span, ramp));

  const groups: Group[] = [];
  for (let i = 1; i <= m; i++) {
    const flat = Math.abs(P[i].speed - P[i - 1].speed) <= FLAT_SPEED_DELTA;
    const last = groups[groups.length - 1];
    if (flat && last?.flat) last.to = i;
    else groups.push({ from: i - 1, to: i, flat });
  }

  const wants = groups.map((g) => {
    if (g.flat) return 1;
    const T = E(g.to) - E(g.from);
    const rho = Math.abs(Math.log(P[g.to].speed / P[g.from].speed));
    const vSlow = Math.min(P[g.from].speed, P[g.to].speed);
    return Math.max(1, Math.min(
      Math.ceil(Math.sqrt(ACCURACY_FACTOR * T * rho) - COUNT_EPSILON),
      Math.floor(T * Math.min(8, 16 * vSlow) + COUNT_EPSILON),
    ));
  });

  const G = groups.length;
  const cuts: number[] = [];
  if (G > SPEED_RAMP_MAX_PIECES) {
    for (let k = 1; k < SPEED_RAMP_MAX_PIECES; k++) cuts.push(D * (k / SPEED_RAMP_MAX_PIECES));
    return cuts;
  }
  const total = wants.reduce((sum, want) => sum + want, 0);
  groups.forEach((g, gi) => {
    const want = wants[gi];
    const n = total <= SPEED_RAMP_MAX_PIECES
      ? want
      : 1 + Math.floor(((want - 1) * (SPEED_RAMP_MAX_PIECES - G)) / (total - G));
    const from = E(g.from);
    const T = E(g.to) - from;
    for (let j = 1; j < n; j++) cuts.push(from + T * (j / n));
    if (gi < G - 1) cuts.push(E(g.to));
  });
  return cuts;
}

/**
 * Piece starts inside the visible interval [start, end) of a clip placed at `offset`. The first starts at `start`.
 * Cuts closer than the minimum to the previous kept cut (or than `transitionSec` to the first) merge into it,
 * and once a cut is too close to the clip's end, in time or in source, it and all later ones merge into the last.
 */
export function speedRampCuts(
  span: number, ramp: SpeedRamp, offset: number, start: number, end: number, transitionSec: number,
): SpeedRampCut[] {
  const kept: SpeedRampCut[] = [];
  const tauStart = start - offset;
  kept.push({ start, tau: tauStart, source: mapTimelineToSourceTime(tauStart, span, ramp) });
  for (const tau of speedRampNominalCuts(span, ramp)) {
    const t = offset + tau;
    if (!(t > start)) continue;
    const guard = kept.length === 1 ? Math.max(SPEED_RAMP_MIN_PIECE_SEC, transitionSec) : SPEED_RAMP_MIN_PIECE_SEC;
    if (t - kept[kept.length - 1].start < guard) continue;
    const source = mapTimelineToSourceTime(tau, span, ramp);
    if (end - t < SPEED_RAMP_MIN_PIECE_SEC || span - source < SPEED_RAMP_MIN_PIECE_SEC) break;
    kept.push({ start: t, tau, source });
  }
  return kept;
}

/** Latest plan or source time the native PlanParsers accept, in seconds. */
const PLAN_TIME_MAX = 86_400;

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

// The native PlanParser rules: 0 <= start < end <= 86400, 0 <= sourceIn < sourceOut <= 86400, 0 < f32(speed) < inf.
function validRange({ start, end, sourceIn, sourceOut, speed }: SpeedRampRange): boolean {
  if (!isNumber(start) || !isNumber(end) || !isNumber(sourceIn) || !isNumber(sourceOut) || !isNumber(speed)) {
    return false;
  }
  const wireSpeed = Math.fround(speed);
  return start >= 0 && end > start && end <= PLAN_TIME_MAX
    && sourceIn >= 0 && sourceOut > sourceIn && sourceOut <= PLAN_TIME_MAX
    && Number.isFinite(wireSpeed) && wireSpeed > 0;
}

function toRange(start: number, end: number, sourceIn: number, sourceOut: number): SpeedRampRange {
  return { start, end, sourceIn, sourceOut, speed: (sourceOut - sourceIn) / (end - start) };
}

/**
 * Constant-speed ranges for the kept cuts, ending at `end`. Source times are `base + source`, except the last
 * piece's `sourceOut`, which is `lastSourceOut`. If any piece breaks the wire rules, the whole interval becomes one
 * piece; if that also breaks them, there are no ranges.
 */
export function speedRampRanges(
  cuts: readonly SpeedRampCut[], end: number, base: number, lastSourceOut: number,
): SpeedRampRange[] {
  if (cuts.length === 0) return [];
  const ranges = cuts.map((cut, index) => {
    const next = cuts[index + 1];
    return next
      ? toRange(cut.start, next.start, base + cut.source, base + next.source)
      : toRange(cut.start, end, base + cut.source, lastSourceOut);
  });
  if (ranges.every(validRange)) return ranges;
  const whole = toRange(cuts[0].start, end, base + cuts[0].source, lastSourceOut);
  return validRange(whole) ? [whole] : [];
}
