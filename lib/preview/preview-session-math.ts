/**
 * PreviewSessionMath の JS 参照実装(SPEC realtime-gpu-preview-3a §7)。
 * Swift(ios/Helpers/PreviewSessionMath.swift)と Kotlin(PreviewSessionMath.kt)は同じ
 * 共有ベクタ(modules/native-export/test-vectors/preview-session-v1.json)で検証する。
 */

export const E_CANCELLED = "E_CANCELLED";

const frameUsOf = (fps: number): number => Math.floor(1_000_000 / fps);
const maxUsOf = (durationUs: number, fps: number): number => Math.max(0, durationUs - frameUsOf(fps));

/** 再生位置(秒)を [0, duration − 1 フレーム] の µs に丸める。NaN・負・-∞ は 0、+∞ と超過は末尾。 */
export function clampTimeUs(timeSec: number, durationUs: number, fps: number): number {
  if (!(timeSec > 0)) return 0;
  const us = timeSec * 1e6;
  const maxUs = maxUsOf(durationUs, fps);
  if (!(us < maxUs)) return maxUs;
  return Math.round(us);
}

export function isAtEnd(positionUs: number, durationUs: number, fps: number): boolean {
  return positionUs >= maxUsOf(durationUs, fps);
}

export interface Phase {
  current: number;
  building: number | null;
  loaded: number | null;
}

export type PhaseAction =
  | { type: "load"; generation: number }
  | { type: "command"; generation: number }
  | { type: "buildFinished"; generation: number; ok: boolean; code?: string }
  | { type: "release" };

export type PhaseOutput =
  | { type: "startBuild" | "cancelBuild" | "commit" | "discardBuilt" | "disposeLoaded"; generation: number }
  | { type: "rejectLoad"; generation: number; code: string }
  | { type: "pausePlayer" | "runCommand" | "dropCommand" };

export function initialPhase(): Phase {
  return { current: 0, building: null, loaded: null };
}

/** stale load の破棄とリソースの対応を決める reducer(SPEC §7.2)。入力を変更しない。 */
export function reducePhase(phase: Phase, action: PhaseAction): { phase: Phase; outputs: PhaseOutput[] } {
  const outputs: PhaseOutput[] = [];
  let { current, building, loaded } = phase;
  switch (action.type) {
    case "load": {
      const g = action.generation;
      if (g <= current) {
        outputs.push({ type: "rejectLoad", generation: g, code: E_CANCELLED });
        break;
      }
      if (building !== null) {
        outputs.push({ type: "cancelBuild", generation: building }, { type: "rejectLoad", generation: building, code: E_CANCELLED });
      }
      if (loaded !== null) outputs.push({ type: "pausePlayer" });
      outputs.push({ type: "startBuild", generation: g });
      current = g;
      building = g;
      break;
    }
    case "buildFinished": {
      const g = action.generation;
      if (action.ok) {
        if (g === building) {
          outputs.push({ type: "commit", generation: g });
          if (loaded !== null) outputs.push({ type: "disposeLoaded", generation: loaded });
          building = null;
          loaded = g;
        } else {
          outputs.push({ type: "discardBuilt", generation: g });
        }
      } else if (g === building) {
        outputs.push({ type: "rejectLoad", generation: g, code: action.code ?? "" });
        building = null;
      }
      break;
    }
    case "command":
      outputs.push(action.generation === loaded ? { type: "runCommand" } : { type: "dropCommand" });
      break;
    case "release":
      if (building !== null) {
        outputs.push({ type: "cancelBuild", generation: building }, { type: "rejectLoad", generation: building, code: E_CANCELLED });
      }
      if (loaded !== null) outputs.push({ type: "disposeLoaded", generation: loaded });
      building = null;
      loaded = null;
      break;
  }
  return { phase: { current, building, loaded }, outputs };
}

/** 実行中のシークは常に 1 つ、最新が勝つ(SPEC §7.3)。 */
export class SeekQueue {
  inFlight: number | null = null;
  pending: number | null = null;

  /** 開始すべき値を返す。null なら開始しない(重複、または pending に積んだ)。 */
  request(t: number): number | null {
    if (this.inFlight === null) {
      this.inFlight = t;
      return t;
    }
    if (t === this.inFlight && this.pending === null) return null;
    this.pending = t;
    return null;
  }

  /** 実行中のシークが終わった。次に開始すべき pending を返す(無ければ null)。 */
  finished(): number | null {
    this.inFlight = this.pending;
    this.pending = null;
    return this.inFlight;
  }

  reset(): void {
    this.inFlight = null;
    this.pending = null;
  }
}
