package expo.modules.nativeexport

/**
 * Pure math for stacked video layers (layer.multi, SPEC 4 and 7.3). No Android or Media3 types so the JVM tests can run it.
 *
 * Colours are encoded RGB code values in 0..1. A layer picture is premultiplied (rgb * a, a).
 */
internal object LayerMath {
  const val FEATURE = "layer.multi"
  const val MAX_LAYERS = 4

  /** Premultiplied [src] (r, g, b, a) with [opacity] over the opaque [dst] (r, g, b). Returns r, g, b. */
  fun over(src: DoubleArray, dst: DoubleArray, opacity: Double): DoubleArray {
    val keep = 1.0 - src[3] * opacity
    return DoubleArray(3) { c -> src[c] * opacity + dst[c] * keep }
  }

  /**
   * The straight-alpha form handed to the Media3 compositor, whose blend is SRC_ALPHA / ONE_MINUS_SRC_ALPHA (SPEC F6).
   * Returns r, g, b, a; a fully transparent input gives all zeros.
   */
  fun straight(src: DoubleArray, opacity: Double): DoubleArray {
    val a = src[3]
    if (a <= 0.0) return DoubleArray(4)
    return doubleArrayOf(src[0] / a, src[1] / a, src[2] / a, a * opacity)
  }

  /** 1 when [timeUs] lies inside one of the covered intervals, otherwise 0. The half-open ends come from `start until end`. */
  fun alphaScale(coverageUs: List<LongRange>, timeUs: Long): Float =
    if (coverageUs.any { timeUs in it }) 1f else 0f

  /** Compositor input indices of a multi-layer plan. [overlays] lists layers 1..k; input 1 is the topmost layer. */
  data class Inputs(val clock: Int, val overlays: List<Int>, val main: Int, val held: Int?)

  fun inputs(overlayCount: Int, hasHeld: Boolean): Inputs {
    val main = overlayCount + 1
    return Inputs(
      clock = 0,
      overlays = (1..overlayCount).map { layer -> overlayCount - layer + 1 },
      main = main,
      held = if (hasHeld) main + 1 else null
    )
  }
}
