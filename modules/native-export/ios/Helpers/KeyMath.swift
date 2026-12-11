struct OpacityKey: Equatable {
  let t: Double
  let v: Double
  let ease: String
}

enum KeyMath {
  static func opacity(_ keys: [OpacityKey], at time: Double) -> Double {
    guard let first = keys.first, let last = keys.last else { return 1 }
    if time <= first.t { return first.v }
    guard let right = keys.firstIndex(where: { time < $0.t }) else { return last.v }
    let a = keys[right - 1]
    let b = keys[right]
    if time == a.t { return a.v }
    let u = (time - a.t) / (b.t - a.t)
    let e: Double
    switch b.ease {
    case "ease-in": e = u * u
    case "ease-out": e = u * (2 - u)
    case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u
    default: e = u
    }
    return a.v + (b.v - a.v) * e
  }
}

struct TransformKey: Equatable {
  let prop: String
  let t: Double
  let v: Double
  let ease: String
}

struct TransformState: Equatable {
  let x: Double
  let y: Double
  let scale: Double
  let rotation: Double
}

extension KeyMath {
  static func transform(_ keys: [TransformKey], at time: Double) -> TransformState {
    TransformState(x: valueAt(keys, prop: "x", time: time, defaultValue: 0),
                   y: valueAt(keys, prop: "y", time: time, defaultValue: 0),
                   scale: valueAt(keys, prop: "scale", time: time, defaultValue: 1),
                   rotation: valueAt(keys, prop: "rotation", time: time, defaultValue: 0))
  }

  private static func valueAt(_ keys: [TransformKey], prop: String, time: Double, defaultValue: Double) -> Double {
    var left: TransformKey?
    for right in keys where right.prop == prop {
      if time <= right.t {
        guard let left, time != right.t else { return right.v }
        let u = (time - left.t) / (right.t - left.t)
        let e: Double
        switch right.ease {
        case "ease-in": e = u * u
        case "ease-out": e = u * (2 - u)
        case "ease-in-out": e = u < 0.5 ? 2 * u * u : -1 + (4 - 2 * u) * u
        default: e = u
        }
        return left.v + (right.v - left.v) * e
      }
      left = right
    }
    return left?.v ?? defaultValue
  }
}
