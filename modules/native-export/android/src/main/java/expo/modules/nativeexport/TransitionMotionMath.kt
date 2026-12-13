package expo.modules.nativeexport

import kotlin.math.roundToInt

internal object TransitionMotionMath {
  val types = listOf(
    "slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out",
    "wipe-left", "wipe-right", "wipe-up", "wipe-down",
  )
  const val ZOOM_GAIN: Double = 1.0

  data class Frame(
    val priorDx: Double = 0.0, val priorDy: Double = 0.0, val priorScale: Double = 1.0,
    val currentDx: Double = 0.0, val currentDy: Double = 0.0, val currentScale: Double = 1.0,
    val revealX0: Int = 0, val revealY0: Int = 0, val revealX1: Int, val revealY1: Int,
    val mix: Double = 1.0,
  )

  fun isMotion(type: String): Boolean = type in types

  fun edgePx(progress: Double, lengthPx: Int): Int {
    if (progress <= 0.0) return 0
    if (progress >= 1.0) return lengthPx
    return (progress * lengthPx).roundToInt()
  }

  fun frame(type: String, progress: Double, width: Int, height: Int): Frame? {
    val p = progress.coerceIn(0.0, 1.0)
    val frame = Frame(revealX1 = width, revealY1 = height)
    return when (type) {
      "wipe-right" -> frame.copy(revealX1 = edgePx(p, width))
      "wipe-left" -> frame.copy(revealX0 = width - edgePx(p, width))
      "wipe-down" -> frame.copy(revealY1 = edgePx(p, height))
      "wipe-up" -> frame.copy(revealY0 = height - edgePx(p, height))
      "slide-left" -> {
        val step = edgePx(p, width)
        val boundary = width - step
        frame.copy(priorDx = (0 - step).toDouble(), currentDx = boundary.toDouble(), revealX0 = boundary)
      }
      "slide-right" -> {
        val step = edgePx(p, width)
        frame.copy(priorDx = step.toDouble(), currentDx = (step - width).toDouble(), revealX1 = step)
      }
      "slide-up" -> {
        val step = edgePx(p, height)
        val boundary = height - step
        frame.copy(priorDy = (0 - step).toDouble(), currentDy = boundary.toDouble(), revealY0 = boundary)
      }
      "slide-down" -> {
        val step = edgePx(p, height)
        frame.copy(priorDy = step.toDouble(), currentDy = (step - height).toDouble(), revealY1 = step)
      }
      "zoom-in" -> frame.copy(priorScale = 1.0 + ZOOM_GAIN * p, mix = p)
      "zoom-out" -> frame.copy(currentScale = 1.0 + ZOOM_GAIN * (1.0 - p), mix = p)
      else -> null
    }
  }

  fun reveals(frame: Frame, x: Int, y: Int): Boolean =
    x >= frame.revealX0 && x < frame.revealX1 && y >= frame.revealY0 && y < frame.revealY1

  fun sourcePoint(dx: Double, dy: Double, scale: Double, width: Int, height: Int, x: Int, y: Int): Pair<Double, Double> {
    val cx = width / 2.0
    val cy = height / 2.0
    return Pair(cx + ((x + 0.5) - cx) / scale - dx, cy + ((y + 0.5) - cy) / scale - dy)
  }
}
