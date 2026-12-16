import Foundation

enum MaskShape: String, CaseIterable, Equatable { case rectangle, ellipse }

struct MaskKeyframe: Equatable {
  let t, x, y, width, height, rotation: Double
  let ease: String
}

struct SegmentMask: Equatable {
  let shape: MaskShape
  let x, y, width, height, feather: Double
  let inverted: Bool
  var rotation: Double? = nil
  var keyframes: [MaskKeyframe]? = nil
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

extension MaskMath {
  static let keyFeature = "key.mask"
  static let maxKeyframes = 256

  struct State: Equatable {
    let x, y, width, height, rotation: Double
  }

  struct RotatedUniforms: Equatable {
    let cx, cy, hw, hh, feather, rc, rx, ry: Double
    let ellipse, inverted: Bool
  }

  static func usesKey(_ mask: SegmentMask) -> Bool {
    mask.rotation != nil || mask.keyframes != nil
  }

  static func state(_ mask: SegmentMask, at time: Double) -> State {
    guard let keys = mask.keyframes, let first = keys.first, let last = keys.last else {
      return State(x: mask.x, y: mask.y, width: mask.width, height: mask.height, rotation: mask.rotation ?? 0)
    }
    func snapshot(_ k: MaskKeyframe) -> State {
      State(x: k.x, y: k.y, width: k.width, height: k.height, rotation: k.rotation)
    }
    if time <= first.t { return snapshot(first) }
    guard let i = keys.firstIndex(where: { time < $0.t }) else { return snapshot(last) }
    let a = keys[i - 1], b = keys[i]
    if time == a.t { return snapshot(a) }
    let u = (time - a.t) / (b.t - a.t)
    let e: Double
    switch b.ease {
    case "ease-in": e = u * u
    case "ease-out": e = u * (2 - u)
    case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u
    default: e = u
    }
    func mix(_ x: Double, _ y: Double) -> Double { x + (y - x) * e }
    return State(x: mix(a.x, b.x), y: mix(a.y, b.y), width: mix(a.width, b.width),
                 height: mix(a.height, b.height), rotation: mix(a.rotation, b.rotation))
  }

  static func uniforms(_ mask: SegmentMask, at time: Double, aspect: Double) -> RotatedUniforms {
    let s = state(mask, at: time)
    let hw = s.width / 200, hh = s.height / 200
    let theta = s.rotation * .pi / 180
    return RotatedUniforms(cx: s.x / 100 + hw, cy: s.y / 100 + hh, hw: hw, hh: hh,
                           feather: mask.feather / 50, rc: cos(theta), rx: sin(theta) / aspect, ry: sin(theta) * aspect,
                           ellipse: mask.shape == .ellipse, inverted: mask.inverted)
  }

  static func coverage(_ u: RotatedUniforms, x: Double, y: Double) -> Double {
    var s = 0.0
    if u.hw > 0 && u.hh > 0 {
      let du = x - u.cx, dv = y - u.cy
      let qx = abs(du * u.rc + dv * u.rx) / u.hw
      let qy = abs(dv * u.rc - du * u.ry) / u.hh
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

  static func alpha(_ masks: [SegmentMask], x: Double, y: Double, at time: Double, aspect: Double) -> Double {
    masks.reduce(1) { $0 * coverage(uniforms($1, at: time, aspect: aspect), x: x, y: y) }
  }
}
