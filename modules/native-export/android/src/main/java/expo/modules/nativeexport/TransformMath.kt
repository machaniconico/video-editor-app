package expo.modules.nativeexport

import kotlin.math.cos
import kotlin.math.sin

internal object TransformMath {
  data class Affine(val a: Double, val b: Double, val c: Double, val d: Double, val tx: Double, val ty: Double)

  fun unitRotation(degrees: Double): Pair<Double, Double> {
    if (degrees % 90 == 0.0) {
      return when (((degrees / 90) % 4 + 4) % 4) {
        0.0 -> 1.0 to 0.0
        1.0 -> 0.0 to 1.0
        2.0 -> -1.0 to 0.0
        else -> 0.0 to -1.0
      }
    }
    val radians = degrees * Math.PI / 180
    return cos(radians) to sin(radians)
  }

  fun matrix(state: TransformState, outWidth: Int, outHeight: Int): Affine {
    val cx = outWidth / 2.0
    val cy = outHeight / 2.0
    val dx = state.x * outWidth
    val dy = state.y * outHeight
    val (cosine, sine) = unitRotation(state.rotation)
    val a = state.scale * cosine
    val b = state.scale * sine
    val c = 0.0 - b
    val d = a
    val tx = cx + dx - (a * cx + c * cy)
    val ty = cy + dy - (b * cx + d * cy)
    return Affine(a, b, c, d, tx, ty)
  }

  fun destPoint(state: TransformState, outWidth: Int, outHeight: Int, x: Double, y: Double): PointD? {
    if (!(state.scale > 0)) return null
    val cx = outWidth / 2.0
    val cy = outHeight / 2.0
    val ux = x - cx - state.x * outWidth
    val uy = y - cy - state.y * outHeight
    val (cosine, sine) = unitRotation(state.rotation)
    return PointD(
      cx + (cosine * ux + sine * uy) / state.scale,
      cy + (cosine * uy - sine * ux) / state.scale
    )
  }
}
