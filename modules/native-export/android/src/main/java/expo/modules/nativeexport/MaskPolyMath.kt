package expo.modules.nativeexport

import kotlin.math.sqrt

internal data class MaskPoint(val x: Double, val y: Double)
internal data class PolyMask(val points: List<MaskPoint>, val feather: Double, val inverted: Boolean)

internal object MaskPolyMath {
  const val FEATURE = "fx.mask.poly"
  const val MIN_POINTS = 3
  const val MAX_POINTS = 16
  const val MAX_SEGMENT_POINTS = 32

  data class Uniforms(val points: List<MaskPoint>, val band: Double, val aspect: Double, val inverted: Boolean)

  fun uniforms(mask: PolyMask, aspect: Double): Uniforms {
    val width = mask.points.maxOf { it.x } - mask.points.minOf { it.x }
    val height = mask.points.maxOf { it.y } - mask.points.minOf { it.y }
    val radius = minOf(width / 100 * aspect, height / 100) / 2
    val points = mask.points.map { MaskPoint(it.x / 100 * aspect, it.y / 100) }
    return Uniforms(points, mask.feather / 50 * radius, aspect, mask.inverted)
  }

  fun coverage(u: Uniforms, x: Double, y: Double): Double {
    val px = x * u.aspect
    var inside = false
    var distance = Double.POSITIVE_INFINITY
    for (i in u.points.indices) {
      val a = u.points[i]
      val b = u.points[(i + 1) % u.points.size]
      val ex = b.x - a.x
      val ey = b.y - a.y
      val wx = px - a.x
      val wy = y - a.y
      if ((a.y > y) != (b.y > y) && px < a.x + wy / ey * ex) inside = !inside
      val length2 = ex * ex + ey * ey
      val h = if (length2 > 0) ((wx * ex + wy * ey) / length2).coerceIn(0.0, 1.0) else 0.0
      val dx = wx - ex * h
      val dy = wy - ey * h
      distance = minOf(distance, sqrt(dx * dx + dy * dy))
    }
    val t = if (u.band > 0) minOf(1.0, distance / u.band) else 1.0
    val s = if (inside) t * t * (3 - 2 * t) else 0.0
    return if (u.inverted) 1 - s else s
  }

  fun alpha(masks: List<PolyMask>, x: Double, y: Double, aspect: Double): Double =
    masks.fold(1.0) { alpha, mask -> alpha * coverage(uniforms(mask, aspect), x, y) }
}
