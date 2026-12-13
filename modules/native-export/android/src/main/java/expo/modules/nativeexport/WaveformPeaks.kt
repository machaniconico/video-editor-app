package expo.modules.nativeexport

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max

internal class Waveform(val duration: Double, val peaks: List<Double>)

// Pure accumulator, independent of Android, so a silent-then-sine signal can drive it directly.
// Bucket i covers [i, i + 1) * durationUs / count microseconds of source presentation time.
internal class PeakBuckets(val durationUs: Long) {
  val peaks = FloatArray(countFor(durationUs))
  private val bucketsPerUs: Double

  init {
    require(durationUs > 0) { "duration must be positive" }
    bucketsPerUs = peaks.size.toDouble() / durationUs
  }

  // Samples outside [0, duration) fold into the first or last bucket.
  fun add(amplitude: Float, timeUs: Double) {
    // Rejects silence and NaN. Infinity is clamped below.
    if (!(amplitude > 0f) || !timeUs.isFinite()) return
    val index = (timeUs * bucketsPerUs).coerceIn(0.0, (peaks.size - 1).toDouble()).toInt()
    if (amplitude > peaks[index]) peaks[index] = minOf(amplitude, 1f)
  }

  companion object {
    const val PEAKS_PER_SECOND = 20.0
    const val MAX_PEAKS = 8192

    fun countFor(durationUs: Long): Int =
      ceil(durationUs / 1_000_000.0 * PEAKS_PER_SECOND).coerceIn(1.0, MAX_PEAKS.toDouble()).toInt()
  }
}

// Streams the first decodable audio track through MediaExtractor + MediaCodec and reduces the PCM
// to normalized absolute peaks. Output buffers are read in place, so no PCM is ever copied or kept.
//
// Peaks are keyed by the source presentation time a player would report. `duration` is the longest
// of the container, every track and the video's edited end, which keeps peaks aligned with trim
// indices when the video outlasts the audio. Buckets with no samples stay 0.
@UnstableApi
internal object WaveformPeaks {
  private const val POLL_US = 10_000L
  // About ten seconds without any codec progress counts as a stalled decoder.
  private const val MAX_IDLE_POLLS = 1_000

  private class Pcm(val channels: Int, val sampleRate: Int, val encoding: Int) {
    val bytesPerSample = when (encoding) {
      AudioFormat.ENCODING_PCM_8BIT -> 1
      AudioFormat.ENCODING_PCM_16BIT -> 2
      AudioFormat.ENCODING_PCM_FLOAT -> 4
      else -> throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported PCM encoding $encoding")
    }
  }

  // One daemon worker keeps blocking decode off Expo's pool and off the export worker.
  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "NativeExportWaveform").apply { isDaemon = true }
  }

  fun readAsync(context: Context, uri: String, checkCancelled: () -> Unit,
                onResult: (Result<Waveform>) -> Unit) {
    executor.execute {
      onResult(runCatching { read(context, uri, checkCancelled) })
    }
  }

  fun read(context: Context, uri: String, checkCancelled: () -> Unit): Waveform {
    val extractor = MediaExtractor()
    var codec: MediaCodec? = null
    try {
      setSource(context, extractor, uri)
      val formats = (0 until extractor.trackCount).map(extractor::getTrackFormat)
      val audioTracks = formats.indices.filter { mime(formats[it]).startsWith("audio/") }
      if (audioTracks.isEmpty()) throw ExportFailure("E_NO_AUDIO", "Input has no audio track")

      val durationUs = measureDurationUs(context, uri, extractor, formats, checkCancelled)
      if (durationUs <= 0) throw ExportFailure("E_INPUT_UNREADABLE", "Input has no measurable duration")
      val buckets = PeakBuckets(durationUs)

      var selected = -1
      var lastFailure: Exception? = null
      for (index in audioTracks) {
        try {
          codec = startDecoder(formats[index])
          selected = index
          break
        } catch (failure: Exception) {
          lastFailure = failure
        }
      }
      val decoder = codec ?: throw ExportFailure("E_CODEC_UNSUPPORTED", "No decodable audio track", lastFailure)
      extractor.selectTrack(selected)
      decode(extractor, decoder, buckets, checkCancelled)
      return Waveform(durationUs / 1_000_000.0, buckets.peaks.map { it.toDouble() })
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: Exception) {
      checkCancelled()
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read audio from $uri", failure)
    } finally {
      codec?.let {
        runCatching { it.stop() }
        runCatching { it.release() }
      }
      extractor.release()
    }
  }

  private fun setSource(context: Context, extractor: MediaExtractor, uri: String) {
    val input = Uri.parse(uri)
    when (input.scheme) {
      "file", "content" -> extractor.setDataSource(context, input, null)
      null -> extractor.setDataSource(uri)
      else -> throw ExportFailure("E_INPUT_UNREADABLE", "Unsupported input scheme")
    }
  }

  private fun mime(format: MediaFormat) = format.getString(MediaFormat.KEY_MIME) ?: ""

  private fun startDecoder(format: MediaFormat): MediaCodec {
    val codec = MediaCodec.createDecoderByType(mime(format))
    try {
      codec.configure(format, null, null, 0)
      codec.start()
      return codec
    } catch (failure: Exception) {
      codec.release()
      throw failure
    }
  }

  // Longest extent any player could show: container, each track, and the video's edited end.
  private fun measureDurationUs(context: Context, uri: String, extractor: MediaExtractor,
                                formats: List<MediaFormat>, checkCancelled: () -> Unit): Long {
    var best = formats.maxOfOrNull { format ->
      if (format.containsKey(MediaFormat.KEY_DURATION)) format.getLong(MediaFormat.KEY_DURATION) else 0L
    } ?: 0L
    best = max(best, containerDurationUs(context, uri))

    val videoIndex = formats.indexOfFirst { mime(it).startsWith("video/") }
    if (videoIndex >= 0) {
      // Same rule as MediaComposition: only a late-starting video needs Media3's edited timeline.
      extractor.selectTrack(videoIndex)
      val videoStartUs = extractor.sampleTime.coerceAtLeast(0)
      extractor.unselectTrack(videoIndex)
      if (videoStartUs > 0) {
        val end = runCatching { readMp4VideoEndUs(context, Uri.parse(uri), checkCancelled) }.getOrNull()
        if (end != null) best = max(best, end)
      }
    }
    return best
  }

  private fun containerDurationUs(context: Context, uri: String): Long {
    val retriever = MediaMetadataRetriever()
    return try {
      val input = Uri.parse(uri)
      if (input.scheme == null) retriever.setDataSource(uri) else retriever.setDataSource(context, input)
      (retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L) * 1_000L
    } catch (failure: Exception) {
      0L
    } finally {
      runCatching { retriever.release() }
    }
  }

  private fun decode(extractor: MediaExtractor, codec: MediaCodec, buckets: PeakBuckets,
                     checkCancelled: () -> Unit) {
    val info = MediaCodec.BufferInfo()
    var pcm: Pcm? = null
    var inputDone = false
    var idlePolls = 0
    while (true) {
      checkCancelled()
      var progressed = false

      if (!inputDone) {
        val index = codec.dequeueInputBuffer(0)
        if (index >= 0) {
          val input = codec.getInputBuffer(index) ?: throw ExportFailure("E_INPUT_UNREADABLE", "No codec input buffer")
          val size = extractor.readSampleData(input, 0)
          if (size < 0) {
            codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            inputDone = true
          } else {
            codec.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
            extractor.advance()
          }
          progressed = true
        }
      }

      val output = codec.dequeueOutputBuffer(info, POLL_US)
      when {
        output >= 0 -> {
          progressed = true
          try {
            if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
              val format = pcm ?: pcmFormat(codec.getOutputFormat(output)).also { pcm = it }
              val buffer = codec.getOutputBuffer(output)
              if (buffer != null) accumulate(buffer, info, format, buckets)
            }
          } finally {
            codec.releaseOutputBuffer(output, false)
          }
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
        }
        output == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
          progressed = true
          pcm = pcmFormat(codec.outputFormat)
        }
        output == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED -> progressed = true
      }

      idlePolls = if (progressed) 0 else idlePolls + 1
      if (idlePolls >= MAX_IDLE_POLLS) throw ExportFailure("E_INPUT_UNREADABLE", "Audio decoder stalled")
    }
  }

  private fun pcmFormat(format: MediaFormat): Pcm {
    if (!format.containsKey(MediaFormat.KEY_CHANNEL_COUNT) || !format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Decoder reported no PCM layout")
    }
    val channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
    val rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
    if (channels <= 0 || rate <= 0) throw ExportFailure("E_CODEC_UNSUPPORTED", "Decoder reported an invalid PCM layout")
    // KEY_PCM_ENCODING is API 24; decoders default to 16-bit when it is absent.
    val encoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
      format.getInteger(MediaFormat.KEY_PCM_ENCODING)
    } else AudioFormat.ENCODING_PCM_16BIT
    return Pcm(channels, rate, encoding)
  }

  // Reads the decoder's buffer in place; each frame contributes its loudest channel.
  private fun accumulate(buffer: ByteBuffer, info: MediaCodec.BufferInfo, pcm: Pcm, buckets: PeakBuckets) {
    buffer.position(info.offset)
    buffer.limit(info.offset + info.size)
    buffer.order(ByteOrder.nativeOrder())
    val frameBytes = pcm.channels * pcm.bytesPerSample
    val usPerFrame = 1_000_000.0 / pcm.sampleRate
    for (frame in 0 until info.size / frameBytes) {
      val base = info.offset + frame * frameBytes
      var loudest = 0f
      for (channel in 0 until pcm.channels) {
        val value = abs(sample(buffer, base + channel * pcm.bytesPerSample, pcm.encoding))
        if (value > loudest) loudest = value
      }
      buckets.add(loudest, info.presentationTimeUs + frame * usPerFrame)
    }
  }

  private fun sample(buffer: ByteBuffer, at: Int, encoding: Int): Float = when (encoding) {
    AudioFormat.ENCODING_PCM_16BIT -> buffer.getShort(at) / 32768f
    AudioFormat.ENCODING_PCM_FLOAT -> buffer.getFloat(at)
    // 8-bit PCM is unsigned, centred on 128.
    else -> ((buffer.get(at).toInt() and 0xFF) - 128) / 128f
  }
}
