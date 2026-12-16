import Foundation

struct MaskPoint: Equatable {
  let x, y: Double
}

struct PolyMask: Equatable {
  let points: [MaskPoint]
  let feather: Double
  let inverted: Bool
}

enum MaskPolyMath {
  static let feature = "fx.mask.poly"
  static let minPoints = 3, maxPoints = 16, maxSegmentPoints = 32

  struct Uniforms: Equatable {
    let points: [MaskPoint]
    let band, aspect: Double
    let inverted: Bool
  }

  static func uniforms(_ mask: PolyMask, aspect: Double) -> Uniforms {
    let xs = mask.points.map(\.x), ys = mask.points.map(\.y)
    let radius = min((xs.max()! - xs.min()!) / 100 * aspect, (ys.max()! - ys.min()!) / 100) / 2
    let points = mask.points.map { MaskPoint(x: $0.x / 100 * aspect, y: $0.y / 100) }
    return Uniforms(points: points, band: mask.feather / 50 * radius, aspect: aspect, inverted: mask.inverted)
  }

  static func coverage(_ u: Uniforms, x: Double, y: Double) -> Double {
    let px = x * u.aspect
    var inside = false, distance = Double.infinity
    for i in u.points.indices {
      let a = u.points[i], b = u.points[(i + 1) % u.points.count]
      let ex = b.x - a.x, ey = b.y - a.y, wx = px - a.x, wy = y - a.y
      if (a.y > y) != (b.y > y), px < a.x + wy / ey * ex { inside.toggle() }
      let length2 = ex * ex + ey * ey
      let h = length2 > 0 ? min(1, max(0, (wx * ex + wy * ey) / length2)) : 0
      let dx = wx - ex * h, dy = wy - ey * h
      distance = min(distance, sqrt(dx * dx + dy * dy))
    }
    let t = u.band > 0 ? min(1, distance / u.band) : 1
    let s = inside ? t * t * (3 - 2 * t) : 0
    return u.inverted ? 1 - s : s
  }

  static func alpha(_ masks: [PolyMask], x: Double, y: Double, aspect: Double) -> Double {
    masks.reduce(1) { $0 * coverage(uniforms($1, aspect: aspect), x: x, y: y) }
  }
}
