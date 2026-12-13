import CoreImage

struct StickerBitmap {
  let window: TextWindow
  let image: CIImage

  init?(_ layer: StickerLayer, outputHeight: CGFloat) {
    let text = TextLayer(
      text: layer.emoji, window: layer.window, x: layer.x, y: layer.y, rotation: layer.rotation,
      fontSize: layer.size, family: nil, bold: false, italic: false, align: "left",
      letterSpacing: 0, lineHeight: 1, color: RGBA(red: 0, green: 0, blue: 0, alpha: 1),
      outline: nil, shadow: nil, background: nil
    )
    guard let bitmap = TextBitmap(text, outputHeight: outputHeight, stickerScale: layer.scale) else { return nil }
    window = bitmap.window
    image = bitmap.image
  }
}
