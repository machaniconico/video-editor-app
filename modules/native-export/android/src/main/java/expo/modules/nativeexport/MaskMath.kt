package expo.modules.nativeexport

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

internal enum class MaskShape(val wire: String) {
  RECTANGLE("rectangle"), ELLIPSE("ellipse");

  companion object {
    fun fromWire(value: String): MaskShape? = values().firstOrNull { it.wire == value }
  }
}

internal data class SegmentMask(
  val shape: MaskShape, val x: Double, val y: Double, val width: Double, val height: Double,
  val feather: Double, val inverted: Boolean
)

internal object MaskMath {
  const val FEATURE = "fx.mask"
  const val MAX_MASKS = 8

  data class Uniforms(
    val cx: Double, val cy: Double, val hw: Double, val hh: Double, val feather: Double,
    val ellipse: Boolean, val inverted: Boolean
  )

  fun uniforms(mask: SegmentMask): Uniforms {
    val hw = mask.width / 200.0
    val hh = mask.height / 200.0
    return Uniforms(mask.x / 100.0 + hw, mask.y / 100.0 + hh, hw, hh,
      mask.feather / 50.0, mask.shape == MaskShape.ELLIPSE, mask.inverted)
  }

  fun coverage(u: Uniforms, x: Double, y: Double): Double {
    var s = 0.0
    if (u.hw > 0 && u.hh > 0) {
      val qx = abs(x - u.cx) / u.hw
      val qy = abs(y - u.cy) / u.hh
      val d = if (u.ellipse) sqrt(qx * qx + qy * qy) else max(qx, qy)
      s = if (u.feather > 0) {
        val t = ((1.0 - d) / u.feather).coerceIn(0.0, 1.0)
        t * t * (3.0 - 2.0 * t)
      } else if (d < 1.0) 1.0 else 0.0
    }
    return if (u.inverted) 1.0 - s else s
  }

  fun alpha(masks: List<SegmentMask>, x: Double, y: Double): Double =
    masks.fold(1.0) { alpha, mask -> alpha * coverage(uniforms(mask), x, y) }
}
