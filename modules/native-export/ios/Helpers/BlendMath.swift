import Foundation

// The separable blend modes a plan can carry (fx.blend, SPEC section 3.2). "normal" is the absence of `blend`.
enum LayerBlend: String, CaseIterable, Equatable {
  case multiply, screen, overlay, darken, lighten
  case colorDodge = "color-dodge", colorBurn = "color-burn"
  case hardLight = "hard-light", softLight = "soft-light"
  case difference, exclusion
}

// SPEC section 4: W3C Compositing and Blending Level 1 on encoded code values in 0...1, over an opaque backdrop.
enum BlendMath {
  static let feature = "fx.blend"

  private static func clamp01(_ x: Double) -> Double { min(1, max(0, x)) }

  // B(Cb, Cs) of SPEC 4.2. Inputs are clamped to 0...1.
  static func channel(_ mode: LayerBlend, backdrop: Double, source: Double) -> Double {
    let cb = clamp01(backdrop)
    let cs = clamp01(source)
    switch mode {
    case .multiply: return cb * cs
    case .screen: return cb + cs - cb * cs
    case .overlay: return cb <= 0.5 ? 2 * cb * cs : cs + (2 * cb - 1) - cs * (2 * cb - 1)
    case .darken: return min(cb, cs)
    case .lighten: return max(cb, cs)
    case .colorDodge:
      if cb == 0 { return 0 }
      if cs == 1 { return 1 }
      return min(1, cb / (1 - cs))
    case .colorBurn:
      if cb == 1 { return 1 }
      if cs == 0 { return 0 }
      return 1 - min(1, (1 - cb) / cs)
    case .hardLight: return cs <= 0.5 ? 2 * cb * cs : cb + (2 * cs - 1) - cb * (2 * cs - 1)
    case .softLight:
      if cs <= 0.5 { return cb - (1 - 2 * cs) * cb * (1 - cb) }
      let d = cb <= 0.25 ? ((16 * cb - 12) * cb + 4) * cb : cb.squareRoot()
      return cb + (2 * cs - 1) * (d - cb)
    case .difference: return abs(cb - cs)
    case .exclusion: return cb + cs - 2 * cb * cs
    }
  }

  // SPEC 4.1. `src` is premultiplied, `dst` opaque. mode nil is LayerMath.over (the BASE source-over).
  static func over(_ mode: LayerBlend?, src: (r: Double, g: Double, b: Double, a: Double),
                   dst: (r: Double, g: Double, b: Double), opacity: Double) -> (r: Double, g: Double, b: Double) {
    guard let mode else { return LayerMath.over(src: src, dst: dst, opacity: opacity) }
    let o = clamp01(opacity)
    let alpha = src.a * o
    guard alpha > 0 else { return dst }
    func one(_ s: Double, _ d: Double) -> Double {
      let cs = src.a > 0 ? clamp01(s / src.a) : 0
      return clamp01((1 - alpha) * d + alpha * channel(mode, backdrop: d, source: cs))
    }
    return (r: one(src.r, dst.r), g: one(src.g, dst.g), b: one(src.b, dst.b))
  }
}
