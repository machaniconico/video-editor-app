import CoreGraphics

enum AspectFit {
  static func calculate(width: CGFloat, height: CGFloat, outWidth: CGFloat, outHeight: CGFloat,
                        rotation: Int = 0) -> CGRect {
    let swap = abs(rotation % 180) == 90
    let w = swap ? height : width
    let h = swap ? width : height
    let scale = min(outWidth / w, outHeight / h)
    let fitWidth = w * scale
    let fitHeight = h * scale
    return CGRect(x: (outWidth - fitWidth) / 2, y: (outHeight - fitHeight) / 2,
                  width: fitWidth, height: fitHeight)
  }
}
