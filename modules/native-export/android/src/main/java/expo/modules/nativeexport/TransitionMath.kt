package expo.modules.nativeexport

internal object TransitionMath {
  sealed interface Prior {
    object Background : Prior
    data class Held(val index: Int, val at: Double) : Prior
  }

  fun progress(start: Double, durationSec: Double, time: Double): Double {
    val elapsed = time - start
    if (elapsed <= 0) return 0.0
    if (elapsed >= durationSec) return 1.0
    return elapsed / durationSec
  }

  fun mix(prior: Double, current: Double, progress: Double): Double {
    if (progress <= 0) return prior
    if (progress >= 1) return current
    return prior + (current - prior) * progress
  }

  fun prior(video: List<Segment>, index: Int): Prior? {
    val segment = video[index]
    if (segment.transitionIn == null) return null
    val previous = video.getOrNull(index - 1)
    if (previous != null && TimeMap.us(previous.end) == TimeMap.us(segment.start)) {
      return Prior.Held(index - 1, previous.end)
    }
    return Prior.Background
  }

  fun heldSourceUs(segment: Segment): Long {
    segment.freezeAt?.let { return TimeMap.us(segment.sourceIn + (it - segment.start) * segment.speed) }
    val end = minOf(segment.sourceOut, segment.sourceIn + (segment.end - segment.start) * segment.speed)
    return TimeMap.us(end) - 1
  }

  fun windowUs(segment: Segment, duration: Double): LongRange? {
    val transition = segment.transitionIn ?: return null
    val start = TimeMap.us(segment.start)
    val end = minOf(TimeMap.us(segment.start + transition.durationSec), TimeMap.us(minOf(segment.end, duration)))
    return if (start < end) start until end else null
  }

  fun frameProgress(segment: Segment, ptsUs: Long, opening: OpeningFrameTime, fixedTime: Double? = null): Double {
    val transition = segment.transitionIn ?: return 1.0
    return progress(segment.start, transition.durationSec, fixedTime ?: opening.originalUs(ptsUs) / 1_000_000.0)
  }
}
