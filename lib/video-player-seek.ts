import { sanitizeSourceTime } from "./timeline-seek";

/**
 * Seek each available player independently in case one rejects the assignment. True when the
 * target positions are read from (the web element when there is one, else the player) took it.
 */
export function seekVideoPlayer(
  sourceTime: number,
  player: { currentTime: number },
  videoElement: { currentTime: number } | null,
): boolean {
  let playerAccepted = true;
  let elementAccepted = true;
  const time = sanitizeSourceTime(sourceTime);
  try {
    player.currentTime = time;
  } catch {
    // The player can reject a seek while loading or after release.
    playerAccepted = false;
  }
  if (videoElement) {
    try {
      videoElement.currentTime = time;
    } catch {
      // The web element can be unavailable during a source change.
      elementAccepted = false;
    }
  }
  return videoElement ? elementAccepted : playerAccepted;
}
