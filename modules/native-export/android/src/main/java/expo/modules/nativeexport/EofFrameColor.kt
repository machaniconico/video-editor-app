package expo.modules.nativeexport

import kotlin.math.pow
import kotlin.math.roundToInt

internal object EofFrameColor {
  // MediaMetadataRetriever supplies nonlinear video RGB. Media3's PNG loader
  // labels the bytes sRGB, so pre-encode them to invert its sRGB → SMPTE 170M
  // conversion and recover the same channel values as the SDR video path.
  private val srgb = IntArray(256) { channel ->
    val video = channel / 255.0
    val linear = if (video < 0.0812) video / 4.5 else ((video + 0.099) / 1.099).pow(1.0 / 0.45)
    val encoded = if (linear <= 0.0031308) 12.92 * linear else 1.055 * linear.pow(1.0 / 2.4) - 0.055
    (encoded * 255).roundToInt()
  }

  fun asSrgb(argb: Int): Int =
    (argb and 0xff000000.toInt()) or
      (srgb[(argb ushr 16) and 0xff] shl 16) or
      (srgb[(argb ushr 8) and 0xff] shl 8) or
      srgb[argb and 0xff]
}
