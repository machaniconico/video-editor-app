import CoreGraphics

// RenderPlan v2 geometry (geom.crop + geom.flip). Fractions are of the oriented frame, top-left origin.
struct CropInsets: Equatable {
  let t: CGFloat
  let r: CGFloat
  let b: CGFloat
  let l: CGFloat
}

struct Geom: Equatable {
  let crop: CropInsets?
  let flipH: Bool
  let flipV: Bool
}

enum GeomMath {
  // All rects use a top-left origin with y pointing down.
  struct Layout {
    // The cropped region of the oriented source frame.
    let crop: CGRect
    // Where that region lands in the output after the contain fit.
    let dest: CGRect
    let flipH: Bool
    let flipV: Bool

    // Maps an output point to the oriented source frame. Nil outside the half-open destination.
    func sourcePoint(x: CGFloat, y: CGFloat) -> CGPoint? {
      guard dest.width > 0, dest.height > 0,
            x >= dest.minX, x < dest.maxX, y >= dest.minY, y < dest.maxY else { return nil }
      var u = (x - dest.minX) / dest.width
      var v = (y - dest.minY) / dest.height
      if flipH { u = 1 - u }
      if flipV { v = 1 - v }
      return CGPoint(x: crop.minX + u * crop.width, y: crop.minY + v * crop.height)
    }
  }

  // Order is orientation (already applied to width/height), crop, flip, contain.
  static func layout(width: CGFloat, height: CGFloat, geom: Geom?,
                     outWidth: CGFloat, outHeight: CGFloat) -> Layout {
    let insets = geom?.crop
    let t = insets?.t ?? 0
    let r = insets?.r ?? 0
    let b = insets?.b ?? 0
    let l = insets?.l ?? 0
    // Each edge is computed on its own and the size is the difference of opposing edges, so no
    // width * (1 - l - r) cancellation can move an exact edge. Edges are snapped to a 1e-9 grid
    // (e.g. 720 * (1 - 0.3) = 503.99999999999994 becomes 504).
    let left = snap(l * width)
    let right = snap(width * (1 - r))
    let top = snap(t * height)
    let bottom = snap(height * (1 - b))
    let crop = CGRect(x: left, y: top, width: right - left, height: bottom - top)
    let dest = fit(cropWidth: crop.width, cropHeight: crop.height, outWidth: outWidth, outHeight: outHeight)
    return Layout(crop: crop, dest: dest, flipH: geom?.flipH ?? false, flipV: geom?.flipV ?? false)
  }

  private static func snap(_ value: CGFloat) -> CGFloat {
    (value * 1e9).rounded() / 1e9
  }

  // Contain fit that keeps the constrained dimension exactly equal to the output dimension. Multiplying
  // before dividing (cw * outH / ch) avoids the rounded scale undershooting. v1 AspectFit is untouched.
  private static func fit(cropWidth cw: CGFloat, cropHeight ch: CGFloat,
                          outWidth: CGFloat, outHeight: CGFloat) -> CGRect {
    guard cw > 0, ch > 0 else { return .zero }
    let fitWidth: CGFloat
    let fitHeight: CGFloat
    if outWidth / cw <= outHeight / ch {
      fitWidth = outWidth
      fitHeight = ch * outWidth / cw
    } else {
      fitHeight = outHeight
      fitWidth = cw * outHeight / ch
    }
    return CGRect(x: (outWidth - fitWidth) / 2, y: (outHeight - fitHeight) / 2,
                  width: fitWidth, height: fitHeight)
  }
}
