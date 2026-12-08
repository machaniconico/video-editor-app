package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.util.Log
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.audio.ChannelMixingAudioProcessor
import androidx.media3.common.audio.ChannelMixingMatrix
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.FrameDropEffect
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.effect.SpeedChangeEffect
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import java.io.File

@UnstableApi
internal class MediaComposition(
  private val context: Context,
  private val plan: RenderPlan,
  private val checkCancelled: () -> Unit
) {
  private data class Tracks(
    val video: Boolean, val audio: Boolean, val frameRate: Double?,
    val videoDuration: Double?, val audioDuration: Double?, val videoStartUs: Long,
    val videoEndUs: Long
  )
  private val tracks = mutableMapOf<String, Tracks>()
  private val images = mutableListOf<File>()
  private val background by lazy {
    if (plan.output.background == Color.BLACK) null else saveImage(
      Bitmap.createBitmap(intArrayOf(plan.output.background), 1, 1, Bitmap.Config.ARGB_8888)
    )
  }

  fun releaseImages() {
    images.forEach { file ->
      if (!ExportTempImages.release(file)) Log.w("NativeExport", "Could not delete ${file.name}")
    }
    images.clear()
  }

  fun checkInputs() {
    plan.video.forEach { requireTrack(it.uri, probe(it.uri).video) }
    plan.audio.forEach { layer ->
      layer.mapNotNull { TimeMap.clipAudio(it, plan.output.duration) }.forEach { segment ->
        val input = probe(segment.uri)
        // A default project also references its video in a separate audio track.
        // A readable video with no audio contributes silence in either role.
        requireTrack(segment.uri, input.audio || input.video)
      }
    }
  }

  private fun requireTrack(uri: String, present: Boolean) {
    if (!present) throw ExportFailure("E_INPUT_UNREADABLE", "Required track missing for $uri")
  }

  private fun probe(uri: String): Tracks = tracks.getOrPut(uri) {
    val extractor = MediaExtractor()
    try {
      setSource(extractor, uri)
      val formats = (0 until extractor.trackCount).map(extractor::getTrackFormat)
      val videoIndex = formats.indexOfFirst(::isVideo)
      val video = formats.getOrNull(videoIndex)
      val audio = formats.firstOrNull { it.getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true }
      val frameRate = video?.let { format ->
        runCatching { format.getInteger(MediaFormat.KEY_FRAME_RATE).toDouble() }.getOrNull()
          ?: runCatching { format.getFloat(MediaFormat.KEY_FRAME_RATE).toDouble() }.getOrNull()
      }?.takeIf { it.isFinite() && it > 0 }
      val videoStartUs = if (videoIndex >= 0) {
        extractor.selectTrack(videoIndex)
        extractor.sampleTime.coerceAtLeast(0)
      } else 0L
      val videoDuration = duration(video)
      val mp4VideoEndUs = if (videoStartUs > 0) {
        readMp4VideoEndUs(context, Uri.parse(uri), checkCancelled)
      } else null
      val videoEndUs = mp4VideoEndUs ?: videoDuration?.let(TimeMap::us) ?: Long.MAX_VALUE
      Tracks(video != null, audio != null, frameRate, videoDuration, duration(audio), videoStartUs, videoEndUs)
    } catch (failure: Exception) {
      checkCancelled()
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read input $uri", failure)
    } finally {
      extractor.release()
    }
  }

  private fun setSource(extractor: MediaExtractor, uri: String) {
    val input = Uri.parse(uri)
    when (input.scheme) {
      "file", "content" -> extractor.setDataSource(context, input, null)
      null -> extractor.setDataSource(uri)
      else -> throw IllegalArgumentException("Unsupported input scheme")
    }
  }

  private fun isVideo(format: MediaFormat) = format.getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true

  private fun duration(format: MediaFormat?): Double? = format
    ?.takeIf { it.containsKey(MediaFormat.KEY_DURATION) }
    ?.getLong(MediaFormat.KEY_DURATION)?.takeIf { it > 0 }?.div(1_000_000.0)

  fun build(): Composition {
    val sequences = mutableListOf<EditedMediaItemSequence>()
    val plannedVideo = plan.video.mapNotNull { TimeMap.clipAudio(it, plan.output.duration) }
    val videoRanges = plannedVideo.map { segment ->
      val input = probe(segment.uri)
      TimeMap.videoRange(segment, input.videoStartUs, input.videoEndUs)
    }
    if (videoRanges.all { it == null }) {
      throw ExportFailure("E_INPUT_UNREADABLE", "No readable video range inside the output timeline")
    }
    val video = EditedMediaItemSequence.Builder()
      .experimentalSetForceVideoTrack(true)
      .experimentalSetForceAudioTrack(true)
    var videoEnd = 0L
    plannedVideo.forEachIndexed { index, segment ->
      val range = videoRanges[index] ?: return@forEachIndexed
      checkCancelled()
      appendBackground(video, range.startUs - videoEnd)
      video.addItem(videoItem(segment, range))
      videoEnd = range.endUs
      val hold = TimeMap.eofHoldRange(segment, range, plannedVideo.getOrNull(index + 1)?.start, plan.output.duration)
      if (hold != null) {
        val end = hold.last + 1
        val image = lastFrame(segment.uri, range)
        if (image != null) video.addItem(imageItem(image, end - videoEnd, plan.output.fps))
        else appendBackground(video, end - videoEnd)
        videoEnd = end
      }
    }
    appendBackground(video, TimeMap.us(plan.output.duration) - videoEnd)
    sequences.add(video.build())

    for (layer in plan.audio) {
      val segments = TimeMap.layer(
        layer.mapNotNull { TimeMap.clipAudio(it, plan.output.duration) }
          .filter { it.gain > 0f && probe(it.uri).audio },
        ::limitAudio
      )
      if (segments.isEmpty()) continue
      val audio = EditedMediaItemSequence.Builder().experimentalSetForceAudioTrack(true)
      appendSegments(audio, segments, ::audioItem)
      sequences.add(audio.build())
    }

    val output = plan.output
    val effects = mutableListOf<Effect>(
      Presentation.createForWidthAndHeight(output.width, output.height, Presentation.LAYOUT_SCALE_TO_FIT)
    )
    plan.texts.filter { TextBox.hasText(it.text) }.chunked(8).forEach { layers ->
      effects.add(OverlayEffect(layers.map { TextBitmapOverlay(it, output) }))
    }
    return Composition.Builder(sequences)
      .setEffects(Effects(listOf(stereo(1f), resample()), effects))
      .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
      .build()
  }

  private fun appendSegments(
    sequence: EditedMediaItemSequence.Builder,
    segments: List<Segment>,
    makeItem: (Segment) -> EditedMediaItem
  ): Long {
    segments.zip(TimeMap.gapsUs(segments)).forEach { (segment, gap) ->
      if (gap > 0) sequence.addGap(gap)
      sequence.addItem(makeItem(segment))
    }
    return segments.lastOrNull()?.let { TimeMap.us(it.end) } ?: 0L
  }

  private fun appendBackground(sequence: EditedMediaItemSequence.Builder, durationUs: Long) {
    if (durationUs <= 0) return
    val image = background
    if (image == null) sequence.addGap(durationUs)
    else sequence.addItem(imageItem(image, durationUs, 30, listOf(
      Presentation.createForWidthAndHeight(plan.output.width, plan.output.height, Presentation.LAYOUT_STRETCH_TO_FIT)
    )))
  }

  private fun imageItem(file: File, durationUs: Long, fps: Int, effects: List<Effect> = emptyList()): EditedMediaItem =
    EditedMediaItem.Builder(MediaItem.Builder()
      .setUri(Uri.fromFile(file))
      .setMimeType(MimeTypes.IMAGE_PNG)
      // The asset-loader factory requires this flag even with an explicit duration in µs.
      .setImageDurationMs((durationUs + 999) / 1000)
      .build())
      .setDurationUs(durationUs).setFrameRate(fps).setEffects(Effects(emptyList(), effects)).build()

  private fun saveImage(bitmap: Bitmap): File? {
    return try {
      val file = ExportTempImages.create(context.cacheDir)
      images.add(file)
      if (file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }) file else null
    } catch (failure: Exception) {
      Log.w("NativeExport", "Could not write export frame", failure)
      null
    } finally {
      bitmap.recycle()
    }
  }

  private fun lastFrame(uri: String, range: TimeMap.VideoRange): File? {
    val bitmap = try {
      val extractor = MediaExtractor()
      val colorTransfer: Int?
      val lastTimeUs = try {
        setSource(extractor, uri)
        val track = (0 until extractor.trackCount).first { isVideo(extractor.getTrackFormat(it)) }
        val format = extractor.getTrackFormat(track)
        colorTransfer = if (format.containsKey(MediaFormat.KEY_COLOR_TRANSFER)) {
          format.getInteger(MediaFormat.KEY_COLOR_TRANSFER)
        } else null
        extractor.selectTrack(track)
        extractor.seekTo(range.sourceOutUs - 1, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        var last = -1L
        do {
          checkCancelled()
          val time = extractor.sampleTime
          if (time >= range.sourceInUs && time < range.sourceOutUs) last = maxOf(last, time)
        } while (extractor.advance())
        last
      } finally {
        extractor.release()
      }
      if (lastTimeUs < 0) return null
      val retriever = MediaMetadataRetriever()
      try {
        val input = Uri.parse(uri)
        if (input.scheme == null) retriever.setDataSource(uri) else retriever.setDataSource(context, input)
        // Seek to the last presentation timestamp, including non-sync frames.
        retriever.getFrameAtTime(lastTimeUs, MediaMetadataRetriever.OPTION_CLOSEST)?.let { frame ->
          if (colorTransfer == MediaFormat.COLOR_TRANSFER_ST2084 ||
              colorTransfer == MediaFormat.COLOR_TRANSFER_HLG) frame else encodeSdrHold(frame)
        }
      } finally {
        retriever.release()
      }
    } catch (failure: Exception) {
      checkCancelled()
      Log.w("NativeExport", "Could not decode the last video frame", failure)
      null
    }
    return bitmap?.let(::saveImage)
  }

  private fun encodeSdrHold(frame: Bitmap): Bitmap? {
    val encoded = if (frame.isMutable && frame.config == Bitmap.Config.ARGB_8888) frame else {
      try {
        frame.copy(Bitmap.Config.ARGB_8888, true) ?: return null
      } finally {
        frame.recycle()
      }
    }
    try {
      val row = IntArray(encoded.width)
      for (y in 0 until encoded.height) {
        checkCancelled()
        encoded.getPixels(row, 0, row.size, 0, y, row.size, 1)
        for (x in row.indices) row[x] = EofFrameColor.asSrgb(row[x])
        encoded.setPixels(row, 0, row.size, 0, y, row.size, 1)
      }
      return encoded
    } catch (failure: Exception) {
      encoded.recycle()
      throw failure
    }
  }

  private fun limitAudio(segment: Segment): Segment? = probe(segment.uri).let {
    TimeMap.limitAudio(segment, it.audioDuration, it.videoDuration)
  }

  private fun item(uri: String, startUs: Long, endUs: Long): EditedMediaItem.Builder {
    val clip = MediaItem.ClippingConfiguration.Builder()
      .setStartPositionUs(startUs)
      .setEndPositionUs(endUs)
      .build()
    return EditedMediaItem.Builder(
      MediaItem.Builder().setUri(uri).setClippingConfiguration(clip).build()
    )
  }

  private fun videoItem(segment: Segment, range: TimeMap.VideoRange): EditedMediaItem {
    val effects = mutableListOf<Effect>()
    if (segment.speed != 1.0) effects.add(SpeedChangeEffect(segment.speed.toFloat()))
    val sourceFps = probe(segment.uri).frameRate
    // The look-ahead frame drop effect can discard the last frame even at the target rate.
    if (sourceFps == null || sourceFps * segment.speed > plan.output.fps) {
      effects.add(FrameDropEffect.createDefaultFrameDropEffect(plan.output.fps.toFloat()))
    }
    return item(segment.uri, range.sourceInUs, range.sourceOutUs)
      .setRemoveAudio(true).setEffects(Effects(emptyList(), effects)).build()
  }

  private fun audioItem(segment: Segment): EditedMediaItem {
    val (startUs, endUs) = TimeMap.sourceRangeUs(segment)
    return item(segment.uri, startUs, endUs)
      .setRemoveVideo(true)
      .setEffects(Effects(listOf(stereo(segment.gain), resample(segment.speed)), emptyList()))
      .build()
  }

  private fun stereo(gain: Float) = ChannelMixingAudioProcessor().apply {
    for (channels in 1..6) {
      val matrix = if (channels <= 2) ChannelMixingMatrix.createForConstantGain(channels, 2)
      else ChannelMixingMatrix.createForConstantPower(channels, 2)
      putChannelMixingMatrix(matrix.scaleBy(gain))
    }
  }

  private fun resample(speed: Double = 1.0) = SonicAudioProcessor().apply {
    setSpeed(speed.toFloat())
    setOutputSampleRateHz(48000)
  }
}
