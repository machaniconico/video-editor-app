// Expo ImagePicker's web adapter returns HTMLMediaElement.duration in seconds.
export function pickedVideoDuration(duration: number | null | undefined, platform: string): number {
  if (duration == null || !Number.isFinite(duration) || duration <= 0) return 0;
  return platform === "web" ? duration : duration / 1000;
}
