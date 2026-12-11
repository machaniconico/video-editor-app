package expo.modules.nativeexport

internal data class OpacityKey(val t: Double, val v: Double, val ease: String)

internal object KeyMath {
  fun opacity(keys: List<OpacityKey>, time: Double): Double {
    if (keys.isEmpty()) return 1.0
    if (time <= keys.first().t) return keys.first().v
    val right = keys.indexOfFirst { time < it.t }
    if (right == -1) return keys.last().v
    val a = keys[right - 1]
    val b = keys[right]
    if (time == a.t) return a.v
    val u = (time - a.t) / (b.t - a.t)
    val e = when (b.ease) {
      "ease-in" -> u * u
      "ease-out" -> u * (2 - u)
      "ease-in-out" -> if (u < 0.5) 2 * u * u else -1 + (4 - 2 * u) * u
      else -> u
    }
    return a.v + (b.v - a.v) * e
  }

  // The opacity of a video frame that the effects see at `ptsUs`. A frame HoldFrameEffect moved to 0
  // goes by its own time, as the titles do. `fixedTime`, in seconds, replaces the frame's time.
  fun frameOpacity(keys: List<OpacityKey>?, ptsUs: Long, opening: OpeningFrameTime, fixedTime: Double? = null): Float =
    if (keys == null) 1f
    else opacity(keys, fixedTime ?: opening.originalUs(ptsUs) / 1_000_000.0).coerceIn(0.0, 1.0).toFloat()
}
