package expo.modules.nativeexport

import android.content.Context
import android.media.AudioFormat
import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.system.ErrnoException
import android.system.OsConstants
import androidx.media3.common.util.MediaFormatUtil
import androidx.media3.common.util.UnstableApi
import androidx.media3.container.Mp4OrientationData
import androidx.media3.muxer.BufferInfo
import androidx.media3.muxer.Mp4Muxer
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs

/** The decoder and encoder exchange YUV planes directly. Only compressed video is staged. */
@UnstableApi
internal class ReverseRenderer(
  private val context: Context,
  private val sourceUri: String,
  private val window: ReverseMath.Window,
  private val checkCancelled: () -> Unit,
  private val progress: (Double) -> Unit,
) {
  private data class Track(val index: Int, val format: MediaFormat) {
    val mime: String get() = requireNotNull(format.getString(MediaFormat.KEY_MIME))
  }

  private data class Packet(val offset: Long, val size: Int)
  private data class AudioPacket(val pts: Long, val bytes: ByteArray)
  private data class Audio(val format: MediaFormat, val packets: List<AudioPacket>)
  private data class EncodedAac(val format: MediaFormat, val packets: List<ByteArray>, val encoderName: String)
  private data class Video(val format: MediaFormat, val frames: List<ReverseMath.Frame>, val packets: Map<Long, Packet>)

  fun render(partial: File, reservePartial: () -> Unit): Int {
    try {
      val (sourceVideo, sourceAudio) = withSource { extractor ->
        val tracks = (0 until extractor.trackCount).map { Track(it, extractor.getTrackFormat(it)) }
        val video = tracks.firstOrNull { it.mime.startsWith("video/") }
          ?: throw ExportFailure("E_INPUT_UNREADABLE", "Reverse source has no video track")
        video to tracks.firstOrNull { it.mime.startsWith("audio/") }
      }
      val format = sourceVideo.format
      val width = visibleDimension(format, MediaFormat.KEY_WIDTH, "crop-left", "crop-right")
      val height = visibleDimension(format, MediaFormat.KEY_HEIGHT, "crop-top", "crop-bottom")
      val transfer = integer(format, MediaFormat.KEY_COLOR_TRANSFER)
      if (!ReverseMath.sourceAllowed(width, height) || sourceVideo.mime == MediaFormat.MIMETYPE_VIDEO_DOLBY_VISION ||
        transfer == MediaFormat.COLOR_TRANSFER_ST2084 || transfer == MediaFormat.COLOR_TRANSFER_HLG ||
        format.containsKey(MediaFormat.KEY_HDR_STATIC_INFO) || format.containsKey("hdr10-plus-info")) {
        throw ExportFailure("E_CODEC_UNSUPPORTED", "Reverse requires 1080p SDR video")
      }
      val required = ReverseMath.requiredBytes(window, width, height)
      if (context.cacheDir.usableSpace < required || (partial.parentFile?.usableSpace ?: 0) < required) {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Insufficient storage for reverse video")
      }
      val rotation = integer(format, MediaFormat.KEY_ROTATION)
      val target = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height).apply {
        setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        setInteger(MediaFormat.KEY_BIT_RATE, ReverseMath.videoBitrate(width, height))
        setInteger(MediaFormat.KEY_FRAME_RATE, 30)
        setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 0)
        if (Build.VERSION.SDK_INT >= 29) setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0)
        for (key in listOf(MediaFormat.KEY_COLOR_RANGE, MediaFormat.KEY_COLOR_STANDARD, MediaFormat.KEY_COLOR_TRANSFER)) {
          if (format.containsKey(key)) setInteger(key, format.getInteger(key))
        }
      }
      checkCancelled()
      val stage = ReverseTempFiles.create(context.cacheDir)
      try {
        RandomAccessFile(stage, "rw").use { storage ->
          val video = stageVideo(sourceVideo, target, width, height, storage)
          val audio = sourceAudio?.let(::reverseAudio)
          checkCancelled()
          reservePartial()
          writeOutput(partial, storage, video, audio, rotation, format)
          verifyOutput(partial, video.frames, audio != null)
          return video.frames.size
        }
      } finally {
        ReverseTempFiles.release(stage)
      }
    } catch (error: Exception) {
      throw classify(error, "E_ENCODER")
    }
  }

  private fun stageVideo(track: Track, target: MediaFormat, width: Int, height: Int, storage: RandomAccessFile): Video =
    withCodec(MediaFormat.MIMETYPE_VIDEO_AVC, target, encoder = true) { encoder ->
      val sourceTimes = mutableListOf<Long>()
      val stagedTimes = mutableSetOf<Long>()
      val packets = mutableMapOf<Long, Packet>()
      val row = ByteArray(width)
      var encodedFormat: MediaFormat? = null
      val encoderOutput = CodecOutput(encoder, "E_ENCODER", onFormat = { encodedFormat = it }) { data, info ->
        if (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME == 0 ||
          info.presentationTimeUs % STAGING_INTERVAL_US != 0L) {
          throw ExportFailure("E_ENCODER", "Reverse staging requires intra-only frames")
        }
        val ordinal = info.presentationTimeUs / STAGING_INTERVAL_US
        val pts = sourceTimes.getOrNull(ordinal.toInt())
          ?: throw ExportFailure("E_ENCODER", "Reverse staging timestamp mismatch")
        val size = data.remaining()
        val offset = storage.filePointer
        val channel = storage.channel
        while (data.hasRemaining()) channel.write(data)
        if (packets.put(pts, Packet(offset, size)) != null) {
          throw ExportFailure("E_ENCODER", "Duplicate encoded reverse frame")
        }
      }

      withSource { extractor ->
        extractor.selectTrack(track.index)
        extractor.seekTo(window.inUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        val sync = extractor.sampleTime
        // A leading picture in an open GOP can depend on the preceding sync sample.
        if (sync > 0) extractor.seekTo(sync - 1, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        track.format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        track.format.setInteger(MediaFormat.KEY_ROTATION, 0)
        withCodec(track.mime, track.format, encoder = false) { decoder ->
          fun stagePicture(index: Int, pts: Long) {
            if (!stagedTimes.add(pts)) throw ExportFailure("E_INPUT_UNREADABLE", "Duplicate reverse source PTS")
            if (sourceTimes.isEmpty()) encoderOutput.resetStallDeadline()
            val slot = encoderInput(encoder, encoderOutput)
            decoder.getOutputImage(index)?.use { from ->
              encoder.getInputImage(slot)?.use { to ->
                copyYuv(from, to, width, height, row)
              } ?: throw ExportFailure("E_CODEC_UNSUPPORTED", "Encoder cannot accept flexible YUV")
            } ?: throw ExportFailure("E_CODEC_UNSUPPORTED", "Decoder cannot return flexible YUV")
            val bytes = width * height + 2 * ((width + 1) / 2) * ((height + 1) / 2)
            encoder.queueInputBuffer(slot, 0, bytes, sourceTimes.size * STAGING_INTERVAL_US, 0)
            sourceTimes.add(pts)
            encoderOutput.drain(0)
            encoderOutput.requireProgress()
            progress(0.65 * (pts - window.inUs).toDouble() / window.length)
          }

          val info = MediaCodec.BufferInfo()
          var fed = false
          var pendingIndex = -1
          var pendingPts = Long.MIN_VALUE
          var tailPictures = 0
          var deadline = deadline()
          try {
            while (true) {
              checkCancelled()
              if (!fed) fed = feedDecoder(extractor, decoder)
              val index = decoder.dequeueOutputBuffer(info, POLL_US)
              if (index < 0) {
                if (SystemClock.elapsedRealtime() >= deadline) decoderStalled()
                continue
              }
              var retained = false
              try {
                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                  val pts = info.presentationTimeUs
                  if (pts >= window.outUs) {
                    if (++tailPictures >= DECODE_LOOKAHEAD) break
                  } else {
                    tailPictures = 0
                    if (pts < window.inUs && window.inUs !in stagedTimes) {
                      if (pts == pendingPts) throw ExportFailure("E_INPUT_UNREADABLE", "Duplicate reverse source PTS")
                      if (pts > pendingPts) {
                        if (pendingIndex >= 0) decoder.releaseOutputBuffer(pendingIndex, false)
                        pendingIndex = index
                        pendingPts = pts
                        retained = true
                      }
                    } else if (pts >= window.inUs) {
                      if (pts == window.inUs && pendingIndex >= 0) {
                        decoder.releaseOutputBuffer(pendingIndex, false)
                        pendingIndex = -1
                      }
                      stagePicture(index, pts)
                    }
                  }
                  deadline = deadline()
                }
                if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
                if (SystemClock.elapsedRealtime() >= deadline) decoderStalled()
              } finally {
                if (!retained) decoder.releaseOutputBuffer(index, false)
              }
            }
            if (pendingIndex >= 0) stagePicture(pendingIndex, pendingPts)
          } finally {
            if (pendingIndex >= 0) decoder.releaseOutputBuffer(pendingIndex, false)
          }
        }
      }

      val frames = ReverseMath.frameMap(sourceTimes.toLongArray(), window)
      encoder.queueInputBuffer(encoderInput(encoder, encoderOutput), 0, 0, sourceTimes.size * STAGING_INTERVAL_US, EOS)
      encoderOutput.finish()
      if (packets.size != sourceTimes.size || encodedFormat == null) {
        throw ExportFailure("E_ENCODER", "Reverse staging frame count mismatch")
      }
      Video(requireNotNull(encodedFormat), frames, packets)
    }

  private fun reverseAudio(track: Track): Audio? {
    val rate = track.format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
    val channels = track.format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
    if (rate !in 1..192_000 || channels !in 1..8) {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported reverse PCM format")
    }
    val range = ReverseMath.audioFrames(window, rate)
    if (range.count == 0L) return null
    val frameSize = 2 * channels
    val stage = ReverseTempFiles.create(context.cacheDir)
    try {
      return RandomAccessFile(stage, "rw").use { pcm ->
        pcm.setLength(range.count * frameSize)
        decodePCM(track, pcm, rate, channels, range, frameSize)
        encodePCM(pcm, rate, channels, range.count, frameSize)
      }
    } finally {
      ReverseTempFiles.release(stage)
    }
  }

  private fun decodePCM(
    track: Track, pcm: RandomAccessFile, rate: Int, channels: Int, range: ReverseMath.AudioRange, frameSize: Int,
  ) {
    val delay = integer(track.format, MediaFormat.KEY_ENCODER_DELAY).toLong()
    val padding = integer(track.format, MediaFormat.KEY_ENCODER_PADDING).toLong()
    val duration = if (track.format.containsKey(MediaFormat.KEY_DURATION)) track.format.getLong(MediaFormat.KEY_DURATION) else null
    val sourceEnd = duration?.let { frameAt(it, rate) - delay - padding }
    // Trim by decoded presentation time below. Prevent the decoder from also trimming.
    track.format.setInteger(MediaFormat.KEY_ENCODER_DELAY, 0)
    track.format.setInteger(MediaFormat.KEY_ENCODER_PADDING, 0)
    track.format.setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
    withSource { extractor ->
      extractor.selectTrack(track.index)
      extractor.seekTo((window.inUs - 100_000).coerceAtLeast(0), MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
      withCodec(track.mime, track.format, encoder = false) { decoder ->
        var pastWindow = false
        val output = CodecOutput(decoder, "E_INPUT_UNREADABLE", onFormat = { format ->
          if (integer(format, MediaFormat.KEY_SAMPLE_RATE) != rate ||
            integer(format, MediaFormat.KEY_CHANNEL_COUNT) != channels ||
            integer(format, MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT) != AudioFormat.ENCODING_PCM_16BIT) {
            throw ExportFailure("E_CODEC_UNSUPPORTED", "Reverse audio decoder changed PCM format")
          }
        }) { data, info ->
          val at = frameAt(info.presentationTimeUs, rate) - delay
          val first = maxOf(range.first, at)
          val rawEnd = at + data.remaining() / frameSize
          val last = minOf(range.first + range.count, rawEnd, sourceEnd ?: Long.MAX_VALUE)
          if (first < last) {
            data.position(data.position() + ((first - at) * frameSize).toInt())
            data.limit(data.position() + ((last - first) * frameSize).toInt())
            val channel = pcm.channel
            channel.position((first - range.first) * frameSize)
            while (data.hasRemaining()) channel.write(data)
          }
          pastWindow = rawEnd >= range.first + range.count
        }
        var fed = false
        while (!pastWindow && !output.done) {
          checkCancelled()
          if (!fed) fed = feedDecoder(extractor, decoder)
          output.drain(POLL_US)
          output.requireProgress()
        }
      }
    }
  }

  private fun encodePCM(pcm: RandomAccessFile, rate: Int, channels: Int, frameCount: Long, frameSize: Int): Audio {
    val pcmBlock = ByteArray(4096 * frameSize)
    val encoded = encodeAac(rate, channels, frameCount) { buffer, written, count ->
      pcm.seek((frameCount - written - count) * frameSize)
      pcm.readFully(pcmBlock, 0, count * frameSize)
      for (index in count - 1 downTo 0) buffer.put(pcmBlock, index * frameSize, frameSize)
    }
    val reportedDelay = integer(encoded.format, MediaFormat.KEY_ENCODER_DELAY, -1)
    val priming = when {
      reportedDelay >= 0 -> reportedDelay.toLong()
      // The platform C2 AAC-LC encoder's measured delay when it omits metadata.
      encoded.encoderName == "c2.android.aac.encoder" -> 2048L
      else -> measureAacPriming(encoded.encoderName, rate, channels)
    }
    return Audio(encoded.format, encoded.packets.mapIndexed { index, packet ->
      AudioPacket(timeAt(index * AAC_FRAME_SAMPLES - priming, rate), packet)
    })
  }

  private fun encodeAac(
    rate: Int, channels: Int, frameCount: Long, encoderName: String? = null,
    fill: (ByteBuffer, Long, Int) -> Unit,
  ): EncodedAac {
    val target = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, channels).apply {
      setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
      setInteger(MediaFormat.KEY_BIT_RATE, 128_000 * channels)
      setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
    }
    return withCodec(MediaFormat.MIMETYPE_AUDIO_AAC, target, encoder = true, codecName = encoderName) { encoder ->
      val frameSize = 2 * channels
      val packets = mutableListOf<ByteArray>()
      var encodedFormat: MediaFormat? = null
      val output = CodecOutput(encoder, "E_ENCODER", onFormat = { encodedFormat = it }) { data, _ ->
        packets.add(ByteArray(data.remaining()).also { data.get(it) })
      }
      var written = 0L
      while (written < frameCount) {
        val slot = encoderInput(encoder, output)
        val buffer = requireNotNull(encoder.getInputBuffer(slot)).order(ByteOrder.LITTLE_ENDIAN)
        val count = minOf((frameCount - written).toInt(), 4096, buffer.remaining() / frameSize)
        if (count <= 0) throw ExportFailure("E_ENCODER", "No space for reverse PCM input")
        fill(buffer, written, count)
        val inputBytes = count * frameSize
        if (buffer.position() != inputBytes) throw ExportFailure("E_ENCODER", "Reverse PCM frame count mismatch")
        encoder.queueInputBuffer(slot, 0, inputBytes, timeAt(written, rate), 0)
        written += count
        output.drain(0)
        output.requireProgress()
      }
      encoder.queueInputBuffer(encoderInput(encoder, output), 0, 0, timeAt(written, rate), EOS)
      output.finish()
      if (written != frameCount || encodedFormat == null || packets.isEmpty()) {
        throw ExportFailure("E_ENCODER", "Reverse AAC frame count mismatch")
      }
      EncodedAac(requireNotNull(encodedFormat), packets, encoder.name)
    }
  }

  // Some device AAC encoders omit delay metadata. Measure their leading delay
  // using a separate encode/decode with the same settings and a known onset.
  private fun measureAacPriming(encoderName: String, rate: Int, channels: Int): Long {
    val onset = 4 * AAC_FRAME_SAMPLES
    val probeLength = 16 * AAC_FRAME_SAMPLES
    val probe = encodeAac(rate, channels, probeLength, encoderName) { buffer, written, count ->
      val halfPeriod = (rate / 400).coerceAtLeast(16)
      for (frame in written until written + count) {
        val amplitude = when {
          frame < onset -> 0
          (frame - onset) / halfPeriod % 2 == 0L -> 16_000
          else -> -16_000
        }
        repeat(channels) { buffer.putShort(amplitude.toShort()) }
      }
    }
    val config = probe.format.getByteBuffer("csd-0")
      ?: throw ExportFailure("E_ENCODER", "Reverse AAC priming probe has no decoder config")
    val input = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, channels).apply {
      setByteBuffer("csd-0", config.duplicate())
      setInteger(MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
    }
    return withCodec(MediaFormat.MIMETYPE_AUDIO_AAC, input, encoder = false) { decoder ->
      var decoded = 0L
      var streak = 0
      var delay: Long? = null
      val output = CodecOutput(decoder, "E_INPUT_UNREADABLE", onFormat = { format ->
        if (integer(format, MediaFormat.KEY_PCM_ENCODING, AudioFormat.ENCODING_PCM_16BIT) != AudioFormat.ENCODING_PCM_16BIT ||
          integer(format, MediaFormat.KEY_CHANNEL_COUNT) != channels ||
          integer(format, MediaFormat.KEY_SAMPLE_RATE) != rate) {
          throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported reverse AAC probe output")
        }
      }) { data, _ ->
        data.order(ByteOrder.LITTLE_ENDIAN)
        while (data.remaining() >= 2 * channels && delay == null) {
          val sample = data.short.toInt()
          data.position(data.position() + 2 * (channels - 1))
          streak = if (abs(sample) >= 8_000) streak + 1 else 0
          if (streak == 8) delay = (decoded - (streak - 1) - onset).coerceAtLeast(0)
          decoded++
        }
      }
      var queued = 0
      var fed = false
      while (!output.done && delay == null) {
        checkCancelled()
        if (!fed) {
          val slot = decoder.dequeueInputBuffer(0)
          if (slot >= 0) {
            val packet = probe.packets.getOrNull(queued)
            val pts = timeAt(queued * AAC_FRAME_SAMPLES, rate)
            if (packet == null) {
              decoder.queueInputBuffer(slot, 0, 0, pts, EOS)
              fed = true
            } else {
              requireNotNull(decoder.getInputBuffer(slot)).put(packet)
              decoder.queueInputBuffer(slot, 0, packet.size, pts, 0)
              queued++
            }
          }
        }
        output.drain(POLL_US)
        output.requireProgress()
      }
      delay?.takeIf { it <= onset * 2 }
        ?: throw ExportFailure("E_ENCODER", "Cannot determine reverse AAC priming")
    }
  }

  private fun writeOutput(
    partial: File, storage: RandomAccessFile, video: Video, audio: Audio?, rotation: Int, sourceFormat: MediaFormat,
  ) {
    val channel = storage.channel
    val data = ByteBuffer.allocateDirect(video.packets.values.maxOf { it.size })
    val audioPackets = audio?.packets.orEmpty().filter { it.pts < window.length }
    var audioIndex = 0
    partial.outputStream().use { stream ->
      Mp4Muxer.Builder(stream)
        .setLastSampleDurationBehavior(Mp4Muxer.LAST_SAMPLE_DURATION_BEHAVIOR_SET_FROM_END_OF_STREAM_BUFFER_OR_DUPLICATE_PREVIOUS)
        .setSampleBatchingEnabled(false)
        .setSampleCopyingEnabled(false)
        .build().use { muxer ->
          muxer.addMetadataEntry(Mp4OrientationData(rotation))
          val videoTrack = muxer.addTrack(MediaFormatUtil.createFormatFromMediaFormat(video.format))
          val audioTrack = audio?.let { muxer.addTrack(MediaFormatUtil.createFormatFromMediaFormat(it.format)) }
          var lastVideoPts = -VIDEO_TICK_US
          for ((index, frame) in video.frames.withIndex()) {
            checkCancelled()
            // Keep even a 1 µs clipped interval distinct at the MP4 video track's 90 kHz timebase.
            val pts = maxOf(frame.ptsUs, lastVideoPts + VIDEO_TICK_US)
            while (audioIndex < audioPackets.size && audioPackets[audioIndex].pts <= pts) {
              val packet = audioPackets[audioIndex++]
              muxer.writeSampleData(requireNotNull(audioTrack), ByteBuffer.wrap(packet.bytes),
                BufferInfo(packet.pts, packet.bytes.size, 0))
            }
            val packet = video.packets.getValue(frame.sourcePtsUs)
            data.clear().limit(packet.size)
            channel.position(packet.offset)
            while (data.hasRemaining()) if (channel.read(data) < 0) throw ExportFailure("E_ENCODER", "Incomplete reverse staging file")
            data.flip()
            muxer.writeSampleData(videoTrack, data, BufferInfo(pts, packet.size, MediaCodec.BUFFER_FLAG_KEY_FRAME))
            lastVideoPts = pts
            progress(0.75 + 0.24 * (index + 1) / video.frames.size)
          }
          while (audioIndex < audioPackets.size) {
            checkCancelled()
            val packet = audioPackets[audioIndex++]
            muxer.writeSampleData(requireNotNull(audioTrack), ByteBuffer.wrap(packet.bytes),
              BufferInfo(packet.pts, packet.bytes.size, 0))
          }
          val empty = ByteBuffer.allocate(0)
          val videoEnd = maxOf(window.length, lastVideoPts + VIDEO_TICK_US)
          muxer.writeSampleData(videoTrack, empty, BufferInfo(videoEnd, 0, EOS))
          if (audioTrack != null) muxer.writeSampleData(audioTrack, empty, BufferInfo(window.length, 0, EOS))
        }
    }
    val sarWidth = integer(sourceFormat, "sar-width", 1)
    val sarHeight = integer(sourceFormat, "sar-height", 1)
    if (sarWidth > 0 && sarHeight > 0 && sarWidth != sarHeight) {
      writePixelAspectRatio(partial, sarWidth, sarHeight)
    }
  }

  private data class Box(val body: Long, val end: Long, val type: String)

  private fun writePixelAspectRatio(file: File, width: Int, height: Int) {
    RandomAccessFile(file, "rw").use { mp4 ->
      fun children(start: Long, end: Long): Sequence<Box> = sequence {
        var offset = start
        while (offset + 8 <= end) {
          checkCancelled()
          mp4.seek(offset)
          var size = mp4.readInt().toLong() and 0xffffffffL
          val type = String(ByteArray(4).also { mp4.readFully(it) }, Charsets.US_ASCII)
          if (size == 1L) {
            if (offset + 16 > end) break
            size = mp4.readLong()
          }
          val body = mp4.filePointer
          if (size == 0L) size = end - offset
          if (size < body - offset || size > end - offset) break
          yield(Box(body, offset + size, type))
          offset += size
        }
      }

      fun Box.child(type: String, skip: Int = 0): Box =
        children(body + skip, end).firstOrNull { it.type == type }
          ?: throw ExportFailure("E_ENCODER", "Missing reverse MP4 box: $type")

      val movie = Box(0, mp4.length(), "").child("moov")
      val track = movie.child("trak") // The video track is added first in writeOutput.
      val sample = track.child("mdia").child("minf").child("stbl").child("stsd").child("avc1", skip = 8)
      // Mp4Muxer writes square pixels. Replace the fixed-width pasp fields.
      val aspect = sample.child("pasp", skip = 78)
      if (aspect.end - aspect.body != 8L) throw ExportFailure("E_ENCODER", "Invalid reverse pixel aspect box")
      mp4.seek(aspect.body)
      mp4.writeInt(width)
      mp4.writeInt(height)
    }
  }

  private fun verifyOutput(file: File, frames: List<ReverseMath.Frame>, hasAudio: Boolean) {
    val extractor = MediaExtractor()
    try {
      extractor.setDataSource(file.absolutePath)
      var audioCount = 0
      val videoTracks = (0 until extractor.trackCount).filter { index ->
        val mime = extractor.getTrackFormat(index).getString(MediaFormat.KEY_MIME).orEmpty()
        if (mime.startsWith("audio/")) audioCount++
        mime.startsWith("video/")
      }
      if (videoTracks.size != 1 || audioCount != (if (hasAudio) 1 else 0)) {
        throw ExportFailure("E_ENCODER", "Reverse MP4 track count mismatch")
      }
      val track = videoTracks.single()
      val duration = extractor.getTrackFormat(track).getLong(MediaFormat.KEY_DURATION)
      extractor.selectTrack(track)
      val times = mutableListOf<Long>()
      while (extractor.sampleTrackIndex >= 0) {
        checkCancelled()
        if (extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC == 0) {
          throw ExportFailure("E_ENCODER", "Reverse MP4 has a non-intra sample")
        }
        times.add(extractor.sampleTime)
        if (times.size > frames.size || !extractor.advance()) break
      }
      if (times.firstOrNull() != 0L || !ReverseMath.outputMatches(frames, times.toLongArray()) ||
        abs(duration - window.length) > ReverseMath.PTS_TOLERANCE_US) {
        throw ExportFailure("E_ENCODER", "Reverse MP4 video timing mismatch")
      }
    } finally {
      extractor.release()
    }
  }

  private inner class CodecOutput(
    private val codec: MediaCodec,
    private val errorCode: String,
    private val onFormat: (MediaFormat) -> Unit,
    private val onSample: (ByteBuffer, MediaCodec.BufferInfo) -> Unit,
  ) {
    private val info = MediaCodec.BufferInfo()
    private var lastOutput = deadline()
    var done = false
      private set

    fun drain(wait: Long) {
      var timeout = wait
      while (!done) {
        checkCancelled()
        val index = codec.dequeueOutputBuffer(info, timeout)
        timeout = 0
        if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          onFormat(codec.outputFormat)
        } else if (index < 0) {
          return
        } else {
          try {
            if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
              val buffer = requireNotNull(codec.getOutputBuffer(index))
              buffer.limit(info.offset + info.size).position(info.offset)
              onSample(buffer, info)
              resetStallDeadline()
            }
            done = info.flags and EOS != 0
          } finally {
            codec.releaseOutputBuffer(index, false)
          }
        }
      }
    }

    fun resetStallDeadline() {
      lastOutput = deadline()
    }

    fun requireProgress() {
      if (!done && SystemClock.elapsedRealtime() >= lastOutput) throw ExportFailure(errorCode, "Reverse codec stalled")
    }

    fun finish() {
      while (!done) {
        drain(POLL_US)
        requireProgress()
      }
    }
  }

  private fun encoderInput(encoder: MediaCodec, output: CodecOutput): Int {
    val end = deadline()
    while (SystemClock.elapsedRealtime() < end) {
      checkCancelled()
      val index = encoder.dequeueInputBuffer(0)
      if (index >= 0) return index
      output.drain(POLL_US)
    }
    throw ExportFailure("E_ENCODER", "Reverse encoder input stalled")
  }

  private fun feedDecoder(extractor: MediaExtractor, decoder: MediaCodec): Boolean {
    val slot = decoder.dequeueInputBuffer(0)
    if (slot < 0) return false
    val buffer = requireNotNull(decoder.getInputBuffer(slot))
    val size = extractor.readSampleData(buffer, 0)
    if (size < 0) {
      decoder.queueInputBuffer(slot, 0, 0, 0, EOS)
      return true
    }
    decoder.queueInputBuffer(slot, 0, size, extractor.sampleTime, 0)
    extractor.advance()
    return false
  }

  private inline fun <T> withSource(block: (MediaExtractor) -> T): T {
    val extractor = MediaExtractor()
    try {
      val uri = Uri.parse(sourceUri)
      when (uri.scheme) {
        "file", "content" -> extractor.setDataSource(context, uri, null)
        null -> extractor.setDataSource(sourceUri)
        else -> throw ExportFailure("E_INPUT_UNREADABLE", "Unsupported reverse source URI")
      }
      return block(extractor)
    } catch (error: Exception) {
      throw classify(error, "E_INPUT_UNREADABLE")
    } finally {
      extractor.release()
    }
  }

  private inline fun <T> withCodec(
    mime: String, format: MediaFormat, encoder: Boolean, codecName: String? = null, block: (MediaCodec) -> T,
  ): T {
    val codec = try {
      val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
      val name = codecName ?: if (encoder) list.findEncoderForFormat(format) else null
      if (name != null) MediaCodec.createByCodecName(name)
      else if (encoder) MediaCodec.createEncoderByType(mime) else MediaCodec.createDecoderByType(mime)
    } catch (error: Exception) {
      throw classify(error, "E_CODEC_UNSUPPORTED")
    }
    try {
      try {
        codec.configure(format, null, null, if (encoder) MediaCodec.CONFIGURE_FLAG_ENCODE else 0)
        codec.start()
      } catch (error: Exception) {
        throw classify(error, "E_CODEC_UNSUPPORTED")
      }
      return block(codec)
    } catch (error: Exception) {
      throw classify(error, if (encoder) "E_ENCODER" else "E_INPUT_UNREADABLE")
    } finally {
      codec.release()
    }
  }

  private fun copyYuv(from: Image, to: Image, width: Int, height: Int, row: ByteArray) {
    val crop = from.cropRect
    if (crop.width() != width || crop.height() != height) {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Decoder changed reverse dimensions")
    }
    for (index in 0..2) {
      val scale = if (index == 0) 1 else 2
      val columns = (width + scale - 1) / scale
      val rows = (height + scale - 1) / scale
      val src = from.planes[index]
      val dst = to.planes[index]
      val srcBuffer = src.buffer
      val dstBuffer = dst.buffer
      val srcStart = srcBuffer.position() + (crop.top / scale) * src.rowStride + (crop.left / scale) * src.pixelStride
      val dstStart = dstBuffer.position()
      for (y in 0 until rows) {
        val a = srcStart + y * src.rowStride
        val b = dstStart + y * dst.rowStride
        if (src.pixelStride == 1 && dst.pixelStride == 1) {
          srcBuffer.position(a)
          srcBuffer.get(row, 0, columns)
          dstBuffer.position(b)
          dstBuffer.put(row, 0, columns)
        } else {
          for (x in 0 until columns) dstBuffer.put(b + x * dst.pixelStride, srcBuffer.get(a + x * src.pixelStride))
        }
      }
    }
  }

  private fun visibleDimension(format: MediaFormat, size: String, first: String, last: String): Int =
    if (format.containsKey(first) && format.containsKey(last)) format.getInteger(last) - format.getInteger(first) + 1
    else format.getInteger(size)

  private fun integer(format: MediaFormat, key: String, fallback: Int = 0): Int =
    if (format.containsKey(key)) format.getInteger(key) else fallback

  private fun deadline(): Long = SystemClock.elapsedRealtime() + 10_000
  private fun frameAt(ptsUs: Long, rate: Int): Long = Math.floorDiv(ptsUs * rate + 500_000, 1_000_000)
  private fun timeAt(frame: Long, rate: Int): Long = frame * 1_000_000 / rate

  private fun decoderStalled(): Nothing = throw ExportFailure("E_INPUT_UNREADABLE", "Reverse decoder stalled")

  private fun classify(error: Exception, fallback: String): ExportFailure {
    if (error is ExportFailure) return error
    val diskFull = generateSequence<Throwable>(error) { it.cause }.any {
      (it is ErrnoException && it.errno == OsConstants.ENOSPC) || it.message?.contains("No space left on device") == true
    }
    return if (diskFull) ExportFailure("E_OUTPUT_UNWRITABLE", "Reverse storage is full", error)
    else ExportFailure(fallback, error.message ?: "Reverse media pipeline failed", error)
  }

  private companion object {
    const val POLL_US = 10_000L
    const val STAGING_INTERVAL_US = 33_333L
    const val VIDEO_TICK_US = 12L
    const val AAC_FRAME_SAMPLES = 1024L
    const val DECODE_LOOKAHEAD = 16
    const val EOS = MediaCodec.BUFFER_FLAG_END_OF_STREAM
  }
}
