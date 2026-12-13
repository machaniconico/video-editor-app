import Foundation

struct TextBox: Equatable {
  let width: CGFloat
  let height: CGFloat

  var centerX: CGFloat { width / 2 }
  var centerY: CGFloat { height / 2 }
  var bitmapScale: CGFloat { min(1, 4096 / max(width, height, 1)) }

  func rotate(x: CGFloat, y: CGFloat, degrees: CGFloat) -> CGPoint {
    let angle = degrees * .pi / 180
    let dx = x - centerX
    let dy = y - centerY
    return CGPoint(x: centerX + dx * cos(angle) - dy * sin(angle),
                   y: centerY + dx * sin(angle) + dy * cos(angle))
  }

  static func padded(width: CGFloat, height: CGFloat, padH: CGFloat, padV: CGFloat) -> TextBox {
    TextBox(width: width + 2 * padH, height: height + 2 * padV)
  }

  static func lines(_ text: String) -> [Substring] {
    text.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r" || $0 == "\r\n" }
  }

  static func hasText(_ text: String) -> Bool {
    !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
}
