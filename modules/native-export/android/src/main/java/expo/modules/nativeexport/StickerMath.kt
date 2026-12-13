package expo.modules.nativeexport

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin

internal object StickerMath {
  const val MAX_COUNT = 64
  const val MAX_EMOJI_UNITS = 64
  const val MAX_ID_UNITS = 128
  const val MIN_SCALE = 0.1
  const val MAX_SCALE = 10.0
  const val MAX_SIZE_PX = 4096.0
  const val MAX_RASTER_SIDE = 1024.0

  fun point(x: Double, y: Double, boxWidth: Double, boxHeight: Double,
            scale: Double, rotationDeg: Double, u: Double, v: Double): Pair<Double, Double> {
    val angle = rotationDeg * PI / 180
    val dx = scale * ((u - 0.5) * boxWidth)
    val dy = scale * ((v - 0.5) * boxHeight)
    return Pair(x + boxWidth / 2 + dx * cos(angle) - dy * sin(angle),
      y + boxHeight / 2 + dx * sin(angle) + dy * cos(angle))
  }

  fun rasterScale(boxWidth: Double, boxHeight: Double, scale: Double): Double =
    minOf(scale, MAX_RASTER_SIDE / maxOf(boxWidth, boxHeight, 1.0))
}
