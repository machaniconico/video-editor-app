package expo.modules.nativeexport

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Layout
import android.text.StaticLayout
import android.text.TextPaint
import android.util.Pair
import androidx.media3.common.OverlaySettings
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BitmapOverlay
import kotlin.math.abs
import kotlin.math.ceil

@UnstableApi
internal class TextBitmapOverlay(
  private val layer: TextLayer, output: Output, private val openingFrameTime: OpeningFrameTime
) : BitmapOverlay() {
  private val transparent = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
  private val bitmap: Bitmap
  private val settings: OverlaySettings

  init {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      textSize = layer.fontSize
      letterSpacing = layer.letterSpacing / layer.fontSize
      typeface = Typeface.create(layer.family,
        (if (layer.bold) Typeface.BOLD else Typeface.NORMAL) or
          (if (layer.italic) Typeface.ITALIC else Typeface.NORMAL))
      color = layer.color
    }
    val lines = TextBox.lines(layer.text)
    val text = lines.joinToString("\n")
    val width = ceil(lines.maxOf { Layout.getDesiredWidth(it, paint) }).toInt().coerceAtLeast(1)
    val alignment = when (layer.align) {
      "center" -> Layout.Alignment.ALIGN_CENTER
      "right" -> Layout.Alignment.ALIGN_OPPOSITE
      else -> Layout.Alignment.ALIGN_NORMAL
    }
    val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, width)
      .setAlignment(alignment)
      .setTextDirection(android.text.TextDirectionHeuristics.LTR)
      .setLineSpacing(0f, layer.lineHeight)
      .build()
    val background = layer.background
    val padH = background?.padH ?: 0f
    val padV = background?.padV ?: 0f
    val box = TextBox.padded(width.toFloat(), layout.height.toFloat(), padH, padV)
    val shadow = layer.shadow
    val outline = layer.outline
    val gutter = ceil(maxOf(
      1f,
      outline?.width ?: 0f,
      shadow?.let { maxOf(abs(it.dx), abs(it.dy)) + it.blur * 2 } ?: 0f
    ))
    val bounds = TextBox.padded(box.width, box.height, gutter, gutter)
    val scale = bounds.bitmapScale
    val bitmapWidth = ceil(bounds.width * scale).toInt().coerceIn(1, 4096)
    val bitmapHeight = ceil(bounds.height * scale).toInt().coerceIn(1, 4096)
    val raster = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(raster)
    canvas.translate(bitmapWidth / 2f, bitmapHeight / 2f)
    canvas.scale(scale, scale)
    canvas.translate(-box.centerX, -box.centerY)
    if (background != null) {
      val backgroundPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = background.color }
      canvas.drawRoundRect(0f, 0f, box.width, box.height, background.radius, background.radius, backgroundPaint)
    }
    canvas.translate(padH, padV)
    if (shadow != null) {
      paint.color = shadow.color
      canvas.save()
      // Draw only the blurred shadow here. The glyph itself is drawn in subsequent passes.
      val offset = box.width + gutter
      canvas.translate(-offset, 0f)
      paint.setShadowLayer(shadow.blur.coerceAtLeast(0.01f), shadow.dx + offset, shadow.dy, shadow.color)
      layout.draw(canvas)
      canvas.restore()
      paint.clearShadowLayer()
    }
    if (outline != null && outline.width > 0f) {
      paint.color = outline.color
      paint.style = Paint.Style.STROKE
      paint.strokeWidth = 2 * outline.width
      paint.strokeJoin = Paint.Join.ROUND
      layout.draw(canvas)
      paint.style = Paint.Style.FILL
    }
    paint.color = layer.color
    layout.draw(canvas)

    // Canvas draws premultiplied pixels. Media3's getMixColor multiplies RGB by
    // alpha in the shader, so upload the straight ARGB returned by getPixels.
    val pixels = IntArray(bitmapWidth * bitmapHeight)
    raster.getPixels(pixels, 0, bitmapWidth, 0, 0, bitmapWidth, bitmapHeight)
    raster.recycle()
    bitmap = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
    bitmap.setPremultiplied(false)
    bitmap.setPixels(pixels, 0, bitmapWidth, 0, 0, bitmapWidth, bitmapHeight)

    settings = object : OverlaySettings {
      override fun getBackgroundFrameAnchor() = Pair(
        2 * (layer.x + box.centerX) / output.width - 1,
        1 - 2 * (layer.y + box.centerY) / output.height
      )
      override fun getRotationDegrees() = -layer.rotation
      override fun getScale() = Pair(1f / scale, 1f / scale)
    }
  }

  override fun getBitmap(presentationTimeUs: Long): Bitmap =
    if (layer.window.contains(openingFrameTime.originalUs(presentationTimeUs))) bitmap else transparent

  override fun getOverlaySettings(presentationTimeUs: Long): OverlaySettings = settings
}
