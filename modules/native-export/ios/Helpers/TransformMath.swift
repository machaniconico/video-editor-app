import CoreGraphics
import Foundation

enum TransformMath {
  struct Affine: Equatable {
    let a: Double
    let b: Double
    let c: Double
    let d: Double
    let tx: Double
    let ty: Double
  }

  private static func unitRotation(_ degrees: Double) -> (cosine: Double, sine: Double) {
    if degrees.truncatingRemainder(dividingBy: 90) == 0 {
      let quarter = ((degrees / 90).truncatingRemainder(dividingBy: 4) + 4).truncatingRemainder(dividingBy: 4)
      switch quarter {
      case 0: return (1, 0)
      case 1: return (0, 1)
      case 2: return (-1, 0)
      default: return (0, -1)
      }
    }
    let radians = degrees * Double.pi / 180
    return (cos(radians), sin(radians))
  }

  static func matrix(_ state: TransformState, outWidth: Double, outHeight: Double) -> Affine {
    let cx = outWidth / 2
    let cy = outHeight / 2
    let dx = state.x * outWidth
    let dy = state.y * outHeight
    let (cosine, sine) = unitRotation(state.rotation)
    let a = state.scale * cosine
    let b = state.scale * sine
    let c = 0 - b
    let d = a
    let tx = cx + dx - (a * cx + c * cy)
    let ty = cy + dy - (b * cx + d * cy)
    return Affine(a: a, b: b, c: c, d: d, tx: tx, ty: ty)
  }

  static func destPoint(_ state: TransformState, outWidth: Double, outHeight: Double,
                        x: Double, y: Double) -> CGPoint? {
    guard state.scale > 0 else { return nil }
    let cx = outWidth / 2
    let cy = outHeight / 2
    let ux = x - cx - state.x * outWidth
    let uy = y - cy - state.y * outHeight
    let (cosine, sine) = unitRotation(state.rotation)
    return CGPoint(x: cx + (cosine * ux + sine * uy) / state.scale,
                   y: cy + (cosine * uy - sine * ux) / state.scale)
  }

  static func coreImage(_ state: TransformState, outWidth: Double, outHeight: Double) -> CGAffineTransform? {
    guard state.scale > 0 else { return nil }
    // Reflect across the horizontal center to use Core Image's bottom-left coordinates.
    let reflected = TransformState(x: state.x, y: -state.y, scale: state.scale, rotation: -state.rotation)
    let m = matrix(reflected, outWidth: outWidth, outHeight: outHeight)
    return CGAffineTransform(a: m.a, b: m.b, c: m.c, d: m.d, tx: m.tx, ty: m.ty)
  }
}
