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
