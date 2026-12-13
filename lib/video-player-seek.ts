import { sanitizeSourceTime } from "./timeline-seek";

/** Seek each available player independently in case one rejects the assignment. */
export function seekVideoPlayer(
  sourceTime: number,
  player: { currentTime: number },
  videoElement: { currentTime: number } | null,
): void {
  const time = sanitizeSourceTime(sourceTime);
  try {
    player.currentTime = time;
  } catch {
    // The player can reject a seek while loading or after release.
  }
  if (videoElement) {
    try {
      videoElement.currentTime = time;
    } catch {
      // The web element can be unavailable during a source change.
    }
  }
}
