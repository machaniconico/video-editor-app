import type { TimelineTrack } from "./editor-context";

/** Track gain range of the mixer: 0% (silent) to 100%, the range the export render plan carries. */
export const TRACK_VOLUME_MIN = 0;
export const TRACK_VOLUME_MAX = 1;
export const TRACK_VOLUME_STEP = 0.1;
export const TRACK_VOLUME_FINE_STEP = 0.02;

/** Linear gain as a dB label: "-∞ dB", "0.0 dB", "+3.5 dB", "-6.0 dB". */
export function volumeToDbLabel(volume: unknown): string {
  if (typeof volume !== "number" || !Number.isFinite(volume) || volume <= 0) return "-∞ dB";
  const db = Math.round(20 * Math.log10(volume) * 10) / 10;
  if (db === 0) return "0.0 dB";
  return `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
}

/** Track gain clamped to the mixer range; unusable values fall back to unity. */
export function clampTrackVolume(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 1;
  return Math.min(TRACK_VOLUME_MAX, Math.max(TRACK_VOLUME_MIN, value));
}

/** Rounds to a whole percent so repeated mixer steps never drift. */
export function snapMixerValue(value: number): number {
  return Math.round(value * 100) / 100;
}

export const TRACK_PAN_MIN = -1;
export const TRACK_PAN_MAX = 1;
export const TRACK_PAN_STEP = 0.1;
export const TRACK_PAN_FINE_STEP = 0.02;

export function normalizeTrackPan(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return snapMixerValue(Math.min(TRACK_PAN_MAX, Math.max(TRACK_PAN_MIN, value))) || 0;
}

export function panToLabel(value: unknown): string {
  const pan = normalizeTrackPan(value);
  return pan === 0 ? "C" : (pan < 0 ? "L" : "R") + Math.round(Math.abs(pan) * 100);
}

export function panToSpokenLabel(value: unknown): string {
  const pan = normalizeTrackPan(value);
  return pan === 0 ? "中央" : (pan < 0 ? "左" : "右") + Math.round(Math.abs(pan) * 100) + "%";
}

export interface TrackMixerPatch {
  pan?: number;
  volume?: number;
  isMuted?: boolean;
  isSolo?: boolean;
}

/** Whether the track carries audio the mixer controls (video tracks included, adjustment layers not). */
export function isMixerTrack(track: Pick<TimelineTrack, "type">): boolean {
  return track.type === "video" || track.type === "audio" || track.type === "bgm";
}

/**
 * Applies a mixer patch to one track. Returns the same array when nothing changes
 * (unknown id, or every patched value already matches), so callers can skip a history entry.
 */
export function updateTrackMixer(
  tracks: TimelineTrack[],
  trackId: string,
  patch: TrackMixerPatch,
): TimelineTrack[] {
  const index = tracks.findIndex((track) => track.id === trackId);
  if (index < 0) return tracks;
  const track = tracks[index];
  const next: TimelineTrack = { ...track };
  if (patch.volume !== undefined) next.volume = snapMixerValue(clampTrackVolume(patch.volume));
  if (patch.isMuted !== undefined) next.isMuted = patch.isMuted;
  if (patch.isSolo !== undefined) next.isSolo = patch.isSolo;
  if ("pan" in patch) {
    const pan = normalizeTrackPan(patch.pan);
    if (pan) next.pan = pan;
    else delete next.pan;
  }
  const changed = normalizeTrackPan(next.pan) !== normalizeTrackPan(track.pan)
    || next.volume !== track.volume
    || next.isMuted !== track.isMuted
    || next.isSolo !== track.isSolo;
  if (!changed) return tracks;
  return tracks.map((item, i) => (i === index ? next : item));
}

export type TrackPanAction = "left" | "right" | "reset";

export type StepTrackPanResult = {
  tracks: TimelineTrack[];
  changed: boolean;
  pan: number;
  trackLabel?: string;
  reason?: "not-found" | "unsupported" | "unchanged";
};

export function stepTrackPan(
  tracks: TimelineTrack[],
  trackId: string | null | undefined,
  action: TrackPanAction,
  stepSize = TRACK_PAN_STEP,
): StepTrackPanResult {
  const track = tracks.find(item => item.id === trackId);
  if (!track) return { tracks, changed: false, pan: 0, reason: "not-found" };
  const trackLabel = track.label;
  if (!isMixerTrack(track)) return { tracks, changed: false, pan: 0, trackLabel, reason: "unsupported" };

  const current = normalizeTrackPan(track.pan);
  const increment = Number.isFinite(stepSize) && stepSize > 0 ? stepSize : TRACK_PAN_STEP;
  const target = action === "reset"
    ? 0
    : normalizeTrackPan(current + (action === "left" ? -increment : increment));
  const nextTracks = updateTrackMixer(tracks, track.id, { pan: target });
  if (nextTracks === tracks) return { tracks, changed: false, pan: current, trackLabel, reason: "unchanged" };
  return { tracks: nextTracks, changed: true, pan: target, trackLabel };
}

export type TrackVolumeDirection = "up" | "down";

export type StepTrackVolumeResult = {
  tracks: TimelineTrack[];
  changed: boolean;
  volume: number;
  trackLabel?: string;
  reason?: "not-found" | "unsupported" | "unchanged";
};

export function stepTrackVolume(
  tracks: TimelineTrack[],
  trackId: string | null | undefined,
  direction: TrackVolumeDirection,
  stepSize = TRACK_VOLUME_STEP,
): StepTrackVolumeResult {
  const track = tracks.find(item => item.id === trackId);
  if (!track) return { tracks, changed: false, volume: 1, reason: "not-found" };
  const trackLabel = track.label;
  if (!isMixerTrack(track)) return { tracks, changed: false, volume: 1, trackLabel, reason: "unsupported" };

  const current = snapMixerValue(clampTrackVolume(track.volume));
  const increment = Number.isFinite(stepSize) && stepSize > 0 ? stepSize : TRACK_VOLUME_STEP;
  const step = direction === "up" ? increment : -increment;
  const target = snapMixerValue(clampTrackVolume(current + step));
  const nextTracks = updateTrackMixer(tracks, track.id, { volume: target });
  if (nextTracks === tracks) return { tracks, changed: false, volume: current, trackLabel, reason: "unchanged" };
  return { tracks: nextTracks, changed: true, volume: target, trackLabel };
}

export type ResetTrackMixerResult = {
  tracks: TimelineTrack[];
  changed: boolean;
  trackLabel?: string;
  reason?: "not-found" | "unsupported" | "unchanged";
};

export function resetTrackMixer(
  tracks: TimelineTrack[],
  trackId: string | null | undefined,
): ResetTrackMixerResult {
  const track = tracks.find(item => item.id === trackId);
  if (!track) return { tracks, changed: false, reason: "not-found" };
  const trackLabel = track.label;
  if (!isMixerTrack(track)) return { tracks, changed: false, trackLabel, reason: "unsupported" };

  const nextTracks = updateTrackMixer(tracks, track.id, { volume: 1, pan: 0, isMuted: false, isSolo: false });
  if (nextTracks === tracks) return { tracks, changed: false, trackLabel, reason: "unchanged" };
  return { tracks: nextTracks, changed: true, trackLabel };
}

/** Whether the track differs from the mixer's neutral state (100%, not muted, not solo). */
export function isTrackMixerModified(track: TimelineTrack): boolean {
  return normalizeTrackPan(track.pan) !== 0 || track.volume !== 1 || track.isMuted || track.isSolo;
}

/** Resets every mixer track to 100%, unmuted, not solo. Same array when already neutral. */
export function resetAllTrackMixers(tracks: TimelineTrack[]): TimelineTrack[] {
  let changed = false;
  const next = tracks.map((track) => {
    if (!isMixerTrack(track) || !isTrackMixerModified(track)) return track;
    changed = true;
    const reset = { ...track, volume: 1, isMuted: false, isSolo: false };
    delete reset.pan;
    return reset;
  });
  return changed ? next : tracks;
}

export function resetAllTrackPans(tracks: TimelineTrack[]): TimelineTrack[] {
  let changed = false;
  const next = tracks.map((track) => {
    if (!isMixerTrack(track) || normalizeTrackPan(track.pan) === 0) return track;
    changed = true;
    const reset = { ...track };
    delete reset.pan;
    return reset;
  });
  return changed ? next : tracks;
}

export function resetAllTrackVolumes(tracks: TimelineTrack[]): TimelineTrack[] {
  let changed = false;
  const next = tracks.map((track) => {
    if (!isMixerTrack(track) || track.volume === 1) return track;
    changed = true;
    return { ...track, volume: 1 };
  });
  return changed ? next : tracks;
}

/**
 * Whether the track is heard in the export. Mirrors the render plan (`lib/render-plan/build.ts`):
 * muted or hidden tracks never count, and when any remaining track is solo only solo tracks play.
 * A track that is muted and solo is therefore silent and does not make other tracks silent.
 */
export function isTrackAudible(
  track: Pick<TimelineTrack, "isMuted" | "isHidden" | "isSolo">,
  allTracks: readonly Pick<TimelineTrack, "isMuted" | "isHidden" | "isSolo">[],
): boolean {
  const available = allTracks.filter((item) => !item.isMuted && !item.isHidden);
  const hasSolo = available.some((item) => item.isSolo);
  return !track.isMuted && !track.isHidden && (!hasSolo || Boolean(track.isSolo));
}
