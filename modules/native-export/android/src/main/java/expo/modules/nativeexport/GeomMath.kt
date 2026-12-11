package expo.modules.nativeexport

// RenderPlan v2 geometry (geom.crop + geom.flip). All rects use a top-left origin with y pointing down.
internal data class RectD(val x: Double, val y: Double, val width: Double, val height: Double) {
  val right get() = x + width
  val bottom get() = y + height
}

internal data class PointD(val x: Double, val y: Double)

internal object GeomMath {
  class Layout(
    // The cropped region of the oriented source frame.
    val crop: RectD,
    // Where that region lands in the output after the contain fit.
    val dest: RectD,
    private val flipH: Boolean,
    private val flipV: Boolean
  ) {
    // Maps an output point to the oriented source frame. Null outside the half-open destination.
    fun sourcePoint(x: Double, y: Double): PointD? {
      if (dest.width <= 0 || dest.height <= 0 || x < dest.x || x >= dest.right || y < dest.y || y >= dest.bottom) {
        return null
      }
      var u = (x - dest.x) / dest.width
      var v = (y - dest.y) / dest.height
      if (flipH) u = 1 - u
      if (flipV) v = 1 - v
      return PointD(crop.x + u * crop.width, crop.y + v * crop.height)
    }
  }

  // Order is orientation (already applied to width/height), crop, flip, contain.
  fun layout(width: Int, height: Int, geom: Geom?, outWidth: Int, outHeight: Int): Layout {
    val insets = geom?.crop
    val t = insets?.t ?: 0.0
    val r = insets?.r ?: 0.0
    val b = insets?.b ?: 0.0
    val l = insets?.l ?: 0.0
    // Each edge is computed on its own and the size is the difference of opposing edges, so no
    // width * (1 - l - r) cancellation can move an exact edge. Edges are snapped to a 1e-9 grid
    // (e.g. 720 * (1 - 0.3) = 503.99999999999994 becomes 504).
    val left = snap(l * width)
    val right = snap(width * (1 - r))
    val top = snap(t * height)
    val bottom = snap(height * (1 - b))
    val crop = RectD(left, top, right - left, bottom - top)
    val dest = fit(crop.width, crop.height, outWidth.toDouble(), outHeight.toDouble())
    return Layout(crop, dest, geom?.flipH ?: false, geom?.flipV ?: false)
  }

  private fun snap(value: Double): Double = Math.round(value * 1e9) / 1e9

  // Contain fit that keeps the constrained dimension exactly equal to the output dimension. Multiplying
  // before dividing (cw * outH / ch) avoids the rounded scale undershooting.
  private fun fit(cw: Double, ch: Double, outWidth: Double, outHeight: Double): RectD {
    if (!(cw > 0 && ch > 0)) return RectD(0.0, 0.0, 0.0, 0.0)
    val fitWidth: Double
    val fitHeight: Double
    if (outWidth / cw <= outHeight / ch) {
      fitWidth = outWidth
      fitHeight = ch * outWidth / cw
    } else {
      fitHeight = outHeight
      fitWidth = cw * outHeight / ch
    }
    return RectD((outWidth - fitWidth) / 2, (outHeight - fitHeight) / 2, fitWidth, fitHeight)
  }
}
