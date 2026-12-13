package expo.modules.nativeexport

internal class ProgressTracker {
  private var lastProgress = 0.0
  private var lastAt: Long? = null
  private var ended = false

  fun update(progress: Double, now: Long): Double? {
    if (ended || !progress.isFinite() || remainingDelay(now) > 0) return null
    val capped = progress.coerceIn(0.0, 0.99)
    if (capped < lastProgress) return null
    lastProgress = capped
    lastAt = now
    return capped
  }

  fun remainingDelay(now: Long): Long = lastAt?.let { (100L - (now - it)).coerceAtLeast(0L) } ?: 0L

  fun finish(): Double? {
    if (ended) return null
    ended = true
    return 1.0
  }

  fun cancel() {
    ended = true
  }
}
