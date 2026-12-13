enum TransitionMotionMath {
  static let types = [
    "slide-left", "slide-right", "slide-up", "slide-down", "zoom-in", "zoom-out",
    "wipe-left", "wipe-right", "wipe-up", "wipe-down",
  ]
  static let zoomGain: Double = 1

  struct Frame: Equatable {
    var priorDx: Double = 0, priorDy: Double = 0, priorScale: Double = 1
    var currentDx: Double = 0, currentDy: Double = 0, currentScale: Double = 1
    var revealX0: Int = 0, revealY0: Int = 0
    var revealX1: Int, revealY1: Int
    var mix: Double = 1
  }

  static func isMotion(_ type: String) -> Bool {
    types.contains(type)
  }

  static func edgePx(progress: Double, lengthPx: Int) -> Int {
    if progress <= 0 { return 0 }
    if progress >= 1 { return lengthPx }
    return Int((progress * Double(lengthPx)).rounded())
  }

  static func frame(type: String, progress: Double, width: Int, height: Int) -> Frame? {
    let p = max(0, min(1, progress))
    var frame = Frame(revealX1: width, revealY1: height)
    switch type {
    case "wipe-right":
      frame.revealX1 = edgePx(progress: p, lengthPx: width)
    case "wipe-left":
      frame.revealX0 = width - edgePx(progress: p, lengthPx: width)
    case "wipe-down":
      frame.revealY1 = edgePx(progress: p, lengthPx: height)
    case "wipe-up":
      frame.revealY0 = height - edgePx(progress: p, lengthPx: height)
    case "slide-left":
      let step = edgePx(progress: p, lengthPx: width)
      frame.priorDx = Double(0 - step)
      frame.revealX0 = width - step
      frame.currentDx = Double(frame.revealX0)
    case "slide-right":
      let step = edgePx(progress: p, lengthPx: width)
      frame.revealX1 = step
      frame.priorDx = Double(step)
      frame.currentDx = Double(step - width)
    case "slide-up":
      let step = edgePx(progress: p, lengthPx: height)
      frame.priorDy = Double(0 - step)
      frame.revealY0 = height - step
      frame.currentDy = Double(frame.revealY0)
    case "slide-down":
      let step = edgePx(progress: p, lengthPx: height)
      frame.revealY1 = step
      frame.priorDy = Double(step)
      frame.currentDy = Double(step - height)
    case "zoom-in":
      frame.priorScale = 1 + zoomGain * p
      frame.mix = p
    case "zoom-out":
      frame.currentScale = 1 + zoomGain * (1 - p)
      frame.mix = p
    default:
      return nil
    }
    return frame
  }

  static func reveals(_ frame: Frame, x: Int, y: Int) -> Bool {
    x >= frame.revealX0 && x < frame.revealX1 && y >= frame.revealY0 && y < frame.revealY1
  }

  static func sourcePoint(dx: Double, dy: Double, scale: Double,
                          width: Int, height: Int, x: Int, y: Int) -> (u: Double, v: Double) {
    let cx = Double(width) / 2
    let cy = Double(height) / 2
    return (cx + ((Double(x) + 0.5) - cx) / scale - dx,
            cy + ((Double(y) + 0.5) - cy) / scale - dy)
  }
}
