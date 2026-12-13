package expo.modules.nativeexport

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

// RenderPlan v2 `fx.chroma` of one video segment. Channels are 0..255 code values, the settings are percent.
internal data class ChromaKey(
  val red: Int, val green: Int, val blue: Int,
  val similarity: Double, val smoothness: Double, val spill: Double
)

// The normative chroma key math (full-range BT.601 YCbCr), in double precision. ChromaKeyEffect runs
// the same formulas in GLSL; this object is the JVM-testable reference.
internal object ChromaKeyMath {
  const val FEATURE = "fx.chroma"

  data class Uniforms(
    val keyY: Double, val keyCb: Double, val keyCr: Double, val chromaScale: Double,
    val achromaticWeight: Double, val lumaWeight: Double, val similarity: Double, val smoothness: Double,
    val spill: Double, val inverseChromaSquared: Double,
    val redOffset: Double, val greenOffset: Double, val blueOffset: Double
  )

  private fun clamp01(value: Double): Double = min(1.0, max(0.0, value))

  private fun ycbcr(red: Double, green: Double, blue: Double): DoubleArray {
    val y = green + 0.299 * (red - green) + 0.114 * (blue - green)
    return doubleArrayOf(y, (blue - y) / 1.772, (red - y) / 1.402)
  }

  fun uniforms(key: ChromaKey): Uniforms {
    val red = key.red / 255.0
    val green = key.green / 255.0
    val blue = key.blue / 255.0
    val (keyY, keyCb, keyCr) = ycbcr(red, green, blue)
    val chroma = sqrt(keyCb * keyCb + keyCr * keyCr)
    val achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1.0 / 255.0))
    val lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15))
    val neutralGain = 1 + (max(0.5 / max(chroma, 1e-6), 1.0) - 1) * (1 - lumaWeight)
    val chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain
    val spill = key.spill / 100 * (1 - achromaticWeight)
    return Uniforms(
      keyY, keyCb, keyCr, chromaScale, achromaticWeight, lumaWeight,
      key.similarity / 100, key.smoothness / 100, spill,
      if (spill > 0) 1 / (chroma * chroma) else 0.0,
      red - keyY, green - keyY, blue - keyY
    )
  }

  // Inputs and outputs are 0..1. Returns straight [r, g, b, alpha]; the source alpha is taken as 1.
  fun shade(red: Double, green: Double, blue: Double, u: Uniforms): DoubleArray {
    val (y, cb, cr) = ycbcr(red, green, blue)
    val delta = y - u.keyY
    val side = max(if (delta < 0) u.keyY else 1 - u.keyY, 0.05)
    val gain = min(2.5, u.achromaticWeight + (1 - u.achromaticWeight) / side)
    val luma = delta * gain * u.lumaWeight
    val dCb = (cb - u.keyCb) * u.chromaScale
    val dCr = (cr - u.keyCr) * u.chromaScale
    val distance = clamp01(sqrt(dCb * dCb + dCr * dCr + luma * luma))
    val alpha = when {
      distance <= u.similarity -> 0.0
      u.smoothness == 0.0 -> 1.0
      else -> clamp01((distance - u.similarity) / u.smoothness).let { it * it * (3 - 2 * it) }
    }
    if (u.spill == 0.0) return doubleArrayOf(red, green, blue, alpha)
    val along = cb * u.keyCb + cr * u.keyCr
    val across = abs(cb * u.keyCr - cr * u.keyCb)
    val amount = max(0.0, along - across) * u.inverseChromaSquared * u.spill
    fun limit(channel: Double, offset: Double): Double = when {
      offset > 0 -> channel / offset
      offset < 0 -> (1 - channel) / -offset
      else -> Double.POSITIVE_INFINITY
    }
    val scale = minOf(amount, limit(red, u.redOffset), limit(green, u.greenOffset), limit(blue, u.blueOffset))
    return doubleArrayOf(
      clamp01(red - scale * u.redOffset), clamp01(green - scale * u.greenOffset), clamp01(blue - scale * u.blueOffset),
      alpha
    )
  }
}
