export const SHUTTLE_RATES = [-4, -2, -1, 0, 1, 2, 4] as const;
export type ShuttleRate = (typeof SHUTTLE_RATES)[number];

export function stepShuttleReverse(current: ShuttleRate): ShuttleRate {
  return SHUTTLE_RATES[Math.max(0, SHUTTLE_RATES.indexOf(current) - 1)];
}

export function stepShuttleForward(current: ShuttleRate): ShuttleRate {
  return SHUTTLE_RATES[Math.min(SHUTTLE_RATES.length - 1, SHUTTLE_RATES.indexOf(current) + 1)];
}

export function stopShuttle(): ShuttleRate {
  return 0;
}

export function shouldResetShuttleOnPause(wasPlaying: boolean, isPlaying: boolean, rate: ShuttleRate): boolean {
  return wasPlaying && !isPlaying && rate > 0;
}

export function formatShuttleLabel(rate: ShuttleRate): string | null {
  if (rate < 0) return `逆再生 ${-rate}x`;
  if (rate > 1) return `早送り ${rate}x`;
  return null;
}

export function advanceReverseShuttle(
  currentTime: number,
  rate: ShuttleRate,
  deltaSec: number,
  bounds: { minTime: number; maxTime: number; loop?: boolean },
): { time: number; stop: boolean } {
  const { minTime, maxTime, loop } = bounds;
  if (rate >= 0 || deltaSec <= 0 || ![currentTime, rate, deltaSec, minTime, maxTime].every(Number.isFinite)) {
    return { time: currentTime, stop: rate >= 0 };
  }

  const next = currentTime + rate * deltaSec;
  if (next > minTime) return { time: next, stop: false };
  if (loop && maxTime > minTime) return { time: maxTime, stop: false };
  return { time: minTime, stop: true };
}
