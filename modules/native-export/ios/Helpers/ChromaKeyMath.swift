import Foundation

// A clip's chroma key as the plan carries it: byte RGB key colour and percent settings.
struct ChromaKey: Equatable {
  let red: Int
  let green: Int
  let blue: Int
  let similarity: Double
  let smoothness: Double
  let spill: Double
}

// The fx.chroma matte and spill suppression (SPEC §4). The GPU kernel is a transcription of `shade`.
enum ChromaKeyMath {
  static let feature = "fx.chroma"

  struct Uniforms: Equatable {
    let keyY, keyCb, keyCr, chromaScale, achromaticWeight, lumaWeight: Double
    let similarity, smoothness, spill, inverseChromaSquared: Double
    let redOffset, greenOffset, blueOffset: Double
  }

  static func clamp01(_ value: Double) -> Double { min(1, max(0, value)) }

  // Full-range BT.601 from normalized RGB.
  static func ycbcr(_ r: Double, _ g: Double, _ b: Double) -> (y: Double, cb: Double, cr: Double) {
    let y = g + 0.299 * (r - g) + 0.114 * (b - g)
    return (y, (b - y) / 1.772, (r - y) / 1.402)
  }

  static func uniforms(_ key: ChromaKey) -> Uniforms {
    let r = Double(key.red) / 255, g = Double(key.green) / 255, b = Double(key.blue) / 255
    let (keyY, keyCb, keyCr) = ycbcr(r, g, b)
    let chroma = (keyCb * keyCb + keyCr * keyCr).squareRoot()
    let achromaticWeight = clamp01((0.08 - chroma) / (0.08 - 1.0 / 255))
    let lumaWeight = clamp01((0.35 - chroma) / (0.35 - 0.15))
    let neutralGain = 1 + (max(0.5 / max(chroma, 1e-6), 1) - 1) * (1 - lumaWeight)
    let chromaScale = (1 + 1.5 * achromaticWeight) * neutralGain
    let spill = key.spill / 100 * (1 - achromaticWeight)
    return Uniforms(
      keyY: keyY, keyCb: keyCb, keyCr: keyCr, chromaScale: chromaScale,
      achromaticWeight: achromaticWeight, lumaWeight: lumaWeight,
      similarity: key.similarity / 100, smoothness: key.smoothness / 100, spill: spill,
      inverseChromaSquared: spill > 0 ? 1 / (chroma * chroma) : 0,
      redOffset: r - keyY, greenOffset: g - keyY, blueOffset: b - keyY
    )
  }

  // Straight (r', g', b', alpha) for a normalized source colour. Source alpha is taken as 1.
  static func shade(red: Double, green: Double, blue: Double, _ u: Uniforms)
    -> (red: Double, green: Double, blue: Double, alpha: Double) {
    let (y, cb, cr) = ycbcr(red, green, blue)
    let delta = y - u.keyY
    let side = max(delta < 0 ? u.keyY : 1 - u.keyY, 0.05)
    let gain = min(2.5, u.achromaticWeight + (1 - u.achromaticWeight) / side)
    let luma = delta * gain * u.lumaWeight
    let dCb = (cb - u.keyCb) * u.chromaScale
    let dCr = (cr - u.keyCr) * u.chromaScale
    let d = clamp01((dCb * dCb + dCr * dCr + luma * luma).squareRoot())
    let alpha: Double
    if d <= u.similarity {
      alpha = 0
    } else if u.smoothness == 0 {
      alpha = 1
    } else {
      let t = clamp01((d - u.similarity) / u.smoothness)
      alpha = t * t * (3 - 2 * t)
    }
    guard u.spill > 0 else { return (red, green, blue, alpha) }
    let along = cb * u.keyCb + cr * u.keyCr
    let across = abs(cb * u.keyCr - cr * u.keyCb)
    let amount = max(0, along - across) * u.inverseChromaSquared * u.spill
    func limit(_ c: Double, _ o: Double) -> Double { o > 0 ? c / o : (o < 0 ? (1 - c) / -o : .infinity) }
    let scale = min(amount, limit(red, u.redOffset), limit(green, u.greenOffset), limit(blue, u.blueOffset))
    return (clamp01(red - scale * u.redOffset), clamp01(green - scale * u.greenOffset),
            clamp01(blue - scale * u.blueOffset), alpha)
  }
}
