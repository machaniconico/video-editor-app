package expo.modules.nativeexport

import java.io.File
import java.net.URI
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.roundToLong

// Pure math behind extractAudioWav: request validation, the 44-byte PCM16 mono WAV header,
// downmix, a streaming linear resampler and the [startUs, endUs) frame window. No android.* here.
internal object WavEncodeMath {
  const val HEADER_BYTES = 44
  const val MIN_SAMPLE_RATE = 8_000
  const val MAX_SAMPLE_RATE = 48_000
  const val MAX_WAV_BYTES = 32L * 1024 * 1024
  const val MAX_END_US = 86_400_000_000L
  // Frame-index tolerance for window(); see the comment there.
  const val FRAME_EPSILON = 1e-5

  /** A validated request. `frames` is the output length ceil((end - start) * sampleRate). */
  data class Request(val startUs: Long, val endUs: Long, val sampleRate: Int, val frames: Long,
                     val startSec: Double, val endSec: Double) {
    val maxDataBytes: Long get() = frames * 2
  }

  fun validate(startSec: Double, endSec: Double, sampleRate: Double): Request {
    if (!(sampleRate >= MIN_SAMPLE_RATE && sampleRate <= MAX_SAMPLE_RATE && sampleRate % 1.0 == 0.0)) {
      throw ExportFailure("E_PLAN_INVALID", "sampleRate must be an integer in $MIN_SAMPLE_RATE..$MAX_SAMPLE_RATE")
    }
    if (!(startSec.isFinite() && startSec >= 0)) throw ExportFailure("E_PLAN_INVALID", "startSec must be finite and >= 0")
    if (!(endSec.isFinite() && endSec > startSec)) throw ExportFailure("E_PLAN_INVALID", "endSec must be finite and > startSec")
    // Bounds microsecond * sample-rate products in window() far below Long overflow.
    if (endSec * 1_000_000 > MAX_END_US) throw ExportFailure("E_PLAN_INVALID", "endSec exceeds 24 hours")
    val rate = sampleRate.toInt()
    // The 1e-6 frame tolerance absorbs binary rounding of (endSec - startSec) * rate at exact boundaries.
    val frames = ceil(maxOf(0.0, (endSec - startSec) * rate - 1e-6))
    if (!(HEADER_BYTES + frames * 2 <= MAX_WAV_BYTES)) {
      throw ExportFailure("E_PLAN_INVALID", "Requested audio exceeds $MAX_WAV_BYTES bytes")
    }
    val startUs = Math.round(startSec * 1_000_000)
    val endUs = Math.round(endSec * 1_000_000)
    if (endUs <= startUs) throw ExportFailure("E_PLAN_INVALID", "Requested range is shorter than 1 microsecond")
    return Request(startUs, endUs, rate, frames.toLong(), startSec, endSec)
  }

  /** Fails when a streamed WAV would grow past MAX_WAV_BYTES. */
  fun checkCap(dataBytes: Long) {
    if (HEADER_BYTES + dataBytes > MAX_WAV_BYTES) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Audio output exceeds $MAX_WAV_BYTES bytes")
    }
  }

  /** RIFF/WAVE header for 16-bit little-endian mono PCM followed by `dataBytes` of samples. */
  fun header(dataBytes: Int, sampleRate: Int): ByteArray {
    require(dataBytes >= 0 && dataBytes % 2 == 0) { "dataBytes must be a non-negative even count" }
    val out = ByteArray(HEADER_BYTES)
    fun ascii(at: Int, text: String) = text.forEachIndexed { i, c -> out[at + i] = c.code.toByte() }
    fun u32(at: Int, value: Int) { for (i in 0 until 4) out[at + i] = (value ushr (8 * i)).toByte() }
    fun u16(at: Int, value: Int) { for (i in 0 until 2) out[at + i] = (value ushr (8 * i)).toByte() }
    ascii(0, "RIFF")
    u32(4, 36 + dataBytes)
    ascii(8, "WAVE")
    ascii(12, "fmt ")
    u32(16, 16)
    u16(20, 1) // PCM
    u16(22, 1) // mono
    u32(24, sampleRate)
    u32(28, sampleRate * 2) // byteRate = rate * blockAlign
    u16(32, 2) // blockAlign
    u16(34, 16) // bits per sample
    ascii(36, "data")
    u32(40, dataBytes)
    return out
  }

  /** Clamps a float sample in [-1, 1] to Int16 (asymmetric, like the JS reader). */
  fun floatToPcm16(value: Float): Short {
    if (value.isNaN()) return 0
    val scaled = if (value < 0) value * 32768f else value * 32767f
    return scaled.roundToInt().coerceIn(-32768, 32767).toShort()
  }

  /** Averages `frames` interleaved frames of `channels` Int16 samples into mono, clamped to Int16. */
  fun downmix(interleaved: ShortArray, frames: Int, channels: Int): ShortArray {
    require(channels > 0 && frames >= 0 && frames * channels <= interleaved.size) { "Invalid PCM layout" }
    if (channels == 1) return interleaved.copyOf(frames)
    val out = ShortArray(frames)
    for (frame in 0 until frames) {
      var sum = 0L
      val base = frame * channels
      for (channel in 0 until channels) sum += interleaved[base + channel]
      out[frame] = Math.round(sum.toDouble() / channels).coerceIn(-32768L, 32767L).toShort()
    }
    return out
  }

  /**
   * Streaming linear resampler. Output frame k sits at source position k * srcRate / dstRate,
   * computed exactly in integers, so splitting the input into chunks never changes the output.
   * `flush` emits the tail frames whose position lies inside the last source frame.
   * Equal rates are a pass-through: every input frame is emitted at once and nothing is held back.
   */
  class Resampler(private val srcRate: Int, private val dstRate: Int) {
    private var nextOut = 0L // Index of the next output frame.
    private var consumed = 0L // Source frames received before the current chunk.
    private var previous: Short = 0 // Source frame consumed - 1.

    init {
      require(srcRate > 0 && dstRate > 0) { "Sample rates must be positive" }
    }

    /** Output frames that `flush` would still emit: held back until the next chunk supplies a neighbour. */
    fun pendingFrames(): Long {
      if (srcRate == dstRate || consumed == 0L) return 0
      val due = (consumed * dstRate + srcRate - 1) / srcRate // ceil(consumed * dst / src)
      return maxOf(0L, due - nextOut)
    }

    fun process(input: ShortArray, count: Int = input.size): ShortArray {
      require(count in 0..input.size) { "count out of range" }
      if (count == 0) return ShortArray(0)
      if (srcRate == dstRate) return input.copyOf(count)
      val base = consumed
      val last = base + count - 1
      val out = ArrayList<Short>()
      while (true) {
        val scaled = nextOut * srcRate
        val index = scaled / dstRate
        if (index >= last) break
        val a = sampleAt(index, base, input)
        val b = sampleAt(index + 1, base, input)
        out.add(interpolate(a, b, scaled % dstRate))
        nextOut++
      }
      previous = input[count - 1]
      consumed += count
      return out.toShortArray()
    }

    fun flush(): ShortArray {
      if (srcRate == dstRate || consumed == 0L) return ShortArray(0)
      val out = ArrayList<Short>()
      while (nextOut * srcRate / dstRate == consumed - 1) {
        out.add(previous) // Holds the final frame; there is nothing to interpolate towards.
        nextOut++
      }
      return out.toShortArray()
    }

    private fun sampleAt(index: Long, base: Long, input: ShortArray): Short =
      if (index < base) previous else input[(index - base).toInt()]

    private fun interpolate(a: Short, b: Short, remainder: Long): Short {
      if (remainder == 0L) return a
      val value = a + (b - a) * (remainder.toDouble() / dstRate)
      return Math.round(value).coerceIn(-32768L, 32767L).toShort()
    }
  }

  /**
   * Frame indices [first, end) of a decoded chunk starting at `bufferPtsUs` with `frameCount` frames
   * at `sampleRate` whose time bufferPts + i / sampleRate lies in [startSec, endSec). Indices come
   * from Double seconds (not rounded microseconds) so a one-frame window is never dropped.
   * FRAME_EPSILON absorbs float64 error in (sec - bufferStartSec) * sampleRate: near 24 h the ULP of
   * a seconds value is ~1.5e-11, so the product error reaches ~7e-7 frames at 48 kHz (~7e-9 at 1 h),
   * far above the old 1e-9. 1e-5 frames still covers that and is 100,000x smaller than one frame.
   * Empty when nothing overlaps.
   */
  fun window(bufferPtsUs: Long, frameCount: Int, sampleRate: Int, startSec: Double, endSec: Double): IntRange {
    val bufferStartSec = bufferPtsUs / 1_000_000.0
    fun index(sec: Double): Int =
      ceil((sec - bufferStartSec) * sampleRate - FRAME_EPSILON).coerceIn(0.0, frameCount.toDouble()).toInt()
    val first = index(startSec)
    val end = maxOf(first, index(endSec))
    return first until end
  }

  /**
   * Zero frames to emit before a window starting at `windowStartSec` so it lands at its own time:
   * round((windowStart - start) * rate) - emittedFrames, never negative.
   */
  fun silenceFramesBefore(windowStartSec: Double, startSec: Double, emittedFrames: Long, targetSampleRate: Int): Long {
    val expected = ((windowStartSec - startSec) * targetSampleRate).roundToLong()
    return maxOf(0L, expected - emittedFrames)
  }

  /** Gaps of at most this many output frames are timestamp rounding, not missing audio. */
  const val GAP_JITTER_FRAMES = 1L

  /**
   * Silence frames to insert for a genuine hole before a window; 0 for rounding jitter. `emittedFrames`
   * must include the resampler's pending tail (writer frames + `pendingFrames()`), otherwise contiguous
   * buffers look like they are one frame late.
   */
  fun gapFrames(windowStartSec: Double, startSec: Double, emittedFrames: Long, targetSampleRate: Int): Long {
    val silence = silenceFramesBefore(windowStartSec, startSec, emittedFrames, targetSampleRate)
    return if (silence > GAP_JITTER_FRAMES) silence else 0L
  }

  /** Detects `file:/path` and `file:///path` alike (case-insensitive scheme). */
  private val FILE_SCHEME = Regex("^file:/", RegexOption.IGNORE_CASE)
  private val FILE_SCHEME_PREFIX = Regex("^file:(//)?", RegexOption.IGNORE_CASE)

  /** Percent-decodes only well-formed %XX sequences as UTF-8; invalid `%` and other characters stay as-is. */
  private fun decodeValidPercent(raw: String): String {
    val out = java.io.ByteArrayOutputStream()
    var i = 0
    while (i < raw.length) {
      val c = raw[i]
      val hi = if (c == '%' && i + 2 < raw.length) Character.digit(raw[i + 1], 16) else -1
      val lo = if (hi >= 0) Character.digit(raw[i + 2], 16) else -1
      if (hi >= 0 && lo >= 0) {
        out.write(hi * 16 + lo)
        i += 3
      } else {
        // Copy a whole code point so surrogate pairs (emoji) are encoded as one UTF-8 sequence, not two '?'.
        val cp = raw.codePointAt(i)
        out.write(String(Character.toChars(cp)).toByteArray(Charsets.UTF_8))
        i += Character.charCount(cp)
      }
    }
    return String(out.toByteArray(), Charsets.UTF_8)
  }

  /** Absolute path of a lenient `file://` string (unencoded spaces etc.), or null when it names no local file. */
  private fun lenientFilePath(uri: String): String? {
    var rest = uri.replace(FILE_SCHEME_PREFIX, "")
    rest = rest.substringBefore('#').substringBefore('?')
    if (rest.startsWith("localhost", ignoreCase = true) && rest.length > 9 && rest[9] == '/') rest = rest.substring(9)
    if (!rest.startsWith("/")) return null
    val path = decodeValidPercent(rest)
    return runCatching { File(path).canonicalPath }.getOrDefault(path)
  }

  /** `file://` authority that names this device: empty or exactly `localhost` (no userinfo/port). */
  private fun isLocalAuthority(authority: String?): Boolean =
    authority.isNullOrEmpty() || authority.equals("localhost", ignoreCase = true)

  /** Path of a `file://` URI or plain path input; null for non-file inputs such as content://. */
  fun inputFilePath(uri: String): String? {
    if (uri.startsWith("/")) return uri
    if (FILE_SCHEME.containsMatchIn(uri)) {
      val parsed = runCatching { URI(uri) }.getOrNull()
      if (parsed != null) {
        if (!isLocalAuthority(parsed.rawAuthority)) return null
        return parsed.path?.takeIf { it.isNotEmpty() }
      }
      return lenientFilePath(uri)
    }
    val parsed = runCatching { URI(uri) }.getOrNull() ?: return null
    if (parsed.scheme == null) return uri.takeIf { it.isNotEmpty() }
    return null
  }

  /** True when the input is a local file that canonicalizes to the same file as `outputPath`. */
  fun isSameFile(inputUri: String, outputPath: String): Boolean {
    val inputPath = inputFilePath(inputUri) ?: return false
    return runCatching { File(inputPath).canonicalFile == File(outputPath).canonicalFile }.getOrDefault(false)
  }

  /** True when two fstat results name the same file: equal device and a non-zero, equal inode. */
  fun sameInode(devA: Long, inoA: Long, devB: Long, inoB: Long): Boolean =
    inoA != 0L && inoB != 0L && inoA == inoB && devA == devB

  /** Absolute file path for a `file://` URI or an absolute path; anything else is rejected. */
  fun resolveOutputPath(outputUri: String): String {
    val path = if (outputUri.startsWith("/")) {
      outputUri
    } else {
      val uri = runCatching { URI(outputUri) }.getOrNull()
      val lenient = if (uri == null && FILE_SCHEME.containsMatchIn(outputUri)) lenientFilePath(outputUri) else null
      if (lenient != null) {
        lenient
      } else if (uri == null || !uri.scheme.equals("file", ignoreCase = true) || !isLocalAuthority(uri.rawAuthority)) {
        throw ExportFailure("E_PLAN_INVALID", "outputUri must be a file:// URI or an absolute path")
      } else {
        uri.path
      }
    }
    if (path.isNullOrEmpty() || !path.startsWith("/") || path.endsWith("/")) {
      throw ExportFailure("E_PLAN_INVALID", "outputUri must name a file")
    }
    return path
  }

  /**
   * Starts the first candidate audio track (in order) whose `start` succeeds, matching iOS's
   * first-usable-track selection. No candidates -> E_NO_AUDIO; every start failing -> E_INPUT_UNREADABLE
   * carrying the last error.
   */
  fun <T> startFirstUsableTrack(tracks: List<Int>, start: (Int) -> T): Pair<Int, T> {
    if (tracks.isEmpty()) throw ExportFailure("E_NO_AUDIO", "No audio track found")
    var lastError: Throwable? = null
    for (track in tracks) {
      try {
        return track to start(track)
      } catch (error: Exception) {
        lastError = (error as? ExportFailure)?.cause ?: error
      }
    }
    throw ExportFailure("E_INPUT_UNREADABLE", "Cannot decode audio track", lastError)
  }
}
