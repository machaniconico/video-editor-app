package expo.modules.nativeexport

import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

internal enum class BlurMode {
  GAUSSIAN, MOSAIC;
  companion object {
    fun fromWire(value: String) = when (value) {
      "gaussian" -> GAUSSIAN
      "mosaic" -> MOSAIC
      else -> null
    }
  }
}

internal enum class BlurTarget {
  CLIP, MASK;
  companion object {
    fun fromWire(value: String) = when (value) {
      "clip" -> CLIP
      "mask" -> MASK
      else -> null
    }
  }
}

internal data class SegmentBlur(val mode: BlurMode, val intensity: Double, val target: BlurTarget)

internal object BlurMath {
  const val FEATURE = "fx.blur"
  val GAUSS_TAPS = listOf(1.0, 6.0, 15.0, 20.0, 15.0, 6.0, 1.0)

  fun gaussianStep(intensity: Double, width: Double, height: Double) = intensity * min(width, height) / 10000
  fun mosaicBlock(intensity: Double, width: Double, height: Double) =
    max(2.0, floor(intensity * min(width, height) / 1000 + 0.5))

  fun mosaicSample(x: Double, y: Double, block: Double, width: Double, height: Double): Pair<Double, Double> {
    fun center(q: Double, size: Double) = min(floor(q / block) * block + floor(block / 2) + 0.5, max(0.5, size - 0.5))
    return center(x, width) to center(y, height)
  }

  fun mosaic(x: Double, y: Double, block: Double, width: Double, height: Double,
             sample: (Double, Double) -> DoubleArray): DoubleArray {
    val (cx, cy) = mosaicSample(x, y, block, width, height)
    return sample(cx, cy)
  }

  fun gaussian(x: Double, y: Double, step: Double, width: Double, height: Double,
               sample: (Double, Double) -> DoubleArray): DoubleArray {
    val acc = DoubleArray(4)
    for (j in -3..3) for (i in -3..3) {
      val pixel = sample(max(0.5, min(x + i * step, width - 0.5)), max(0.5, min(y + j * step, height - 0.5)))
      val weight = GAUSS_TAPS[i + 3] * GAUSS_TAPS[j + 3]
      for (c in acc.indices) acc[c] += weight * pixel[c]
    }
    return DoubleArray(4) { acc[it] / 4096 }
  }

  fun mix(original: DoubleArray, fx: DoubleArray, coverage: Double): DoubleArray {
    val scale = if (fx[3] > 0) original[3] / fx[3] else 0.0
    return DoubleArray(4) { c ->
      if (c == 3) original[c] else original[c] * (1 - coverage) + fx[c] * scale * coverage
    }
  }
}
