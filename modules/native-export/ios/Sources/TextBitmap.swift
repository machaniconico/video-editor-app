import CoreImage
import CoreText

extension RGBA {
  var cgColor: CGColor {
    CGColor(srgbRed: red, green: green, blue: blue, alpha: alpha)
  }
}

struct TextBitmap {
  let window: TextWindow
  let image: CIImage

  init?(_ layer: TextLayer, outputHeight: CGFloat, stickerScale: CGFloat? = nil) {
    guard TextBox.hasText(layer.text) else { return nil }
    let baseFont = layer.family.map { CTFontCreateWithName($0 as CFString, layer.fontSize, nil) }
      ?? CTFontCreateUIFontForLanguage(.system, layer.fontSize, nil)
      ?? CTFontCreateWithName("Helvetica" as CFString, layer.fontSize, nil)
    var traits: CTFontSymbolicTraits = []
    if layer.bold { traits.insert(.boldTrait) }
    if layer.italic { traits.insert(.italicTrait) }
    let font = traits.isEmpty ? baseFont
      : CTFontCreateCopyWithSymbolicTraits(baseFont, layer.fontSize, nil, traits, traits) ?? baseFont
    let attributes: [NSAttributedString.Key: Any] = [
      NSAttributedString.Key(kCTFontAttributeName as String): font,
      NSAttributedString.Key(kCTKernAttributeName as String): layer.letterSpacing,
      NSAttributedString.Key(kCTForegroundColorFromContextAttributeName as String): true
    ]
    let lines = TextBox.lines(layer.text).map { text in
      CTLineCreateWithAttributedString(NSAttributedString(string: String(text), attributes: attributes))
    }
    var ascent = CTFontGetAscent(font)
    var descent = CTFontGetDescent(font)
    let widths = lines.map { line in
      var lineAscent: CGFloat = 0
      var lineDescent: CGFloat = 0
      let width = CTLineGetTypographicBounds(line, &lineAscent, &lineDescent, nil)
      ascent = max(ascent, lineAscent)
      descent = max(descent, lineDescent)
      return CGFloat(width)
    }
    let width = max(1, ceil(widths.max() ?? 0))
    let lineStep = (ascent + descent + CTFontGetLeading(font)) * layer.lineHeight
    let height = max(1, ceil(ascent + descent + lineStep * CGFloat(lines.count - 1)))
    let padH = layer.background?.padH ?? 0
    let padV = layer.background?.padV ?? 0
    let box = TextBox.padded(width: width, height: height, padH: padH, padV: padV)
    let shadowGutter = layer.shadow.map { max(abs($0.dx), abs($0.dy)) + 2 * $0.blur } ?? 0
    let gutter = ceil(max(1, layer.outline?.width ?? 0, shadowGutter))
    let bitmap = TextBox.padded(width: box.width, height: box.height, padH: gutter, padV: gutter)
    let scale = stickerScale.map {
      CGFloat(StickerMath.rasterScale(boxWidth: Double(bitmap.width), boxHeight: Double(bitmap.height),
                                    scale: Double($0)))
    } ?? bitmap.bitmapScale
    guard bitmap.width.isFinite, bitmap.height.isFinite, scale > 0 else { return nil }
    let maxSide = stickerScale == nil ? 4096 : Int(StickerMath.maxRasterSide)
    let pixelWidth = min(maxSide, max(1, Int(ceil(bitmap.width * scale))))
    let pixelHeight = min(maxSide, max(1, Int(ceil(bitmap.height * scale))))
    guard let context = CGContext(
      data: nil, width: pixelWidth, height: pixelHeight, bitsPerComponent: 8, bytesPerRow: 0,
      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { return nil }

    context.translateBy(x: CGFloat(pixelWidth) / 2, y: CGFloat(pixelHeight) / 2)
    context.scaleBy(x: scale, y: scale)
    context.translateBy(x: -box.centerX, y: -box.centerY)
    if let background = layer.background {
      let radius = min(background.radius, box.centerX, box.centerY)
      context.setFillColor(background.color.cgColor)
      context.addPath(CGPath(roundedRect: CGRect(x: 0, y: 0, width: box.width, height: box.height),
                             cornerWidth: radius, cornerHeight: radius, transform: nil))
      context.fillPath()
    }

    context.saveGState()
    if let shadow = layer.shadow {
      // Quartz shadow parameters are in device coordinates.
      context.setShadow(offset: CGSize(width: shadow.dx * scale, height: -shadow.dy * scale),
                        blur: shadow.blur * scale, color: shadow.color.cgColor)
    }
    context.beginTransparencyLayer(auxiliaryInfo: nil)
    context.textMatrix = .identity
    for (index, line) in lines.enumerated() {
      let slack = width - widths[index]
      let alignedX = layer.align == "right" ? slack : layer.align == "center" ? slack / 2 : 0
      let position = CGPoint(x: padH + alignedX, y: padV + height - ascent - lineStep * CGFloat(index))
      if let outline = layer.outline, outline.width > 0 {
        context.setStrokeColor(outline.color.cgColor)
        context.setLineWidth(outline.width * 2)
        context.setLineJoin(.round)
        context.setTextDrawingMode(.stroke)
        context.textPosition = position
        CTLineDraw(line, context)
      }
      context.setFillColor(layer.color.cgColor)
      context.setTextDrawingMode(.fill)
      context.textPosition = position
      CTLineDraw(line, context)
    }
    context.endTransparencyLayer()
    context.restoreGState()
    guard let cgImage = context.makeImage() else { return nil }

    self.window = layer.window
    self.image = CIImage(cgImage: cgImage)
      .transformed(by: CGAffineTransform(translationX: -CGFloat(pixelWidth) / 2,
                                        y: -CGFloat(pixelHeight) / 2))
      .transformed(by: CGAffineTransform(scaleX: (stickerScale ?? 1) / scale, y: (stickerScale ?? 1) / scale))
      .transformed(by: CGAffineTransform(rotationAngle: -layer.rotation * .pi / 180))
      .transformed(by: CGAffineTransform(translationX: layer.x + box.centerX,
                                        y: outputHeight - layer.y - box.centerY))
  }
}
