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
import androidx.media3.common.OverlaySettings
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.util.Size
import androidx.media3.common.audio.ChannelMixingAudioProcessor
import androidx.media3.common.audio.ChannelMixingMatrix
import androidx.media3.common.audio.SonicAudioProcessor
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.FrameDropEffect
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import androidx.media3.effect.OverlayEffect
import androidx.media3.effect.Presentation
import androidx.media3.effect.SingleColorLut
import androidx.media3.effect.SpeedChangeEffect
import androidx.media3.effect.StaticOverlaySettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import java.io.File

// A SingleColorLut owns the GL texture it uploads, so every shader program gets its own instance. Its program binds
// the table on texture unit 1 and leaves unit 1 active; in a multi-layer export the layers share one GL context, so
// the program is wrapped to put unit 0 back (see TextureUnitRestoringProgram).
@UnstableApi
private class LookEffect(private val table: Bitmap) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    TextureUnitRestoringProgram(SingleColorLut.createFromBitmap(table).toGlShaderProgram(context, useHdr))
}

@UnstableApi
internal class MediaComposition(
  private val context: Context,
  private val plan: RenderPlan,
  private val checkCancelled: () -> Unit,
  // Realtime preview only (CompositionPlayer). False keeps the export and renderFrame composition unchanged.
  private val forPreview: Boolean = false
) {
  private data class Tracks(
    val video: Boolean, val audio: Boolean, val frameRate: Double?,
    val videoDuration: Double?, val audioDuration: Double?, val videoStartUs: Long,
    val videoEndUs: Long, val videoHdr: Boolean
  )
  // What one video segment plays. `range` is null when it plays nothing, which includes a freeze that
  // covers all of it.
  private class VideoPart(val segment: Segment, val range: TimeMap.VideoRange?, val freeze: FreezeMath.Timing?)
  // The frozen frame as two PNGs: `frame` has the video's own values, for HoldFrameEffect, and `still`
  // is encoded for an image item.
  private class HeldFrame(val frame: File, val still: File, val times: FreezeFrameDecoder.Times)

  private data class HeldWindow(val window: LongRange, val current: Segment, val previous: Segment, val at: Double)

  // One video sequence being built. Layer 0 fills its gaps with the plan background (Color). A layer above it
  // (Transparent) leaves them as gaps and records them, so its coverage is everything else.
  private class LayerSequence(private val builder: EditedMediaItemSequence.Builder, val backdrop: LayerBackdrop) {
    val gapsUs = mutableListOf<LongRange>()
    fun addItem(item: EditedMediaItem) { builder.addItem(item) }
    fun addGap(durationUs: Long) { builder.addGap(durationUs) }
    fun build(): EditedMediaItemSequence = builder.build()
  }

  // layer.multi (SPEC 7.3): only a plan with layers above layer 0 uses the clock layout. Single-layer plans never do.
  private val multiLayer = plan.overlays.isNotEmpty()
  // fx.blend (SPEC 7.3): only a plan whose upper layers carry a blend mode uses the atlas and the post-compositor pass.
  private val blendsLayers = plan.overlays.any { layer -> layer.any { it.blend != null } }

  private val heldWindows = plan.video.mapIndexedNotNull { index, segment ->
    if (segment.transitionIn?.type != "fade") return@mapIndexedNotNull null
    val window = TransitionMath.windowUs(segment, plan.output.duration) ?: return@mapIndexedNotNull null
    val prior = TransitionMath.prior(plan.video, index) as? TransitionMath.Prior.Held
      ?: return@mapIndexedNotNull null
    HeldWindow(window, segment, plan.video[prior.index], prior.at)
  }
  private var compositedStarts: Set<Double> = emptySet()
  // The Prior picture of each motion window in the export, by the start of its segment. Null is the
  // plan background. Filled by build(), so renderFrame never adds TransitionMotionEffect.
  private var motionPriors: Map<Double, File?> = emptyMap()
  // The motion windows of the export with their segments, in timeline order.
  private var motionWindows: List<Pair<Segment, LongRange>> = emptyList()
  // A carrier for a motion window's background when the plan background is black, which needs no image.
  private val motionGap by lazy {
    saveImage(gapPlaceholder()) ?: throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write a transition frame")
  }

  private val tracks = mutableMapOf<String, Tracks>()
  private val images = mutableListOf<File>()
  private val openingFrameTime = OpeningFrameTime()
  // Only a carrier for gapEffects(), which paints the plan background. Null means a plain black gap.
  private val background by lazy {
    if (plan.output.background == Color.BLACK) null else saveImage(gapPlaceholder())
  }

  fun releaseImages() {
    images.forEach { file ->
      if (!ExportTempImages.release(file)) Log.w("NativeExport", "Could not delete ${file.name}")
    }
    images.clear()
  }

  fun checkInputs() {
    (plan.video + plan.overlays.flatten()).forEach { requireTrack(it.uri, probe(it.uri).video) }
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
      val transfer = video?.let { runCatching { it.getInteger(MediaFormat.KEY_COLOR_TRANSFER) }.getOrNull() }
      val hdr = transfer == MediaFormat.COLOR_TRANSFER_ST2084 || transfer == MediaFormat.COLOR_TRANSFER_HLG ||
        video?.getString(MediaFormat.KEY_MIME) == "video/dolby-vision"
      Tracks(video != null, audio != null, frameRate, videoDuration, duration(audio), videoStartUs, videoEndUs, hdr)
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
    val parts = plannedVideo.map(::videoPart)
    if (parts.all { it.range == null && it.freeze == null }) {
      throw ExportFailure("E_INPUT_UNREADABLE", "No readable video range inside the output timeline")
    }
    val held = heldSequence()
    motionPriors = motionPriors()
    motionWindows = plan.video.filter { motionPriors.containsKey(it.start) }.mapNotNull { segment ->
      TransitionMath.windowUs(segment, plan.output.duration)?.let { segment to it }
    }
    // With the clock layout the clock carries the forced audio track.
    val video = LayerSequence(
      EditedMediaItemSequence.Builder().experimentalSetForceVideoTrack(true)
        .apply { if (!multiLayer) experimentalSetForceAudioTrack(true) },
      LayerBackdrop.Color
    )
    appendLayer(video, plannedVideo, parts)
    var blendEffects = emptyList<Effect>()
    val settings = if (multiLayer) {
      // Bottom first; layers that show nothing inside the output are left out.
      val overlays = overlaySequences()
      sequences.add(clockSequence())
      overlays.asReversed().forEach { sequences.add(it.first) }
      sequences.add(video.build())
      if (held != null) sequences.add(held.first)
      val layered = layerSettings(overlays.map { it.second }, held?.second, held != null)
      if (blendsLayers && overlays.isNotEmpty()) {
        val atlas = BlendMath.atlas(overlays.size + 1, plan.output.width, plan.output.height)
        blendEffects = listOf(BlendCompositeEffect(atlas, overlays.map { it.third }, plan.output.width, plan.output.height))
        atlasSettings(layered, atlas, LayerMath.inputs(overlays.size, held != null))
      } else layered
    } else {
      sequences.add(video.build())
      if (held != null) sequences.add(held.first)
      held?.let { baseSettings(it.second) }
    }

    for (layer in plan.audio) {
      val segments = TimeMap.layer(
        layer.mapNotNull { TimeMap.clipAudio(it, plan.output.duration) }
          .filter { it.gain > 0f && probe(it.uri).audio },
        ::limitAudio
      )
      if (segments.isEmpty()) continue
      val audio = EditedMediaItemSequence.Builder().experimentalSetForceAudioTrack(true)
      val effects = audioFx(segments)
      var index = 0
      val audioEndUs = appendSegments(audio, segments) { audioItem(it, effects[index++]) }
      // CompositionPlayer 1.8.0 throws an NPE in AudioGraphInputAudioSink.playToEndOfStream when a seek lands past
      // the end of a sequence that has not queued any audio yet, so the preview pads it with silence to the end.
      val outputEndUs = TimeMap.us(plan.output.duration)
      if (forPreview && audioEndUs < outputEndUs) audio.addGap(outputEndUs - audioEndUs)
      sequences.add(audio.build())
    }

    val effects = blendEffects + presentation() + titleEffects(plan.texts, plan.stickers)
    return Composition.Builder(sequences)
      .setEffects(Effects(listOf(stereo(1f), resample()), effects))
      .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL)
      .apply { if (settings != null) setVideoCompositorSettings(settings) }
      .build()
  }

  // The items of one video layer, from 0 to the output duration. `planned` are its segments clipped to the output.
  private fun appendLayer(sequence: LayerSequence, planned: List<Segment>, parts: List<VideoPart>) {
    var videoEnd = 0L
    parts.forEachIndexed { index, part ->
      checkCancelled()
      val segment = part.segment
      val range = part.range
      val nextStart = planned.getOrNull(index + 1)?.start
      if (part.freeze != null) {
        videoEnd = appendFrozen(sequence, segment, range, part.freeze, nextStart, videoEnd)
      } else if (range != null) {
        appendBackground(sequence, videoEnd, range.startUs)
        sequence.addItem(videoItem(segment, range, backdrop = sequence.backdrop))
        videoEnd = appendEofHold(sequence, segment, range, nextStart)
      }
    }
    appendBackground(sequence, videoEnd, TimeMap.us(plan.output.duration))
  }

  // Layers 1..k, bottom first, each with the [start, end) intervals where it has an item and those intervals split by
  // segment with the segment's blend mode (fx.blend). A layer with none is left out.
  private fun overlaySequences(): List<Triple<EditedMediaItemSequence, List<LongRange>, List<BlendMath.Span>>> {
    val endUs = TimeMap.us(plan.output.duration)
    return plan.overlays.mapNotNull { layer ->
      checkCancelled()
      val planned = layer.mapNotNull { TimeMap.clipAudio(it, plan.output.duration) }
      val sequence = LayerSequence(
        EditedMediaItemSequence.Builder().experimentalSetForceVideoTrack(true), LayerBackdrop.Transparent
      )
      appendLayer(sequence, planned, planned.map(::videoPart))
      val coverage = mutableListOf<LongRange>()
      var fromUs = 0L
      for (gap in sequence.gapsUs) {
        if (gap.first > fromUs) coverage.add(fromUs until gap.first)
        fromUs = maxOf(fromUs, gap.last + 1)
      }
      if (endUs > fromUs) coverage.add(fromUs until endUs)
      // A segment's items run from its start to the next segment's start at most, so these bounds split the coverage.
      val spans = planned.flatMapIndexed { index, segment ->
        val startUs = TimeMap.us(segment.start)
        val nextUs = planned.getOrNull(index + 1)?.let { TimeMap.us(it.start) } ?: endUs
        coverage.mapNotNull { range ->
          val from = maxOf(range.first, startUs)
          val to = minOf(range.last + 1, nextUs)
          if (from < to) BlendMath.Span(from, to, segment.blend) else null
        }
      }
      if (coverage.isEmpty()) null else Triple(sequence.build(), coverage, spans)
    }
  }

  // Input 0 of the clock layout: one transparent 1x1 still over the whole output at the output frame rate. As the
  // primary input it sets the output frame times, whatever gaps the layers have.
  private fun clockSequence(): EditedMediaItemSequence {
    val clear = saveImage(Bitmap.createBitmap(intArrayOf(Color.TRANSPARENT), 1, 1, Bitmap.Config.ARGB_8888))
      ?: throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write the layer clock frame")
    val sequence = EditedMediaItemSequence.Builder()
      .experimentalSetForceVideoTrack(true)
      .experimentalSetForceAudioTrack(true)
    sequence.addItem(imageItem(clear, TimeMap.us(plan.output.duration), plan.output.fps))
    return sequence.build()
  }

  private fun baseSettings(main: (Long) -> OverlaySettings) = object : VideoCompositorSettings {
    private val opaque = StaticOverlaySettings.Builder().build()

    override fun getOutputSize(inputSizes: List<Size>): Size = Size(plan.output.width, plan.output.height)

    override fun getOverlaySettings(inputId: Int, presentationTimeUs: Long): OverlaySettings =
      if (inputId != 0) opaque else main(presentationTimeUs)
  }

  // The clock layout of SPEC 7.3. Media3 draws a lower input index above a higher one; each layer frame is shown only
  // when its own time is inside that layer's coverage.
  private fun layerSettings(
    coverage: List<List<LongRange>>, main: ((Long) -> OverlaySettings)?, hasHeld: Boolean
  ): VideoCompositorSettings {
    val inputs = LayerMath.inputs(coverage.size, hasHeld)
    val layers = inputs.overlays.zip(coverage).toMap()
    return object : VideoCompositorSettings {
      private val opaque = StaticOverlaySettings.Builder().build()
      private val hidden = StaticOverlaySettings.Builder().setAlphaScale(0f).build()

      override fun getOutputSize(inputSizes: List<Size>): Size = Size(plan.output.width, plan.output.height)

      override fun getOverlaySettings(inputId: Int, presentationTimeUs: Long): OverlaySettings {
        if (inputId == inputs.clock) return hidden
        if (inputId == inputs.main) return main?.invoke(presentationTimeUs) ?: opaque
        val layer = layers[inputId] ?: return opaque
        return if (LayerMath.alphaScale(layer, presentationTimeUs) > 0f) opaque else hidden
      }
    }
  }

  // fx.blend (SPEC 7.3): [layered] on an atlas-sized output, each input moved to its tile. Layer n is tile n; layer 0, the
  // held pictures under it and the clock share tile 0. Alpha scales are those of [layered].
  private fun atlasSettings(
    layered: VideoCompositorSettings, atlas: BlendMath.Atlas, inputs: LayerMath.Inputs
  ): VideoCompositorSettings {
    val tiles = inputs.overlays.mapIndexed { index, inputId -> inputId to atlas.tiles[index + 1] }.toMap()
    return object : VideoCompositorSettings {
      override fun getOutputSize(inputSizes: List<Size>): Size = Size(atlas.width, atlas.height)

      override fun getOverlaySettings(inputId: Int, presentationTimeUs: Long): OverlaySettings {
        val tile = tiles[inputId] ?: atlas.tiles[0]
        return StaticOverlaySettings.Builder()
          .setAlphaScale(layered.getOverlaySettings(inputId, presentationTimeUs).alphaScale)
          .setBackgroundFrameAnchor(tile.anchorX, tile.anchorY)
          .build()
      }
    }
  }

  // The held pictures of the fade windows, and the overlay settings of the main (layer 0) input over them.
  private fun heldSequence(): Pair<EditedMediaItemSequence, (Long) -> OverlaySettings>? {
    if (heldWindows.isEmpty()) return null
    val sequence = EditedMediaItemSequence.Builder().experimentalSetForceVideoTrack(true)
    val visible = mutableListOf<HeldWindow>()
    var endUs = 0L
    for (held in heldWindows) {
      checkCancelled()
      val picture = transitionBitmap(held.previous) ?: continue
      val file = saveImage(picture) ?: throw FreezeFrameDecoder.unreadable(held.previous.uri)
      val startUs = held.window.first
      if (startUs > endUs) sequence.addGap(startUs - endUs)
      endUs = held.window.last + 1
      val duration = endUs - startUs
      val fps = maxOf(plan.output.fps, ((duration + 999_999) / duration).toInt())
      sequence.addItem(imageItem(file, duration, fps, pictureEffects(held.previous, held.at, applyFade = false)))
      visible.add(held)
    }
    if (visible.isEmpty()) return null
    val remaining = TimeMap.us(plan.output.duration) - endUs
    if (remaining > 0) sequence.addGap(remaining)
    compositedStarts = visible.mapTo(mutableSetOf()) { it.current.start }
    val opaque = StaticOverlaySettings.Builder().build()
    val main = { presentationTimeUs: Long ->
      val timeUs = openingFrameTime.originalUs(presentationTimeUs)
      val match = visible.binarySearchBy(timeUs) { it.window.first }
      val index = if (match >= 0) match else -match - 2
      val held = visible.getOrNull(index)
      if (held == null || timeUs !in held.window) opaque else {
        val p = TransitionMath.frameProgress(held.current, presentationTimeUs, openingFrameTime)
        StaticOverlaySettings.Builder().setAlphaScale(p.toFloat()).build()
      }
    }
    return sequence.build() to main
  }

  // One window at a time: each Prior is drawn, written and recycled before the next.
  private fun motionPriors(): Map<Double, File?> {
    val priors = mutableMapOf<Double, File?>()
    plan.video.forEachIndexed { index, segment ->
      val type = segment.transitionIn?.type ?: return@forEachIndexed
      if (!TransitionMotionMath.isMotion(type) || TransitionMath.windowUs(segment, plan.output.duration) == null) {
        return@forEachIndexed
      }
      checkCancelled()
      val prior = TransitionMath.prior(plan.video, index) as? TransitionMath.Prior.Held
      priors[segment.start] = prior?.let { priorImage(plan.video[it.index], it.at) }
    }
    return priors
  }

  // A's held frame with A's look and geometry, keys pinned at A.end, over the background at the output
  // size, as the same still pass renderFrame uses. Null when A's source had not started (M4).
  private fun priorImage(previous: Segment, at: Double): File? {
    val picture = transitionBitmap(previous) ?: return null
    val rendered = try {
      TransitionPriorPicture.render(context, picture, pictureEffects(previous, at, applyFade = false), checkCancelled)
    } catch (failure: Exception) {
      checkCancelled()
      throw failure
    } finally {
      picture.recycle()
    }
    return saveImage(rendered) ?: throw FreezeFrameDecoder.unreadable(previous.uri)
  }

  private fun transitionBitmap(segment: Segment): Bitmap? {
    val input = probe(segment.uri)
    requireTrack(segment.uri, input.video)
    val sourceUs = TransitionMath.heldSourceUs(segment)
    if (sourceUs < input.videoStartUs) return null
    val range = FreezeMath.sourceRange(sourceUs, input.videoStartUs, input.videoEndUs)
      ?: throw FreezeFrameDecoder.unreadable(segment.uri)
    // The SDR decoder supplies an exact held sample. HDR uses the existing EOF retriever path.
    val bitmap = if (input.videoHdr) {
      lastFrameBitmap(segment.uri, TimeMap.VideoRange(input.videoStartUs, range.endUs, 0, 1))
    } else {
      val decoded = FreezeFrameDecoder.decode(context, segment.uri, range.startUs, LongRange.EMPTY, checkCancelled)
      encodeSdrHold(decoded.bitmap)
    }
    return bitmap ?: throw FreezeFrameDecoder.unreadable(segment.uri)
  }

  private fun videoPart(segment: Segment): VideoPart {
    val freeze = FreezeMath.timing(segment, plan.output.duration)
    val input = probe(segment.uri)
    return VideoPart(segment, FreezeMath.playedRange(segment, freeze, input.videoStartUs, input.videoEndUs), freeze)
  }

  // Holds the last frame of a source that ends before its segment does, as an image item after the
  // segment's video item. Returns where the sequence then ends.
  private fun appendEofHold(
    sequence: LayerSequence, segment: Segment, range: TimeMap.VideoRange, nextStart: Double?,
    fallback: File? = null
  ): Long {
    val hold = TimeMap.eofHoldRange(segment, range, nextStart, plan.output.duration) ?: return range.endUs
    val end = hold.last + 1
    val image = lastFrameBitmap(segment.uri, range)?.let(::saveImage) ?: fallback
    // An overlay layer has a transparent backdrop, so a background stand-in would silently drop the
    // layer for the hold. Fail instead (D19).
    if (image == null && sequence.backdrop == LayerBackdrop.Transparent) {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read the held overlay frame from ${segment.uri}")
    }
    // The hold is a separate image item, so it gets the segment's look and its geometry pass with its
    // own layout. The look sees the frame after the color correction in lastFrame.
    if (image != null) {
      sequence.addItem(imageItem(
        image, end - range.endUs, plan.output.fps, pictureEffects(segment, backdrop = sequence.backdrop)
      ))
    } else appendBackground(sequence, range.endUs, end)
    return end
  }

  // Appends a frozen segment and returns where the sequence then ends.
  //
  // A segment that plays into its freeze keeps the video item it would have without one, and
  // HoldFrameEffect replaces the frames from the hold on, adding some where none arrive. Clipping the
  // item at the freeze instead loses frames: Media3 ends a clip at the first sample, in decode order,
  // that reaches the clip's end, and frames presented earlier can follow that one.
  private fun appendFrozen(
    sequence: LayerSequence, segment: Segment, range: TimeMap.VideoRange?,
    freeze: FreezeMath.Timing, nextStart: Double?, videoEnd: Long
  ): Long {
    val clip = range?.let { it.sourceInUs until it.sourceOutUs } ?: LongRange.EMPTY
    // Without a held frame the source had not started at the frozen instant, so any frame the segment
    // could play is a later one. All of it stays background, which whatever comes next fills in.
    val held = heldFrame(segment.uri, freeze, clip) ?: return videoEnd
    val firstUs = held.times.firstClipUs
    if (range == null || firstUs == null) {
      val from = minOf(range?.startUs ?: freeze.holdStartUs, freeze.holdStartUs)
      return appendStill(sequence, segment, held, from, freeze.holdEndUs, videoEnd)
    }
    if (freeze.holdStartUs >= range.endUs) {
      // The video is over when the freeze begins, so what it holds is what is already on screen.
      appendBackground(sequence, videoEnd, range.startUs)
      sequence.addItem(videoItem(segment, range, backdrop = sequence.backdrop))
      val end = appendEofHold(sequence, segment, range, nextStart, held.still)
      return appendStill(sequence, segment, held, freeze.holdStartUs, freeze.holdEndUs, end)
    }
    val clock = FreezeMath.ItemClock(maxOf(videoEnd, range.startUs), range.sourceInUs, firstUs, segment.speed)
    val nextPtsUs = held.times.nextUs?.let(clock::ptsUs)
    val heldPtsUs = clock.ptsUs(held.times.heldUs)
    val switchUs = FreezeMath.switchUs(freeze.holdStartUs, heldPtsUs, nextPtsUs)
    // The item plays even if its first frame is already at or past the switch, as can happen at a low or
    // variable frame rate: that frame can still land before the hold in the output, and a still in the
    // item's place would add frames there. HoldFrameEffect shows the held picture instead, except in
    // place of a file's first frame that precedes the held one in the source.
    // Frames it adds stay inside this item: an image item covers any rest of the hold.
    val slots = FreezeMath.HoldSlots(freeze.holdStartUs, minOf(range.endUs, freeze.holdEndUs), plan.output.fps)
    // With nothing before it in the sequence, the item's first frame is the one the muxer moves to 0. With the clock
    // layout the clock's frame is the first one, so nothing moves.
    val startsFile = videoEnd == 0L && range.startUs == 0L && !multiLayer
    val opening = openingFrameTime.takeIf { startsFile }
    val hold = HoldFrameEffect(held.frame, switchUs, slots, opening, firstUs < held.times.heldUs, heldPtsUs)
    appendBackground(sequence, videoEnd, range.startUs)
    sequence.addItem(videoItem(segment, range, hold, sequence.backdrop))
    if (range.endUs >= freeze.holdEndUs) return range.endUs
    // The source ran out inside the hold. Timed like an EOF hold, so a rounding sliver adds no frame.
    sequence.addItem(imageItem(
      held.still, freeze.holdEndUs - range.endUs, plan.output.fps, pictureEffects(segment, backdrop = sequence.backdrop)
    ))
    return freeze.holdEndUs
  }

  // The held frame as an image item over [fromUs, endUs), or what is left of that after `videoEnd`.
  private fun appendStill(
    sequence: LayerSequence, segment: Segment, held: HeldFrame,
    fromUs: Long, endUs: Long, videoEnd: Long
  ): Long {
    val startUs = maxOf(videoEnd, fromUs)
    val durationUs = endUs - startUs
    if (durationUs <= 0) return videoEnd
    appendBackground(sequence, videoEnd, startUs)
    // A hold shorter than one output frame still needs a frame of its own.
    val fps = maxOf(plan.output.fps, ((durationUs + 999_999) / durationUs).toInt())
    sequence.addItem(imageItem(held.still, durationUs, fps, pictureEffects(segment, backdrop = sequence.backdrop)))
    return endUs
  }

  // Null when the source had not started at the frozen instant. Any other failure fails the export: a
  // requested freeze never degrades to background. The PNGs are released with the other export images.
  private fun heldFrame(uri: String, freeze: FreezeMath.Timing, clip: LongRange): HeldFrame? {
    val input = probe(uri)
    if (freeze.sourceUs < input.videoStartUs) return null
    val source = FreezeMath.sourceRange(freeze.sourceUs, input.videoStartUs, input.videoEndUs)
      ?: throw FreezeFrameDecoder.unreadable(uri)
    val decoded = FreezeFrameDecoder.decode(context, uri, source.startUs, clip, checkCancelled)
    val held = try {
      // Written before encodeSdrHold, which changes the pixels in place.
      val frame = writeImage(decoded.bitmap)
      checkCancelled()
      val still = encodeSdrHold(decoded.bitmap)?.let(::saveImage)
      if (frame != null && still != null) HeldFrame(frame, still, decoded.times) else null
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: Exception) {
      checkCancelled()
      throw FreezeFrameDecoder.unreadable(uri, failure)
    } catch (failure: OutOfMemoryError) {
      checkCancelled()
      throw FreezeFrameDecoder.unreadable(uri, failure)
    } finally {
      if (!decoded.bitmap.isRecycled) decoded.bitmap.recycle()
    }
    checkCancelled()
    return held ?: throw FreezeFrameDecoder.unreadable(uri)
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

  // Background over [startUs, endUs). Inside a motion window the background is B's frame, so that part
  // is an item of its own that carries B's transition, as renderFrame draws it.
  private fun appendBackground(sequence: LayerSequence, startUs: Long, endUs: Long) {
    if (sequence.backdrop != LayerBackdrop.Color) {
      // A layer above layer 0 is transparent where it has no item.
      if (endUs > startUs) {
        sequence.addGap(endUs - startUs)
        sequence.gapsUs.add(startUs until endUs)
      }
      return
    }
    var fromUs = startUs
    for ((segment, window) in motionWindows) {
      val from = maxOf(fromUs, window.first)
      val to = minOf(endUs, window.last + 1)
      if (from >= to) continue
      appendBackground(sequence, from - fromUs)
      val durationUs = to - from
      val fps = maxOf(plan.output.fps, ((durationUs + 999_999) / durationUs).toInt())
      val image = background ?: motionGap
      sequence.addItem(imageItem(image, durationUs, fps, gapEffects() + motionEffects(segment)))
      fromUs = to
    }
    appendBackground(sequence, endUs - fromUs)
  }

  private fun appendBackground(sequence: LayerSequence, durationUs: Long) {
    if (durationUs <= 0) return
    // CompositionPlayer 1.8.0 keeps showing the previous item's last frame over a gap, so the preview always
    // draws the background as an image item.
    val image = if (forPreview) background ?: motionGap else background
    if (image == null) sequence.addGap(durationUs)
    else sequence.addItem(imageItem(image, durationUs, 30, gapEffects()))
  }

  private fun gapPlaceholder(): Bitmap =
    Bitmap.createBitmap(intArrayOf(Color.BLACK), 1, 1, Bitmap.Config.ARGB_8888)

  // Zero opacity fills the whole output with the background through the same shader as video padding
  // and opacity blending, so all three produce the same color.
  private fun gapEffects(): List<Effect> = listOf(GeometryEffect(
    null, plan.output.width, plan.output.height, plan.output.background
  ) { 0f })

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
      writeImage(bitmap)
    } finally {
      bitmap.recycle()
    }
  }

  private fun writeImage(bitmap: Bitmap): File? {
    return try {
      val file = ExportTempImages.create(context.cacheDir)
      images.add(file)
      if (file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }) file else null
    } catch (failure: Exception) {
      Log.w("NativeExport", "Could not write export frame", failure)
      null
    }
  }

  private fun lastFrameBitmap(uri: String, range: TimeMap.VideoRange): Bitmap? {
    return try {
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

  private fun clippedItem(uri: String, startUs: Long, endUs: Long): MediaItem {
    val clip = MediaItem.ClippingConfiguration.Builder()
      .setStartPositionUs(startUs)
      .setEndPositionUs(endUs)
      .build()
    return MediaItem.Builder().setUri(uri).setClippingConfiguration(clip).build()
  }

  private fun videoItem(
    segment: Segment, range: TimeMap.VideoRange, hold: Effect? = null, backdrop: LayerBackdrop = LayerBackdrop.Color
  ): EditedMediaItem {
    val effects = mutableListOf<Effect>()
    if (segment.speed != 1.0) effects.add(SpeedChangeEffect(segment.speed.toFloat()))
    val sourceFps = probe(segment.uri).frameRate
    // The look-ahead frame drop effect can discard the last frame even at the target rate.
    if (sourceFps == null || sourceFps * segment.speed > plan.output.fps) {
      effects.add(FrameDropEffect.createDefaultFrameDropEffect(plan.output.fps.toFloat()))
    }
    // After the timing effects, so it switches on output timestamps, and before the look.
    if (hold != null) effects.add(hold)
    // Before geometry, which paints the padding that the look must not touch.
    effects.addAll(pictureEffects(segment, backdrop = backdrop))
    return EditedMediaItem.Builder(clippedItem(segment.uri, range.sourceInUs, range.sourceOutUs))
      .setRemoveAudio(true).setEffects(Effects(emptyList(), effects)).build()
  }

  // One effect, holding one immutable table bitmap, per LUT of this export.
  private val looks: Map<String, Effect> by lazy {
    plan.luts.mapValues { (_, table) ->
      LookEffect(Bitmap.createBitmap(
        LutCodec.media3Pixels(table), LutCodec.DIMENSION, LutCodec.DIMENSION * LutCodec.DIMENSION,
        Bitmap.Config.ARGB_8888
      ))
    }
  }

  private fun look(look: Look?): List<Effect> =
    if (look == null) emptyList() else listOf(looks.getValue(look.lutId))

  // Geometry, opacity and transform share one GL pass per video item (including plain items and EOF holds)
  // that does crop, flip and the contain fit at the exact output size, using the oriented frame size
  // it actually receives. Items with no geom of their own use the same pass with an identity crop.
  // v1 plans keep the Presentation-only path. The composition-level Presentation stays; it is an
  // identity for these fixed-size items and still handles v1 and synthetic gaps.
  // Every item of a multi-layer plan is output-sized, as the compositor needs (SPEC 7.1 N2).
  private val usesPictureLayout = multiLayer || plan.video.any {
    it.geom != null || it.opacity != null || it.transform != null || it.transitionIn != null || it.chroma != null || it.masks != null || it.polyMasks != null || it.blur != null
  }

  private fun pictureEffects(
    segment: Segment, fixedTime: Double? = null, applyFade: Boolean = true, backdrop: LayerBackdrop = LayerBackdrop.Color
  ): List<Effect> {
    // Media3 adds the sequence offset before item effects. SpeedChangeEffect preserves the first
    // timestamp and scales its delta, so both key types use the same clock as the titles.
    val transform = segment.transform?.let { keys ->
      { timestamp: Long -> KeyMath.frameTransform(keys, timestamp, openingFrameTime, fixedTime) }
    }
    if (backdrop != LayerBackdrop.Color) return layerPictureEffects(segment, transform, fixedTime, backdrop)
    val backgroundFade = applyFade && segment.transitionIn?.type == "fade" && segment.start !in compositedStarts
    val geometry = if (usesPictureLayout) listOf(GeometryEffect(
      segment.geom, plan.output.width, plan.output.height, plan.output.background, transform,
      keyed = segment.chroma != null || segment.masks != null || segment.polyMasks != null,
      masks = segment.masks, polyMasks = segment.polyMasks, blur = segment.blur,
      maskTime = { timestamp -> fixedTime ?: openingFrameTime.originalUs(timestamp) / 1_000_000.0 }
    ) { timestamp ->
      val alpha = KeyMath.frameOpacity(segment.opacity, timestamp, openingFrameTime, fixedTime)
      if (backgroundFade) {
        (alpha * TransitionMath.frameProgress(segment, timestamp, openingFrameTime, fixedTime)).toFloat()
      } else alpha
    }) else emptyList()
    // After the full-canvas frame and before the composition-level titles, which neither move nor mix.
    val motion = if (applyFade) motionEffects(segment, fixedTime) else emptyList()
    // The key reads the source color, the look grades the straight despilled color, and geometry resamples
    // the premultiplied result. usesPictureLayout is always true here, so geometry is never empty.
    val chroma = segment.chroma ?: return look(segment.look) + geometry + motion
    return listOf(ChromaKeyEffect(ChromaKeyMath.uniforms(chroma))) + look(segment.look) +
      listOf(ChromaPremultiplyEffect()) + geometry + motion
  }

  // A layer above layer 0 (SPEC 7.3): the same chain as layer 0, ending in a geometry pass over the backdrop, with no
  // transition of its own.
  private fun layerPictureEffects(
    segment: Segment, transform: ((Long) -> TransformState)?, fixedTime: Double?, backdrop: LayerBackdrop
  ): List<Effect> {
    val geometry = GeometryEffect(
      segment.geom, plan.output.width, plan.output.height, plan.output.background, transform,
      keyed = segment.chroma != null,
      opacity = { timestamp -> KeyMath.frameOpacity(segment.opacity, timestamp, openingFrameTime, fixedTime) },
      backdrop = backdrop,
      masks = segment.masks, polyMasks = segment.polyMasks, blur = segment.blur,
      maskTime = { timestamp -> fixedTime ?: openingFrameTime.originalUs(timestamp) / 1_000_000.0 },
      // renderFrame blends in this pass (SPEC 7.3); the export blends in BlendCompositeEffect instead.
      blend = if (backdrop is LayerBackdrop.Picture) segment.blend else null
    )
    val chroma = segment.chroma ?: return look(segment.look) + geometry
    return listOf(ChromaKeyEffect(ChromaKeyMath.uniforms(chroma))) + look(segment.look) +
      listOf(ChromaPremultiplyEffect()) + geometry
  }

  private fun motionEffects(segment: Segment, fixedTime: Double? = null): List<Effect> {
    if (!motionPriors.containsKey(segment.start)) return emptyList()
    val type = segment.transitionIn?.type ?: return emptyList()
    return listOf(TransitionMotionEffect(
      type, plan.output.width, plan.output.height, plan.output.background, motionPriors[segment.start]
    ) { timestamp -> TransitionMath.frameProgress(segment, timestamp, openingFrameTime, fixedTime) })
  }

  private fun presentation(): List<Effect> = listOf(Presentation.createForWidthAndHeight(
    plan.output.width, plan.output.height, Presentation.LAYOUT_SCALE_TO_FIT
  ))

  private fun titleEffects(texts: List<TextLayer>, stickers: List<StickerLayer>): List<Effect> {
    val overlays = texts.filter { TextBox.hasText(it.text) }
      .map { TextBitmapOverlay(it, plan.output, openingFrameTime) } +
      stickers.filter { TextBox.hasText(it.emoji) }
        .map { StickerBitmapOverlay(it, plan.output, openingFrameTime) }
    return overlays.chunked(8).map { OverlayEffect(it) }
  }

  sealed interface FrameSource {
    val effects: List<Effect>

    data class Video(val item: MediaItem, val positionMs: Long, override val effects: List<Effect>) : FrameSource
    data class Image(val bitmap: Bitmap, override val effects: List<Effect>) : FrameSource
    // `type` is the transition: "fade" mixes, a motion type composites by SPEC §4.7.
    data class Blend(val prior: Image, val current: FrameSource, val progress: Double,
                     override val effects: List<Effect>, val type: String = "fade") : FrameSource
    // Layers above layer 0 at one instant (SPEC 7.3). `base` is layer 0 without titles. Each of `layers`, bottom first,
    // gives the source that draws its layer over the picture below it, or null when that layer shows nothing.
    // `effects` are the titles, drawn last.
    data class Stack(val base: FrameSource, val layers: List<(LayerBackdrop.Picture) -> FrameSource?>,
                     override val effects: List<Effect>) : FrameSource
  }

  fun frameAt(time: Double): FrameSource {
    val timestamp = TimeMap.us(time)
    val alwaysVisible = TextWindow(0.0, Double.POSITIVE_INFINITY)
    val titles = titleEffects(
      plan.texts.filter { it.window.contains(timestamp) }.map { it.copy(window = alwaysVisible) },
      plan.stickers.filter { it.window.contains(timestamp) }.map { it.copy(window = alwaysVisible) }
    )
    val layers = plan.overlays.filter { layer -> layer.any { it.start <= time && time < it.end } }
    if (layers.isEmpty()) return baseFrame(time, timestamp, titles)
    val passes = layers.map { layer ->
      { below: LayerBackdrop.Picture -> layerPicture(time, timestamp, emptyList(), true, layer, below) }
    }
    return FrameSource.Stack(baseFrame(time, timestamp, emptyList()), passes, titles)
  }

  // Layer 0 at `time`, as BASE renders it.
  private fun baseFrame(time: Double, timestamp: Long, titles: List<Effect>): FrameSource {
    val motion = plan.video.indices.firstOrNull { index ->
      val segment = plan.video[index]
      segment.transitionIn?.let { TransitionMotionMath.isMotion(it.type) } == true &&
        segment.start <= time && time < segment.end &&
        TransitionMath.frameProgress(segment, timestamp, openingFrameTime, time) < 1.0
    }
    if (motion != null) {
      val segment = plan.video[motion]
      val held = TransitionMath.prior(plan.video, motion) as? TransitionMath.Prior.Held
      val previous = held?.let { plan.video[it.index] }
      val picture = previous?.let(::transitionBitmap)
      // A background Prior is the plan background drawn by the same pass as a gap.
      val prior = if (previous != null && picture != null) {
        FrameSource.Image(picture, pictureEffects(previous, checkNotNull(held).at, applyFade = false))
      } else FrameSource.Image(gapPlaceholder(), gapEffects())
      try {
        val current = framePicture(time, timestamp, emptyList(), applyFade = false)
        return FrameSource.Blend(prior, current,
          TransitionMath.frameProgress(segment, timestamp, openingFrameTime, time), titles,
          checkNotNull(segment.transitionIn).type)
      } catch (failure: Throwable) {
        prior.bitmap.recycle()
        throw failure
      }
    }
    val held = heldWindows.firstOrNull { it.current.start <= time && time < it.current.end &&
      TransitionMath.frameProgress(it.current, timestamp, openingFrameTime, time) < 1.0 }
    if (held != null) {
      val prior = transitionBitmap(held.previous)
      if (prior != null) {
        try {
          val priorSource = FrameSource.Image(prior, pictureEffects(held.previous, held.at, applyFade = false))
          val current = framePicture(time, timestamp, emptyList(), applyFade = false)
          return FrameSource.Blend(priorSource, current,
            TransitionMath.frameProgress(held.current, timestamp, openingFrameTime, time), titles)
        } catch (failure: Throwable) {
          prior.recycle()
          throw failure
        }
      }
    }
    return framePicture(time, timestamp, titles)
  }

  private fun framePicture(time: Double, timestamp: Long, titles: List<Effect>,
                           applyFade: Boolean = true): FrameSource =
    layerPicture(time, timestamp, titles, applyFade, plan.video, LayerBackdrop.Color)
      ?: FrameSource.Image(gapPlaceholder(), gapEffects() + titles)

  // One layer's picture at `time`, or null when that layer shows its background there.
  private fun layerPicture(time: Double, timestamp: Long, titles: List<Effect>, applyFade: Boolean,
                           layer: List<Segment>, backdrop: LayerBackdrop): FrameSource? {
    val outputEffects = presentation() + titles
    val source = layer.firstOrNull { it.start <= time && time < it.end }
    val segment = source?.let { TimeMap.clipAudio(it, plan.output.duration) }
    if (segment != null) {
      val input = probe(segment.uri)
      requireTrack(segment.uri, input.video)
      // As in build(): a source that had not started at the frozen instant leaves the whole segment
      // background, and from the hold on the segment shows the held frame. A hold that covers the
      // segment reads no range, so one past the end of the source holds its last frame.
      val part = videoPart(segment)
      val range = part.range
      val freeze = part.freeze
      if (freeze != null && freeze.sourceUs >= input.videoStartUs && timestamp >= freeze.holdStartUs) {
        val held = FreezeMath.sourceRange(freeze.sourceUs, input.videoStartUs, input.videoEndUs)
          ?: throw FreezeFrameDecoder.unreadable(segment.uri)
        val clip = range?.let { it.sourceInUs until it.sourceOutUs } ?: LongRange.EMPTY
        val decoded = FreezeFrameDecoder.decode(context, segment.uri, held.startUs, clip, checkCancelled)
        val frame = encodeSdrHold(decoded.bitmap) ?: throw FreezeFrameDecoder.unreadable(segment.uri)
        return FrameSource.Image(frame, pictureEffects(segment, time, applyFade, backdrop) + outputEffects)
      }
      if (range != null && timestamp >= range.startUs && (freeze == null || freeze.sourceUs >= input.videoStartUs)) {
        val effects = pictureEffects(segment, time, applyFade, backdrop) + outputEffects
        if (timestamp < range.endUs) {
          val delta = ((timestamp - range.startUs) * segment.speed).toLong()
          val positionMs = delta.coerceAtMost(range.sourceOutUs - range.sourceInUs - 1) / 1_000
          return FrameSource.Video(clippedItem(segment.uri, range.sourceInUs, range.sourceOutUs), positionMs, effects)
        }
        if (TimeMap.eofHoldRange(segment, range, null, plan.output.duration)?.contains(timestamp) == true) {
          val frame = lastFrameBitmap(segment.uri, range)
            ?: throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read the held frame from ${segment.uri}")
          return FrameSource.Image(frame, effects)
        }
      }
    }
    return null
  }

  // One AudioFxProcessor per segment with `eq`, `fade`, `duck` or `pan`, null for the others. Contiguous segments with the same EQ
  // share one EQ state, which only the first of them resets (SPEC 4.4).
  private fun audioFx(segments: List<Segment>): List<AudioFxProcessor?> {
    var run = AudioFxRun()
    var previous: Segment? = null
    return segments.map { segment ->
      val continues = AudioFxMath.continuesRun(previous, segment)
      if (!continues) run = AudioFxRun()
      previous = segment
      if (!AudioFxMath.needsProcessor(segment)) null
      else AudioFxProcessor(segment, run, startsRun = !continues)
    }
  }

  private fun audioItem(segment: Segment, fx: AudioFxProcessor? = null): EditedMediaItem {
    val (startUs, endUs) = TimeMap.sourceRangeUs(segment)
    val processors = listOf(stereo(segment.gain), resample(segment.speed)) + listOfNotNull(fx)
    return EditedMediaItem.Builder(clippedItem(segment.uri, startUs, endUs))
      .setRemoveVideo(true)
      .setEffects(Effects(processors, emptyList()))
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
