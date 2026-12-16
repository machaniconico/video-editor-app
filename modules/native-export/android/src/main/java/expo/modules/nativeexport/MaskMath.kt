package expo.modules.nativeexport

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.sqrt

internal enum class MaskShape(val wire: String) {
  RECTANGLE("rectangle"), ELLIPSE("ellipse");

  companion object {
    fun fromWire(value: String): MaskShape? = values().firstOrNull { it.wire == value }
  }
}

internal data class MaskKeyframe(
  val t: Double, val x: Double, val y: Double, val width: Double, val height: Double,
  val rotation: Double, val ease: String
)

internal data class SegmentMask(
  val shape: MaskShape, val x: Double, val y: Double, val width: Double, val height: Double,
  val feather: Double, val inverted: Boolean,
  val rotation: Double? = null, val keyframes: List<MaskKeyframe>? = null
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

  const val KEY_FEATURE = "key.mask"
  const val MAX_KEYFRAMES = 256

  data class State(val x: Double, val y: Double, val width: Double, val height: Double, val rotation: Double)

  data class RotatedUniforms(
    val cx: Double, val cy: Double, val hw: Double, val hh: Double, val feather: Double,
    val rc: Double, val rx: Double, val ry: Double, val ellipse: Boolean, val inverted: Boolean
  )

  fun usesKey(mask: SegmentMask) = mask.rotation != null || mask.keyframes != null

  fun state(mask: SegmentMask, time: Double): State {
    val keys = mask.keyframes
    if (keys.isNullOrEmpty()) return State(mask.x, mask.y, mask.width, mask.height, mask.rotation ?: 0.0)
    fun snapshot(k: MaskKeyframe) = State(k.x, k.y, k.width, k.height, k.rotation)
    if (time <= keys.first().t) return snapshot(keys.first())
    val i = keys.indexOfFirst { time < it.t }
    if (i < 0) return snapshot(keys.last())
    val a = keys[i - 1]
    val b = keys[i]
    if (time == a.t) return snapshot(a)
    val u = (time - a.t) / (b.t - a.t)
    val e = when (b.ease) {
      "ease-in" -> u * u
      "ease-out" -> u * (2 - u)
      "ease-in-out" -> if (u < 0.5) 2 * u * u else -1 + (4 - 2 * u) * u
      else -> u
    }
    fun mix(x: Double, y: Double) = x + (y - x) * e
    return State(mix(a.x, b.x), mix(a.y, b.y), mix(a.width, b.width), mix(a.height, b.height), mix(a.rotation, b.rotation))
  }

  fun uniforms(mask: SegmentMask, time: Double, aspect: Double): RotatedUniforms {
    val s = state(mask, time)
    val hw = s.width / 200.0
    val hh = s.height / 200.0
    val theta = s.rotation * PI / 180.0
    return RotatedUniforms(s.x / 100.0 + hw, s.y / 100.0 + hh, hw, hh, mask.feather / 50.0,
      cos(theta), sin(theta) / aspect, sin(theta) * aspect, mask.shape == MaskShape.ELLIPSE, mask.inverted)
  }

  fun coverage(u: RotatedUniforms, x: Double, y: Double): Double {
    var s = 0.0
    if (u.hw > 0 && u.hh > 0) {
      val du = x - u.cx
      val dv = y - u.cy
      val qx = abs(du * u.rc + dv * u.rx) / u.hw
      val qy = abs(dv * u.rc - du * u.ry) / u.hh
      val d = if (u.ellipse) sqrt(qx * qx + qy * qy) else max(qx, qy)
      s = if (u.feather > 0) {
        val t = ((1.0 - d) / u.feather).coerceIn(0.0, 1.0)
        t * t * (3.0 - 2.0 * t)
      } else if (d < 1.0) 1.0 else 0.0
    }
    return if (u.inverted) 1.0 - s else s
  }

  fun alpha(masks: List<SegmentMask>, x: Double, y: Double, time: Double, aspect: Double): Double =
    masks.fold(1.0) { alpha, mask -> alpha * coverage(uniforms(mask, time, aspect), x, y) }
}
