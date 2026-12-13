package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import kotlin.math.roundToInt

// Decodes the frame an intentional freeze holds: the one with the greatest presentation time at or
// before the target.
//
// The video is decoded from the first sample and the frame is chosen by the decoder's output
// timestamps. Seeking to a nearby sync sample is not safe: in an open GOP a frame can follow, in decode
// order, a sync sample that is presented after it.
//
// Cost: one pass over all sample timestamps, without decoding, then a decode that grows with the
// target's position in the file. Memory stays bounded: one decoder output buffer is held, and only the
// chosen frame is rendered and read back.
//
// SDR only. HDR needs a tone mapping that this readback does not do, and no other extraction here is
// known to return the exact frame, so an HDR source is unreadable.
internal object FreezeFrameDecoder {
  // `bitmap` holds the video's nonlinear RGB as played frames have it, upright with square pixels.
  class Frame(val bitmap: Bitmap, val times: Times)

  // Source timestamps. `heldUs` is the chosen frame's, `nextUs` is the first one after the target, and
  // `firstClipUs` is the earliest one inside the clip.
  class Times(val heldUs: Long, val nextUs: Long?, val firstClipUs: Long?)

  // What the sample timestamps say. `lastUs` is the greatest one at or before the target.
  private class Timestamps(val lastUs: Long, val nextUs: Long?, val firstClipUs: Long?)

  private const val POLL_US = 10_000L
  // About ten seconds without any codec progress counts as a stalled decoder.
  private const val MAX_IDLE_POLLS = 1_000
  private const val ROTATION_KEY = "rotation-degrees"

  // Every failure is E_INPUT_UNREADABLE, except cancellation, which `checkCancelled` throws.
  fun decode(context: Context, uri: String, targetUs: Long, clip: LongRange,
             checkCancelled: () -> Unit): Frame {
    try {
      val timestamps = withVideoTrack(context, uri) { extractor, format ->
        check(!isHdr(format)) { "Freezing HDR video is not supported" }
        readTimestamps(extractor, targetUs, clip, checkCancelled)
      }
      // A second extractor starts again at the first sample without relying on a seek.
      return withVideoTrack(context, uri) { extractor, format ->
        decodeSdr(context, uri, extractor, format, targetUs, timestamps, checkCancelled)
      }
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: Exception) {
      checkCancelled()
      throw unreadable(uri, failure)
    } catch (failure: OutOfMemoryError) {
      checkCancelled()
      throw unreadable(uri, failure)
    }
  }

  fun unreadable(uri: String, cause: Throwable? = null) =
    ExportFailure("E_INPUT_UNREADABLE", "Cannot decode the frozen frame of $uri", cause)

  private fun mime(format: MediaFormat) = format.getString(MediaFormat.KEY_MIME) ?: ""

  private fun integer(format: MediaFormat, key: String): Int? =
    if (format.containsKey(key)) format.getInteger(key) else null

  private fun isHdr(format: MediaFormat): Boolean {
    val transfer = integer(format, MediaFormat.KEY_COLOR_TRANSFER)
    return transfer == MediaFormat.COLOR_TRANSFER_ST2084 || transfer == MediaFormat.COLOR_TRANSFER_HLG ||
      mime(format) == "video/dolby-vision"
  }

  private fun <T> withVideoTrack(context: Context, uri: String,
                                 read: (MediaExtractor, MediaFormat) -> T): T {
    val extractor = MediaExtractor()
    try {
      val input = Uri.parse(uri)
      when (input.scheme) {
        "file", "content" -> extractor.setDataSource(context, input, null)
        null -> extractor.setDataSource(uri)
        else -> throw IllegalArgumentException("Unsupported input scheme")
      }
      val track = (0 until extractor.trackCount).first { mime(extractor.getTrackFormat(it)).startsWith("video/") }
      val format = extractor.getTrackFormat(track)
      extractor.selectTrack(track)
      return read(extractor, format)
    } finally {
      extractor.release()
    }
  }

  // Samples are stored in decode order, so all of them are read.
  private fun readTimestamps(extractor: MediaExtractor, targetUs: Long, clip: LongRange,
                             checkCancelled: () -> Unit): Timestamps {
    var lastUs: Long? = null
    var nextUs: Long? = null
    var firstClipUs: Long? = null
    while (extractor.sampleTrackIndex >= 0) {
      checkCancelled()
      val timeUs = extractor.sampleTime
      if (timeUs in clip) firstClipUs = minOf(timeUs, firstClipUs ?: timeUs)
      if (timeUs <= targetUs) {
        lastUs = maxOf(timeUs, lastUs ?: timeUs)
      } else {
        nextUs = minOf(timeUs, nextUs ?: timeUs)
      }
      extractor.advance()
    }
    return Timestamps(checkNotNull(lastUs) { "No frame at or before $targetUs us" }, nextUs, firstClipUs)
  }

  private fun <T> withRetriever(context: Context, uri: String, read: (MediaMetadataRetriever) -> T): T {
    val retriever = MediaMetadataRetriever()
    try {
      val input = Uri.parse(uri)
      if (input.scheme == null) retriever.setDataSource(uri) else retriever.setDataSource(context, input)
      return read(retriever)
    } finally {
      retriever.release()
    }
  }

  private fun decodeSdr(context: Context, uri: String, extractor: MediaExtractor, format: MediaFormat,
                        targetUs: Long, timestamps: Timestamps, checkCancelled: () -> Unit): Frame {
    // Clockwise degrees that turn the stored picture upright.
    val rotation = Math.floorMod(integer(format, ROTATION_KEY) ?: withRetriever(context, uri) {
      it.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0
    }, 360)
    // Closed after the decoder, which renders into it, is released.
    return DecoderFrameReader().use { reader ->
      decodeInto(reader, extractor, format, rotation, targetUs, timestamps, checkCancelled)
    }
  }

  private fun decodeInto(reader: DecoderFrameReader, extractor: MediaExtractor, format: MediaFormat, rotation: Int,
                         targetUs: Long, timestamps: Timestamps, checkCancelled: () -> Unit): Frame {
    val codec = MediaCodec.createDecoderByType(mime(format))
    try {
      // The rotation is applied to the bitmap below, and nowhere else.
      format.setInteger(ROTATION_KEY, 0)
      codec.configure(format, reader.surface, null, 0)
      codec.start()

      val info = MediaCodec.BufferInfo()
      var inputDone = false
      var held = -1
      var heldUs = 0L
      var idlePolls = 0
      while (true) {
        checkCancelled()
        var progressed = false
        while (!inputDone) {
          val index = codec.dequeueInputBuffer(0)
          if (index < 0) break
          val buffer = checkNotNull(codec.getInputBuffer(index)) { "No codec input buffer" }
          val size = extractor.readSampleData(buffer, 0)
          if (size < 0) {
            codec.queueInputBuffer(index, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
            inputDone = true
          } else {
            codec.queueInputBuffer(index, 0, size, extractor.sampleTime, 0)
            extractor.advance()
          }
          progressed = true
        }

        val output = codec.dequeueOutputBuffer(info, POLL_US)
        if (output >= 0) {
          progressed = true
          var keep = false
          if (info.size > 0) {
            val timeUs = info.presentationTimeUs
            if (timeUs <= targetUs && (held < 0 || timeUs > heldUs)) {
              if (held >= 0) codec.releaseOutputBuffer(held, false)
              held = output
              heldUs = timeUs
              keep = true
            }
          }
          if (!keep) codec.releaseOutputBuffer(output, false)
          // Output timestamps are those of the input samples, and no sample lies between `lastUs` and
          // the target. So once `lastUs` is out, in whatever order, no later output can replace it. A
          // decoder that never returns it is drained to the end.
          val found = held >= 0 && heldUs == timestamps.lastUs
          if (found || info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) break
        } else if (output == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
          progressed = true
        }

        idlePolls = if (progressed) 0 else idlePolls + 1
        check(idlePolls < MAX_IDLE_POLLS) { "Video decoder stalled" }
      }

      check(held >= 0) { "No frame at or before $targetUs us" }
      val outputFormat = codec.getOutputFormat(held)
      // The container may not declare the transfer that the bitstream does.
      check(!isHdr(outputFormat)) { "Freezing HDR video is not supported" }
      val width = croppedSize(outputFormat, "crop-left", "crop-right", MediaFormat.KEY_WIDTH)
      val height = croppedSize(outputFormat, "crop-top", "crop-bottom", MediaFormat.KEY_HEIGHT)
      codec.releaseOutputBuffer(held, true)
      val stored = reader.read(width, height, checkCancelled)
      val times = Times(heldUs, timestamps.nextUs, timestamps.firstClipUs)
      return Frame(squarePixels(upright(stored, rotation), rotation, format), times)
    } finally {
      // Stopping also returns any output buffer still held.
      runCatching { codec.stop() }
      codec.release()
    }
  }

  // The crop bounds are inclusive.
  private fun croppedSize(format: MediaFormat, lowKey: String, highKey: String, wholeKey: String): Int {
    val low = integer(format, lowKey)
    val high = integer(format, highKey)
    return if (low != null && high != null) high - low + 1 else format.getInteger(wholeKey)
  }

  private fun upright(bitmap: Bitmap, rotation: Int): Bitmap {
    if (rotation == 0) return bitmap
    val turn = Matrix().apply { postRotate(rotation.toFloat()) }
    val turned = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, turn, false)
    if (turned !== bitmap) bitmap.recycle()
    return turned
  }

  // Played frames honor the pixel aspect ratio, so the held one does too. The ratio describes the
  // stored picture, which a quarter turn has transposed.
  private fun squarePixels(bitmap: Bitmap, rotation: Int, format: MediaFormat): Bitmap {
    val sarWidth = integer(format, "sar-width") ?: 1
    val sarHeight = integer(format, "sar-height") ?: 1
    if (sarWidth <= 0 || sarHeight <= 0 || sarWidth == sarHeight) return bitmap
    val ratio = sarWidth.toDouble() / sarHeight
    val storedX = maxOf(ratio, 1.0)
    val storedY = maxOf(1 / ratio, 1.0)
    val swap = rotation == 90 || rotation == 270
    val scaled = Bitmap.createScaledBitmap(
      bitmap,
      (bitmap.width * if (swap) storedY else storedX).roundToInt(),
      (bitmap.height * if (swap) storedX else storedY).roundToInt(),
      true
    )
    if (scaled !== bitmap) bitmap.recycle()
    return scaled
  }
}
