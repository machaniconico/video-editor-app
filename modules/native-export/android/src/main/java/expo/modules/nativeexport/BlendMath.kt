package expo.modules.nativeexport

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/** The 11 separable blend modes a plan segment can carry (fx.blend, SPEC 3.2). "normal" is the absence of a mode. */
internal enum class LayerBlend(val wire: String) {
  MULTIPLY("multiply"), SCREEN("screen"), OVERLAY("overlay"), DARKEN("darken"), LIGHTEN("lighten"),
  COLOR_DODGE("color-dodge"), COLOR_BURN("color-burn"), HARD_LIGHT("hard-light"), SOFT_LIGHT("soft-light"),
  DIFFERENCE("difference"), EXCLUSION("exclusion");

  companion object {
    /** Exact match only. No case folding or trimming. */
    fun fromWire(value: String): LayerBlend? = values().firstOrNull { it.wire == value }
  }
}

/**
 * Pure math for fx.blend (SPEC 4 and 7.3). No Android or Media3 types so the JVM tests can run it.
 *
 * Colours are encoded RGB code values in 0..1. The backdrop is opaque; a layer picture is premultiplied (rgb * a, a).
 */
internal object BlendMath {
  const val FEATURE = "fx.blend"

  private fun clamp01(x: Double): Double = min(1.0, max(0.0, x))

  /** B(Cb, Cs) of SPEC 4.2. Inputs are clamped to 0..1 first. */
  fun channel(mode: LayerBlend, backdrop: Double, source: Double): Double {
    val cb = clamp01(backdrop)
    val cs = clamp01(source)
    return when (mode) {
      LayerBlend.MULTIPLY -> cb * cs
      LayerBlend.SCREEN -> cb + cs - cb * cs
      LayerBlend.OVERLAY -> hardLight(cs, cb)
      LayerBlend.DARKEN -> min(cb, cs)
      LayerBlend.LIGHTEN -> max(cb, cs)
      LayerBlend.COLOR_DODGE -> when {
        cb <= 0.0 -> 0.0
        cs >= 1.0 -> 1.0
        else -> min(1.0, cb / (1.0 - cs))
      }
      LayerBlend.COLOR_BURN -> when {
        cb >= 1.0 -> 1.0
        cs <= 0.0 -> 0.0
        else -> 1.0 - min(1.0, (1.0 - cb) / cs)
      }
      LayerBlend.HARD_LIGHT -> hardLight(cb, cs)
      LayerBlend.SOFT_LIGHT ->
        if (cs <= 0.5) cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb)
        else cb + (2.0 * cs - 1.0) * (softLightD(cb) - cb)
      LayerBlend.DIFFERENCE -> abs(cb - cs)
      LayerBlend.EXCLUSION -> cb + cs - 2.0 * cb * cs
    }
  }

  private fun hardLight(cb: Double, cs: Double): Double =
    if (cs <= 0.5) 2.0 * cb * cs else cb + (2.0 * cs - 1.0) - cb * (2.0 * cs - 1.0)

  private fun softLightD(cb: Double): Double =
    if (cb <= 0.25) ((16.0 * cb - 12.0) * cb + 4.0) * cb else sqrt(cb)

  /**
   * SPEC 4.1. Premultiplied [src] (r, g, b, a) with [opacity] over the opaque [dst] (r, g, b). Returns r, g, b.
   * A null [mode] is source-over and gives exactly the value of [LayerMath.over].
   */
  fun over(mode: LayerBlend?, src: DoubleArray, dst: DoubleArray, opacity: Double): DoubleArray {
    if (mode == null) return LayerMath.over(src, dst, opacity)
    val o = clamp01(opacity)
    val a = src[3]
    val alpha = a * o
    if (alpha <= 0.0) return DoubleArray(3) { c -> dst[c] }
    return DoubleArray(3) { c ->
      val cs = if (a > 0.0) clamp01(src[c] / a) else 0.0
      clamp01((1.0 - alpha) * dst[c] + alpha * channel(mode, dst[c], cs))
    }
  }

  /** A covered interval of an upper layer's sequence and the blend of the segment placed there. */
  data class Span(val startUs: Long, val endUs: Long, val mode: LayerBlend?)

  /** The mode of the span with startUs <= timeUs < endUs, or null when none holds it. */
  fun modeAt(spans: List<Span>, timeUs: Long): LayerBlend? =
    spans.firstOrNull { timeUs >= it.startUs && timeUs < it.endUs }?.mode

  /** A tile of the atlas: its top-left pixel and the compositor's backgroundFrameAnchor (NDC, up positive). */
  data class Tile(val x: Int, val y: Int, val anchorX: Float, val anchorY: Float)
  data class Atlas(val width: Int, val height: Int, val tiles: List<Tile>)

  /** SPEC 7.3: two columns, one row for two layers and two rows beyond. Tile i is layer i. */
  fun atlas(layers: Int, width: Int, height: Int): Atlas {
    require(layers in 2..LayerMath.MAX_LAYERS) { "An atlas holds 2 to ${LayerMath.MAX_LAYERS} layers, not $layers" }
    val rows = if (layers <= 2) 1 else 2
    val tiles = (0 until layers).map { i ->
      val col = i % 2
      val row = i / 2
      Tile(
        x = col * width,
        y = row * height,
        anchorX = if (col == 0) -0.5f else 0.5f,
        anchorY = if (rows == 1) 0f else if (row == 0) 0.5f else -0.5f
      )
    }
    return Atlas(2 * width, rows * height, tiles)
  }
}
