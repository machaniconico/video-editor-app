package expo.modules.nativeexport

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Layout
import android.text.StaticLayout
import android.text.TextDirectionHeuristics
import android.text.TextPaint
import android.util.Pair
import androidx.media3.common.OverlaySettings
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BitmapOverlay
import kotlin.math.ceil

@UnstableApi
internal class StickerBitmapOverlay(
  layer: StickerLayer, output: Output, private val openingFrameTime: OpeningFrameTime
) : BitmapOverlay() {
  private val window = layer.window
  private val transparent = Bitmap.createBitmap(1, 1, Bitmap.Config.ARGB_8888)
  private val bitmap: Bitmap
  private val settings: OverlaySettings

  init {
    val paint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      textSize = layer.size
      typeface = Typeface.create(null as String?, Typeface.NORMAL)
      color = Color.BLACK
    }
    val lines = TextBox.lines(layer.emoji)
    val text = lines.joinToString("\n")
    val width = ceil(lines.maxOf { Layout.getDesiredWidth(it, paint) }).toInt().coerceAtLeast(1)
    val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, width)
      .setAlignment(Layout.Alignment.ALIGN_NORMAL)
      .setTextDirection(TextDirectionHeuristics.LTR)
      .setLineSpacing(0f, 1f)
      .build()
    val box = TextBox.padded(width.toFloat(), layout.height.toFloat(), 0f, 0f)
    val bounds = TextBox.padded(box.width, box.height, 1f, 1f)
    val rasterScale = StickerMath.rasterScale(bounds.width.toDouble(), bounds.height.toDouble(), layer.scale.toDouble())
    val maxSide = StickerMath.MAX_RASTER_SIDE.toInt()
    val bitmapWidth = ceil(bounds.width * rasterScale).toInt().coerceIn(1, maxSide)
    val bitmapHeight = ceil(bounds.height * rasterScale).toInt().coerceIn(1, maxSide)
    val raster = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(raster)
    canvas.translate(bitmapWidth / 2f, bitmapHeight / 2f)
    canvas.scale(rasterScale.toFloat(), rasterScale.toFloat())
    canvas.translate(-box.centerX, -box.centerY)
    layout.draw(canvas)

    // Media3 applies the alpha multiplication when it mixes the overlay.
    val pixels = IntArray(bitmapWidth * bitmapHeight)
    raster.getPixels(pixels, 0, bitmapWidth, 0, 0, bitmapWidth, bitmapHeight)
    raster.recycle()
    bitmap = Bitmap.createBitmap(bitmapWidth, bitmapHeight, Bitmap.Config.ARGB_8888)
    bitmap.setPremultiplied(false)
    bitmap.setPixels(pixels, 0, bitmapWidth, 0, 0, bitmapWidth, bitmapHeight)

    val displayScale = (layer.scale / rasterScale).toFloat()
    settings = object : OverlaySettings {
      override fun getBackgroundFrameAnchor() = Pair(
        (2.0 * (layer.x + box.centerX) / output.width - 1).toFloat(),
        (1 - 2.0 * (layer.y + box.centerY) / output.height).toFloat()
      )
      override fun getRotationDegrees() = -layer.rotation
      override fun getScale() = Pair(displayScale, displayScale)
    }
  }

  override fun getBitmap(presentationTimeUs: Long): Bitmap =
    if (window.contains(openingFrameTime.originalUs(presentationTimeUs))) bitmap else transparent

  override fun getOverlaySettings(presentationTimeUs: Long): OverlaySettings = settings
}
