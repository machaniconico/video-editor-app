package expo.modules.nativeexport

internal data class OpacityKey(val t: Double, val v: Double, val ease: String)

internal data class TransformKey(val prop: String, val t: Double, val v: Double, val ease: String)
internal data class TransformState(val x: Double, val y: Double, val scale: Double, val rotation: Double)

internal object KeyMath {
  private val identity = TransformState(0.0, 0.0, 1.0, 0.0)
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

  fun transform(keys: List<TransformKey>, time: Double): TransformState = TransformState(
    valueAt(keys, "x", time, 0.0),
    valueAt(keys, "y", time, 0.0),
    valueAt(keys, "scale", time, 1.0),
    valueAt(keys, "rotation", time, 0.0)
  )

  fun frameTransform(
    keys: List<TransformKey>?, ptsUs: Long, opening: OpeningFrameTime, fixedTime: Double? = null
  ): TransformState =
    if (keys == null) identity
    else transform(keys, fixedTime ?: opening.originalUs(ptsUs) / 1_000_000.0)

  private fun valueAt(keys: List<TransformKey>, prop: String, time: Double, defaultValue: Double): Double {
    var left: TransformKey? = null
    for (right in keys) {
      if (right.prop != prop) continue
      if (time <= right.t) {
        if (left == null || time == right.t) return right.v
        val u = (time - left.t) / (right.t - left.t)
        val e = when (right.ease) {
          "ease-in" -> u * u
          "ease-out" -> u * (2 - u)
          "ease-in-out" -> if (u < 0.5) 2 * u * u else -1 + (4 - 2 * u) * u
          else -> u
        }
        return left.v + (right.v - left.v) * e
      }
      left = right
    }
    return left?.v ?: defaultValue
  }

  // The opacity of a video frame that the effects see at `ptsUs`. A frame HoldFrameEffect moved to 0
  // goes by its own time, as the titles do. `fixedTime`, in seconds, replaces the frame's time.
  fun frameOpacity(keys: List<OpacityKey>?, ptsUs: Long, opening: OpeningFrameTime, fixedTime: Double? = null): Float =
    if (keys == null) 1f
    else opacity(keys, fixedTime ?: opening.originalUs(ptsUs) / 1_000_000.0).coerceIn(0.0, 1.0).toFloat()
}
