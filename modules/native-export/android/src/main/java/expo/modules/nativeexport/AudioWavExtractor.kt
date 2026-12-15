package expo.modules.nativeexport

import android.content.Context
import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.system.ErrnoException
import android.system.Os
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors

internal class ExtractedWav(val sampleRate: Int, val durationSec: Double, val bytes: Long)

// Decodes [startSec, endSec) of the first audio track to a 16-bit little-endian mono WAV at the
// requested rate. PCM is streamed through the downmix and resampler, so memory stays per-buffer.
// The 44-byte header is a placeholder until the data length is known. Output goes to a sibling temp
// file that atomically replaces the destination on success; a failure deletes only the temp file.
internal object AudioWavExtractor {
  private const val POLL_US = 10_000L
  // About ten seconds without any codec progress counts as a stalled decoder.
  private const val MAX_IDLE_POLLS = 1_000

  private class Pcm(val channels: Int, val sampleRate: Int, val encoding: Int) {
    val bytesPerSample = when (encoding) {
      AudioFormat.ENCODING_PCM_8BIT -> 1
      AudioFormat.ENCODING_PCM_16BIT -> 2
      AudioFormat.ENCODING_PCM_FLOAT -> 4
      else -> throw ExportFailure("E_INPUT_UNREADABLE", "Unsupported PCM encoding $encoding")
    }
  }

  private class WavWriter(path: String, private val sampleRate: Int, private val maxFrames: Long) {
    private val file = RandomAccessFile(path, "rw")
    var frames = 0L
      private set
    val full get() = frames >= maxFrames

    init {
      try {
        file.setLength(0)
        file.write(ByteArray(WavEncodeMath.HEADER_BYTES))
      } catch (error: Throwable) {
        runCatching { file.close() }
        throw error
      }
    }

    fun write(samples: ShortArray) {
      val count = minOf(samples.size.toLong(), maxFrames - frames).toInt()
      if (count <= 0) return
      WavEncodeMath.checkCap((frames + count) * 2)
      val bytes = ByteArray(count * 2)
      for (i in 0 until count) {
        val value = samples[i].toInt()
        bytes[i * 2] = value.toByte()
        bytes[i * 2 + 1] = (value shr 8).toByte()
      }
      file.write(bytes)
      frames += count
    }

    // Zero PCM16 frames for a silence gap, clamped to the frame budget and the byte cap like write().
    fun writeSilence(requested: Long) {
      var remaining = minOf(requested, maxFrames - frames)
      while (remaining > 0) {
        val count = minOf(remaining, 65_536L).toInt()
        WavEncodeMath.checkCap((frames + count) * 2)
        file.write(ByteArray(count * 2))
        frames += count
        remaining -= count
      }
    }

    fun finish() {
      file.seek(0)
      file.write(WavEncodeMath.header((frames * 2).toInt(), sampleRate))
    }

    fun close() = file.close()
  }

  private val executor = Executors.newSingleThreadExecutor { task ->
    Thread({
      android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND)
      task.run()
    }, "NativeExportAudioWav").apply { isDaemon = true }
  }

  fun extractAsync(context: Context, uri: String, startSec: Double, endSec: Double, sampleRate: Double,
                   outputUri: String, onResult: (Result<ExtractedWav>) -> Unit) {
    executor.execute {
      onResult(runCatching { extract(context, uri, startSec, endSec, sampleRate, outputUri) })
    }
  }

  fun extract(context: Context, uri: String, startSec: Double, endSec: Double, sampleRate: Double,
              outputUri: String): ExtractedWav {
    val request = WavEncodeMath.validate(startSec, endSec, sampleRate)
    val output = File(WavEncodeMath.resolveOutputPath(outputUri))
    val parent = output.parentFile
    if (output.isDirectory) throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output path is a directory")
    if (parent == null || !parent.isDirectory || !parent.canWrite()) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output directory is not writable")
    }
    if (WavEncodeMath.isSameFile(uri, output.path)) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output path cannot match input")
    }
    if (contentAliasesOutput(context, uri, output)) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output path cannot match input")
    }

    val extractor = MediaExtractor()
    var codec: MediaCodec? = null
    var writer: WavWriter? = null
    // Decoding streams into a sibling temp file; `output` is only replaced once every handle is closed.
    // So a content:// input aliasing `output` is never truncated mid-read, and a failed run leaves nothing.
    var tempFile: File? = null
    try {
      try {
        setSource(context, extractor, uri)
      } catch (failure: ExportFailure) {
        throw failure
      } catch (failure: Exception) {
        throw ExportFailure("E_INPUT_UNREADABLE", "Cannot open input", failure)
      }
      val audioTracks = (0 until extractor.trackCount).filter {
        extractor.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true
      }
      // Like iOS, skip audio tracks whose decoder cannot start and use the first one that does.
      val (track, startedCodec) = WavEncodeMath.startFirstUsableTrack(audioTracks) {
        startDecoder(extractor.getTrackFormat(it))
      }
      codec = startedCodec
      extractor.selectTrack(track)
      extractor.seekTo(request.startUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)

      val temp = try {
        File.createTempFile(".wav-extract-", ".tmp", parent)
      } catch (failure: IOException) {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot create audio output", failure)
      }
      tempFile = temp
      writer = try {
        WavWriter(temp.path, request.sampleRate, request.frames)
      } catch (failure: IOException) {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot create audio output", failure)
      }
      decode(extractor, codec, request, writer)
      if (writer.frames == 0L) throw ExportFailure("E_NO_AUDIO", "No audio samples in requested range")
      try {
        writer.finish()
      } catch (failure: IOException) {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot finish audio output", failure)
      }
      val dataBytes = writer.frames * 2

      // Release every handle first; only then does the temp file replace the requested output.
      closeAll(codec, extractor, writer)
      codec = null
      writer = null
      replaceOutput(temp, output)
      tempFile = null
      return ExtractedWav(request.sampleRate, dataBytes / 2.0 / request.sampleRate,
        WavEncodeMath.HEADER_BYTES + dataBytes)
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: IOException) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write audio output", failure)
    } catch (failure: Exception) {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read audio from $uri", failure)
    } finally {
      closeAll(codec, extractor, writer)
      tempFile?.let { runCatching { it.delete() } }
    }
  }

  // A content:// input may be backed by the very file `output` names. Compares (st_dev, st_ino) of
  // read-only descriptors; inputs without an inode (pipes, providers) or any lookup failure proceed.
  private fun contentAliasesOutput(context: Context, uri: String, output: File): Boolean {
    if (!uri.startsWith("content://", ignoreCase = true) || !output.exists()) return false
    return try {
      val input = context.contentResolver.openFileDescriptor(Uri.parse(uri), "r") ?: return false
      input.use { inputFd ->
        ParcelFileDescriptor.open(output, ParcelFileDescriptor.MODE_READ_ONLY).use { outputFd ->
          val a = Os.fstat(inputFd.fileDescriptor)
          val b = Os.fstat(outputFd.fileDescriptor)
          WavEncodeMath.sameInode(a.st_dev, a.st_ino, b.st_dev, b.st_ino)
        }
      }
    } catch (ignored: ErrnoException) {
      false
    } catch (ignored: SecurityException) {
      false
    } catch (ignored: FileNotFoundException) {
      false
    }
  }

  private fun closeAll(codec: MediaCodec?, extractor: MediaExtractor, writer: WavWriter?) {
    codec?.let {
      runCatching { it.stop() }
      runCatching { it.release() }
    }
    runCatching { extractor.release() }
    writer?.let { runCatching { it.close() } }
  }

  // The temp file is a sibling of `output`, so rename(2) atomically replaces any existing file. A failed
  // rename must never delete a pre-existing `output`: it is reported and the old file stays intact.
  private fun replaceOutput(temp: File, output: File) {
    if (!temp.renameTo(output)) throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot move audio output into place")
  }

  private fun setSource(context: Context, extractor: MediaExtractor, uri: String) {
    val input = Uri.parse(uri)
    val scheme = input.scheme
    when {
      // Non-local authorities (file://evil/...) must never reach MediaExtractor, nor bypass isSameFile.
      scheme.equals("file", ignoreCase = true) -> {
        val local = WavEncodeMath.inputFilePath(uri)
          ?: throw ExportFailure("E_INPUT_UNREADABLE", "Unsupported file URI authority")
        extractor.setDataSource(local)
      }
      scheme == "content" -> extractor.setDataSource(context, input, null)
      scheme == null -> extractor.setDataSource(uri)
      else -> throw ExportFailure("E_INPUT_UNREADABLE", "Unsupported input scheme")
    }
  }

  // Any create / configure / start failure (IOException included) is an input problem, never an
  // output one, so it must not reach the IOException -> E_OUTPUT_UNWRITABLE mapping in `extract`.
  private fun startDecoder(format: MediaFormat): MediaCodec {
    var codec: MediaCodec? = null
    try {
      codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME) ?: "")
      codec.configure(format, null, null, 0)
      codec.start()
      return codec
    } catch (error: Exception) {
      codec?.let { runCatching { it.release() } }
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot decode audio track", error)
    }
  }

  private fun decode(extractor: MediaExtractor, codec: MediaCodec, request: WavEncodeMath.Request, writer: WavWriter) {
    val info = MediaCodec.BufferInfo()
    var pcm: Pcm? = null
    var resampler: WavEncodeMath.Resampler? = null
    var resamplerRate = 0
    var inputDone = false
    var feedDone = false
    var idlePolls = 0
    while (!writer.full) {
      var progressed = false

      if (!inputDone) {
        val index = codec.dequeueInputBuffer(0)
        if (index >= 0) {
          val input = codec.getInputBuffer(index) ?: throw ExportFailure("E_INPUT_UNREADABLE", "No codec input buffer")
          val time = extractor.sampleTime
          val size = if (feedDone || time < 0) -1 else extractor.readSampleData(input, 0)
          if (size < 0) {
            codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            inputDone = true
          } else {
            codec.queueInputBuffer(index, 0, size, time, 0)
            // The packet at or after the window end is the last one the decoder needs.
            feedDone = time >= request.endUs || !extractor.advance()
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
              val layout = pcm ?: pcmFormat(codec.getOutputFormat(output)).also { pcm = it }
              val buffer = codec.getOutputBuffer(output)
              if (buffer != null) {
                val window = readWindow(buffer, info, layout, request)
                val mono = window.mono
                if (mono.isNotEmpty()) {
                  if (resampler == null) {
                    resampler = WavEncodeMath.Resampler(layout.sampleRate, request.sampleRate)
                    resamplerRate = layout.sampleRate
                  } else if (resamplerRate != layout.sampleRate) {
                    throw ExportFailure("E_INPUT_UNREADABLE", "Audio sample rate changed mid-stream")
                  }
                  // Leading / internal gaps in the track become silence so later audio keeps its time.
                  // The resampler's held tail counts as emitted, so contiguous buffers never gain a false frame.
                  val gap = WavEncodeMath.gapFrames(window.startSec, request.startSec,
                    writer.frames + resampler.pendingFrames(), request.sampleRate)
                  if (gap > 0) {
                    // A real hole: release the held tail before the silence and restart the resampler phase after it.
                    writer.write(resampler.flush())
                    writer.writeSilence(gap)
                    resampler = WavEncodeMath.Resampler(layout.sampleRate, request.sampleRate)
                  }
                  writer.write(resampler.process(mono))
                }
              }
            }
          } finally {
            codec.releaseOutputBuffer(output, false)
          }
          if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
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
    resampler?.let { writer.write(it.flush()) }
  }

  private fun pcmFormat(format: MediaFormat): Pcm {
    if (!format.containsKey(MediaFormat.KEY_CHANNEL_COUNT) || !format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
      throw ExportFailure("E_INPUT_UNREADABLE", "Decoder reported no PCM layout")
    }
    val channels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
    val rate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
    if (channels <= 0 || rate <= 0) throw ExportFailure("E_INPUT_UNREADABLE", "Decoder reported an invalid PCM layout")
    // KEY_PCM_ENCODING is API 24; decoders default to 16-bit when it is absent.
    val encoding = if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
      format.getInteger(MediaFormat.KEY_PCM_ENCODING)
    } else AudioFormat.ENCODING_PCM_16BIT
    return Pcm(channels, rate, encoding)
  }

  private class Window(val mono: ShortArray, val startSec: Double)

  // Reads the frames of one decoder buffer inside [startUs, endUs) and downmixes them to mono Int16.
  // `startSec` is the exact time of the first returned frame.
  private fun readWindow(buffer: ByteBuffer, info: MediaCodec.BufferInfo, pcm: Pcm,
                         request: WavEncodeMath.Request): Window {
    buffer.position(info.offset)
    buffer.limit(info.offset + info.size)
    buffer.order(ByteOrder.nativeOrder())
    val frameBytes = pcm.channels * pcm.bytesPerSample
    val range = WavEncodeMath.window(info.presentationTimeUs, info.size / frameBytes, pcm.sampleRate,
      request.startSec, request.endSec)
    if (range.isEmpty()) return Window(ShortArray(0), request.startSec)
    val frames = range.last - range.first + 1
    val interleaved = ShortArray(frames * pcm.channels)
    for (frame in 0 until frames) {
      val base = info.offset + (range.first + frame) * frameBytes
      for (channel in 0 until pcm.channels) {
        val at = base + channel * pcm.bytesPerSample
        interleaved[frame * pcm.channels + channel] = when (pcm.encoding) {
          AudioFormat.ENCODING_PCM_16BIT -> buffer.getShort(at)
          AudioFormat.ENCODING_PCM_FLOAT -> WavEncodeMath.floatToPcm16(buffer.getFloat(at))
          // 8-bit PCM is unsigned, centred on 128.
          else -> (((buffer.get(at).toInt() and 0xFF) - 128) shl 8).toShort()
        }
      }
    }
    return Window(WavEncodeMath.downmix(interleaved, frames, pcm.channels),
      info.presentationTimeUs / 1_000_000.0 + range.first.toDouble() / pcm.sampleRate)
  }
}
