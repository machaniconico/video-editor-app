package expo.modules.nativeexport

internal object ReverseMath {
  const val VERSION = 1
  const val MAX_WINDOW_US = 60_000_000L
  const val MAX_SOURCE_US = 86_400_000_000L
  const val MAX_LONG_EDGE = 1920
  const val MAX_SHORT_EDGE = 1080
  const val PTS_TOLERANCE_US = 1_000L

  data class Window(val inUs: Long, val outUs: Long) {
    val length: Long get() = outUs - inUs
  }

  data class Frame(val sourcePtsUs: Long, val ptsUs: Long, val durationUs: Long)
  data class AudioRange(val first: Long, val count: Long)

  fun window(inUs: Double, outUs: Double): Window {
    if (!(inUs >= 0 && outUs > inUs && outUs <= MAX_SOURCE_US &&
        outUs - inUs <= MAX_WINDOW_US && inUs % 1 == 0.0 && outUs % 1 == 0.0)) {
      throw ExportFailure("E_PLAN_INVALID", "Invalid reverse window")
    }
    return Window(inUs.toLong(), outUs.toLong())
  }

  fun frameMap(ptsUs: LongArray, window: Window): List<Frame> {
    val sorted = ptsUs.sortedArray()
    val last = sorted.indexOfLast { it < window.outUs }
    if (last < 0 || (1 until sorted.size).any { sorted[it - 1] == sorted[it] }) {
      throw ExportFailure("E_INPUT_UNREADABLE", "Missing or duplicate decoded frame timestamps")
    }
    val first = sorted.indexOfLast { it <= window.inUs }.coerceAtLeast(0)
    return (last downTo first).map { index ->
      val end = if (index == last) window.outUs else sorted[index + 1]
      val start = if (index == first) window.inUs else sorted[index]
      Frame(sorted[index], window.outUs - end, end - start)
    }
  }

  fun audioFrames(window: Window, sampleRate: Int): AudioRange {
    fun nearestFrame(us: Long) = (us * sampleRate + 500_000) / 1_000_000
    val first = nearestFrame(window.inUs)
    return AudioRange(first, nearestFrame(window.outUs) - first)
  }

  fun sourceAllowed(width: Int, height: Int): Boolean =
    minOf(width, height) > 0 && maxOf(width, height) <= MAX_LONG_EDGE && minOf(width, height) <= MAX_SHORT_EDGE

  fun videoBitrate(width: Int, height: Int): Int =
    (width.toLong() * height * 20).coerceIn(4_000_000, 48_000_000).toInt()

  fun requiredBytes(window: Window, width: Int, height: Int): Long =
    33_554_432 + (window.length * videoBitrate(width, height) + 3_999_999) / 4_000_000

  fun outputMatches(frames: List<Frame>, writtenPtsUs: LongArray): Boolean =
    frames.size == writtenPtsUs.size && writtenPtsUs.indices.all { i ->
      val expected = frames[i].ptsUs
      writtenPtsUs[i] in expected - PTS_TOLERANCE_US..expected + PTS_TOLERANCE_US &&
        (i == 0 || writtenPtsUs[i] > writtenPtsUs[i - 1])
    }
}
