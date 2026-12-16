import Foundation

enum MaskShape: String, CaseIterable, Equatable { case rectangle, ellipse }

struct SegmentMask: Equatable {
  let shape: MaskShape
  let x, y, width, height, feather: Double
  let inverted: Bool
}

enum MaskMath {
  static let feature = "fx.mask"
  static let maxMasks = 8

  struct Uniforms: Equatable {
    let cx, cy, hw, hh, feather: Double
    let ellipse, inverted: Bool
  }

  static func uniforms(_ mask: SegmentMask) -> Uniforms {
    let hw = mask.width / 200, hh = mask.height / 200
    return Uniforms(cx: mask.x / 100 + hw, cy: mask.y / 100 + hh, hw: hw, hh: hh,
                    feather: mask.feather / 50, ellipse: mask.shape == .ellipse, inverted: mask.inverted)
  }

  static func coverage(_ u: Uniforms, x: Double, y: Double) -> Double {
    var s = 0.0
    if u.hw > 0 && u.hh > 0 {
      let qx = abs(x - u.cx) / u.hw, qy = abs(y - u.cy) / u.hh
      let d = u.ellipse ? sqrt(qx * qx + qy * qy) : max(qx, qy)
      if u.feather > 0 {
        let t = min(1, max(0, (1 - d) / u.feather))
        s = t * t * (3 - 2 * t)
      } else {
        s = d < 1 ? 1 : 0
      }
    }
    return u.inverted ? 1 - s : s
  }

  static func alpha(_ masks: [SegmentMask], x: Double, y: Double) -> Double {
    masks.reduce(1) { $0 * coverage(uniforms($1), x: x, y: y) }
  }
}
