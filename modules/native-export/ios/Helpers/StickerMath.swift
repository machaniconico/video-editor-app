import Foundation

enum StickerMath {
  static let maxCount = 64, maxEmojiUnits = 64, maxIdUnits = 128
  static let minScale = 0.1, maxScale = 10.0, maxSizePx = 4096.0, maxRasterSide = 1024.0

  static func point(x: Double, y: Double, boxWidth: Double, boxHeight: Double,
                    scale: Double, rotationDeg: Double, u: Double, v: Double) -> (x: Double, y: Double) {
    let angle = rotationDeg * .pi / 180
    let dx = scale * ((u - 0.5) * boxWidth)
    let dy = scale * ((v - 0.5) * boxHeight)
    return (x + boxWidth / 2 + dx * cos(angle) - dy * sin(angle),
            y + boxHeight / 2 + dx * sin(angle) + dy * cos(angle))
  }

  static func rasterScale(boxWidth: Double, boxHeight: Double, scale: Double) -> Double {
    min(scale, maxRasterSide / max(boxWidth, boxHeight, 1))
  }
}
