package expo.modules.nativeexport

import kotlin.math.cos
import kotlin.math.roundToLong
import kotlin.math.sin

internal object TimeMap {
  fun sourceTime(segments: List<Segment>, time: Double): Double? =
    segments.firstOrNull { time >= it.start && time < it.end }?.let {
      it.sourceIn + (time - it.start) * it.speed
    }

  fun frameCount(duration: Double, fps: Int): Long = (duration * fps).roundToLong()
  fun us(seconds: Double): Long = (seconds * 1_000_000).roundToLong()

  fun clipAudio(segment: Segment, duration: Double): Segment? {
    val end = minOf(segment.end, duration)
    if (end <= segment.start) return null
    val sourceOut = minOf(segment.sourceOut, segment.sourceIn + (end - segment.start) * segment.speed)
    return segment.copy(end = end, sourceOut = sourceOut)
  }

  // Compare in the same rounded microseconds that the clipping configuration uses.
  // Null means the range starts at or past EOF. A clipped result can have an empty span.
  fun limitToSource(segment: Segment, sourceDuration: Double): Segment? {
    val durationUs = us(sourceDuration)
    if (us(segment.sourceIn) >= durationUs) return null
    if (us(segment.sourceOut) <= durationUs) return segment
    val end = minOf(segment.end, segment.start + (sourceDuration - segment.sourceIn) / segment.speed)
    // Recomputing through the speed can land past EOF again, so cap the source end as well.
    val sourceOut = minOf(segment.sourceIn + (end - segment.start) * segment.speed, sourceDuration)
    return segment.copy(end = end, sourceOut = sourceOut)
  }

  // Prefer the audio track's own end, using the video duration only when audio duration is unavailable.
  fun limitAudio(segment: Segment, audioDuration: Double?, videoDuration: Double?): Segment? {
    val audioEnd = audioDuration ?: videoDuration ?: return segment
    return limitToSource(segment, audioEnd)
  }

  // iOS skips a segment whose output span rounds to 0 µs.
  fun hasSpan(segment: Segment): Boolean = us(segment.end) > us(segment.start)

  // iOS fails a source range that rounds to 0 µs instead of stretching it.
  fun sourceRangeUs(segment: Segment): Pair<Long, Long> {
    val startUs = us(segment.sourceIn)
    val endUs = us(minOf(segment.sourceOut, segment.sourceIn + (segment.end - segment.start) * segment.speed))
    if (endUs <= startUs) throw ExportFailure("E_INPUT_UNREADABLE", "Empty source range in ${segment.uri}")
    return startUs to endUs
  }

  data class VideoRange(val sourceInUs: Long, val sourceOutUs: Long, val startUs: Long, val durationUs: Long) {
    val endUs: Long get() = startUs + durationUs
  }

  fun videoRange(segment: Segment, availableStartUs: Long, availableEndUs: Long): VideoRange? {
    val start = us(segment.start)
    val duration = us(segment.end) - start
    if (duration <= 0) return null
    val requestedIn = us(segment.sourceIn)
    val requestedOut = us(segment.sourceOut)
    if (requestedIn >= availableEndUs) {
      throw ExportFailure("E_INPUT_UNREADABLE", "Range starts at or past the end of ${segment.uri}")
    }
    if (requestedOut <= requestedIn) sourceRangeUs(segment)
    if (requestedOut <= availableStartUs) return null
    val sourceIn = maxOf(requestedIn, availableStartUs)
    val sourceOut = minOf(requestedOut, availableEndUs)
    if (sourceIn == requestedIn && sourceOut == requestedOut) {
      return VideoRange(sourceIn, sourceOut, start, duration)
    }
    val delay = ((sourceIn - requestedIn) / segment.speed).roundToLong()
    if (delay >= duration) return null
    val shortened = ((sourceOut - sourceIn) / segment.speed).roundToLong().coerceAtMost(duration - delay)
    if (shortened <= 0) return null
    return VideoRange(sourceIn, sourceOut, start + delay, shortened)
  }

  fun eofHoldRange(segment: Segment, range: VideoRange, nextStart: Double?, duration: Double): LongRange? {
    if (range.sourceOutUs >= us(segment.sourceOut)) return null
    val end = us(minOf(segment.end, nextStart ?: duration, duration))
    return (range.endUs until end).takeUnless { it.isEmpty() }
  }

  // Segments already clipped to the output. `limit` returns null for a range that starts at or past EOF.
  fun layer(segments: List<Segment>, limit: (Segment) -> Segment?): List<Segment> =
    segments.filter(::hasSpan).mapNotNull { segment ->
      val limited = limit(segment)
        ?: throw ExportFailure("E_INPUT_UNREADABLE", "Range starts at or past the end of ${segment.uri}")
      limited.takeIf(::hasSpan)?.also { sourceRangeUs(it) }
    }

  // The gap before each segment keeps it at its planned start after earlier ones are skipped or clipped.
  fun gapsUs(segments: List<Segment>): List<Long> {
    var end = 0L
    return segments.map { segment ->
      (us(segment.start) - end).coerceAtLeast(0).also { end = us(segment.end) }
    }
  }
}

internal data class AspectFit(val x: Double, val y: Double, val width: Double, val height: Double) {
  companion object {
    fun calculate(width: Int, height: Int, outWidth: Int, outHeight: Int, rotation: Int = 0): AspectFit {
      val swap = Math.floorMod(rotation, 180) == 90
      val w = if (swap) height else width
      val h = if (swap) width else height
      val scale = minOf(outWidth.toDouble() / w, outHeight.toDouble() / h)
      return AspectFit((outWidth - w * scale) / 2, (outHeight - h * scale) / 2, w * scale, h * scale)
    }
  }
}

internal data class TextWindow(val start: Double, val end: Double) {
  fun contains(timeUs: Long): Boolean {
    val seconds = timeUs / 1_000_000.0
    return seconds >= start && seconds < end
  }
}

internal data class TextBox(val width: Float, val height: Float) {
  val centerX get() = width / 2
  val centerY get() = height / 2

  fun rotate(x: Float, y: Float, degrees: Float): Pair<Float, Float> {
    val angle = Math.toRadians(degrees.toDouble())
    val dx = x - centerX
    val dy = y - centerY
    return Pair(
      (centerX + dx * cos(angle) - dy * sin(angle)).toFloat(),
      (centerY + dx * sin(angle) + dy * cos(angle)).toFloat()
    )
  }

  val bitmapScale get() = minOf(1f, 4096f / maxOf(width, height, 1f))

  companion object {
    fun padded(width: Float, height: Float, padH: Float, padV: Float) =
      TextBox(width + 2 * padH, height + 2 * padV)

    fun lines(text: String) = text.split("\r\n", "\r", "\n")

    fun hasText(text: String) = text.isNotBlank()
  }
}
