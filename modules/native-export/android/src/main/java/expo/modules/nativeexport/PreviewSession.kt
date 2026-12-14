package expo.modules.nativeexport

import android.content.Context
import android.media.MediaExtractor
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import android.view.SurfaceView
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoCompositorSettings
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.MultipleInputVideoGraph
import androidx.media3.transformer.Composition
import androidx.media3.transformer.CompositionPlayer
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import expo.modules.kotlin.Promise
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicInteger

// Realtime GPU preview (SPEC realtime-gpu-preview-3a sections 6 and 9). Every player operation runs on
// the main thread. A build (plan parse + MediaComposition) runs on its own HandlerThread and comes back
// to main, where PreviewSessionMath.reducePhase decides what to keep. One generation = one
// CompositionPlayer: setComposition is called once per player, never again.

internal typealias PreviewEventSink = (sessionId: String, generation: Int, type: String, extra: Map<String, Any>) -> Unit

@UnstableApi
internal class PreviewSessionManager(private val context: Context, private val emit: PreviewEventSink) {
  private val main = Handler(Looper.getMainLooper())
  private val buildThread = HandlerThread("NativePreviewBuild").apply { start() }
  private val buildHandler = Handler(buildThread.looper)
  // Written on main; read under `lifecycle` by export / renderReverse (markReleasedForExport).
  @Volatile private var session: PreviewSession? = null
  private val views = mutableListOf<WeakReference<NativePreviewView>>()
  // Main owns load admission and release, including these per-session generation floors.
  private val releasedMaxGeneration = mutableMapOf<String, Int>()
  internal var liveBuilds = 0
  internal var livePlayers = 0

  // --- bridge entry points (main thread) ---

  fun load(sessionId: String, generation: Int, json: String, startSec: Double, promise: Promise) {
    if (generation <= (releasedMaxGeneration[sessionId] ?: 0)) {
      promise.reject(PreviewSessionMath.CANCELLED, "Preview session released", null)
      return
    }
    session?.takeIf { it.id != sessionId }?.let { releaseSession() }
    val target = session ?: PreviewSession(sessionId, context, this, main, buildHandler, emit).also {
      session = it
    }
    target.load(generation, json, startSec, promise)
  }

  fun play(sessionId: String, generation: Int, promise: Promise) {
    session?.takeIf { it.id == sessionId }?.play(generation) ?: Unit
    promise.resolve(null)
  }

  fun pause(sessionId: String, generation: Int, promise: Promise) {
    session?.takeIf { it.id == sessionId }?.pause(generation) ?: Unit
    promise.resolve(null)
  }

  fun seek(sessionId: String, generation: Int, timeSec: Double, promise: Promise) {
    val current = session?.takeIf { it.id == sessionId }
    if (current == null) {
      promise.resolve(mapOf("timeSec" to (if (timeSec.isFinite() && timeSec > 0) timeSec else 0.0), "applied" to false))
    } else {
      current.seek(generation, timeSec, promise)
    }
  }

  fun setVolume(sessionId: String, volume: Double) {
    session?.takeIf { it.id == sessionId }?.setVolume(volume)
  }

  fun release(sessionId: String) {
    if (session?.id == sessionId) releaseSession()
  }

  /** Called inside synchronized(lifecycle) by export / renderReverse before the release is posted to main. */
  fun markReleasedForExport() {
    session?.discardCallbacks()
  }

  fun releaseForExport() {
    val current = session ?: return
    val generation = current.eventGeneration
    releaseSession()
    emit(current.id, generation, "interrupted", mapOf("reason" to "export"))
  }

  fun enterBackground() {
    session?.interruptForBackground()
  }

  fun releaseAll() {
    releaseSession()
  }

  fun close() {
    releaseSession()
    buildThread.quitSafely()
  }

  fun debugStats(): Map<String, Int> =
    mapOf("sessions" to (if (session == null) 0 else 1), "players" to livePlayers, "builds" to liveBuilds, "scratch" to (session?.imageCount ?: 0))

  // --- views ---

  fun register(view: NativePreviewView) {
    views.removeAll { it.get() == null || it.get() === view }
    views += WeakReference(view)
    bind(view)
  }

  fun unregister(view: NativePreviewView) {
    views.removeAll { it.get() == null || it.get() === view }
    session?.detach(view.surfaceView)
  }

  internal fun bindViews() {
    views.removeAll { it.get() == null }
    views.mapNotNull { it.get() }.forEach { bind(it) }
  }

  private fun bind(view: NativePreviewView) {
    val current = session
    if (current != null && current.id == view.sessionId) current.attach(view.surfaceView)
  }

  internal fun surfacesFor(id: String): List<SurfaceView> {
    views.removeAll { it.get() == null }
    return views.mapNotNull { it.get() }.filter { it.sessionId == id }.map { it.surfaceView }
  }

  private fun releaseSession() {
    val current = session ?: return
    releasedMaxGeneration[current.id] = maxOf(releasedMaxGeneration[current.id] ?: 0, current.latestRequestedGeneration)
    session = null
    current.release()
  }
}

@UnstableApi
internal class PreviewSession(
  val id: String,
  private val context: Context,
  private val manager: PreviewSessionManager,
  private val main: Handler,
  private val buildHandler: Handler,
  private val emit: PreviewEventSink,
) {
  private class Built(val media: MediaComposition, val composition: Composition, val output: Output)

  private class Loaded(
    val generation: Int,
    val player: CompositionPlayer,
    val media: MediaComposition,
    val output: Output,
    val durationUs: Long,
    val fps: Int,
    val startMs: Long,
  ) {
    var startSeekIssued = false
    var startSeekDone = false
  }

  private var phase = PreviewSessionMath.Phase()
  // Read by the build thread's cancellation check.
  private val currentGeneration = AtomicInteger(0)
  @Volatile private var released = false
  private var building: Int? = null
  private var loaded: Loaded? = null
  // The reducer keeps this generation in building until its player is ready and shown.
  private var preparing: Loaded? = null
  private var retiring: Loaded? = null
  private val loadPromises = mutableMapOf<Int, Promise>()
  private val startByGeneration = mutableMapOf<Int, Double>()
  private val seeks = PreviewSessionMath.SeekQueue()
  private var inFlightSeekPromises = mutableListOf<Promise>()
  private var pendingSeekPromise: Promise? = null
  private var wantsPlaying = false
  private var volume = 1f
  private var attached: SurfaceView? = null
  // Identifies the running seek, so a settle timer of an earlier seek to the same target cannot end it.
  private var seekToken = 0

  /** The newest generation JS may be waiting on: an in-flight build wins over the loaded one. */
  val latestRequestedGeneration: Int get() = currentGeneration.get()
  val eventGeneration: Int get() = maxOf(phase.loaded ?: phase.current, phase.building ?: 0)
  val imageCount: Int get() = listOfNotNull(loaded, preparing, retiring).size
  private val surfacePlayer: CompositionPlayer?
    get() = (preparing?.takeIf { it.startSeekDone } ?: loaded)?.player

  private val ticker = object : Runnable {
    override fun run() {
      val current = loaded ?: return
      if (released) return
      if (wantsPlaying && current.player.isPlaying) {
        emit(id, current.generation, "time", mapOf("timeSec" to current.player.currentPosition / 1000.0))
      }
      main.postDelayed(this, TICK_MS)
    }
  }

  // --- load ---

  fun load(generation: Int, json: String, startSec: Double, promise: Promise) {
    if (released) {
      promise.reject(PreviewSessionMath.CANCELLED, "Preview session released", null)
      return
    }
    // A duplicate or older generation never replaces a pending promise: settle the incoming call now.
    if (generation <= phase.current) {
      promise.reject(PreviewSessionMath.CANCELLED, "Preview load superseded", null)
      return
    }
    loadPromises[generation] = promise
    startByGeneration[generation] = startSec
    apply(PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.Load(generation)), json)
  }

  private fun apply(result: PreviewSessionMath.Reduction, json: String? = null) {
    phase = result.phase
    currentGeneration.set(phase.current)
    for (output in result.outputs) {
      when (output) {
        is PreviewSessionMath.Output.StartBuild -> if (json != null) startBuild(output.generation, json)
        is PreviewSessionMath.Output.CancelBuild -> {
          if (building == output.generation) {
            building = null
            manager.liveBuilds -= 1
          }
          preparing?.takeIf { it.generation == output.generation }?.let { cancelPreparation(it) }
        }
        is PreviewSessionMath.Output.RejectLoad -> {
          startByGeneration.remove(output.generation)
          loadPromises.remove(output.generation)?.reject(output.code, "Preview load not completed", null)
        }
        PreviewSessionMath.Output.PausePlayer -> {
          wantsPlaying = false
          loaded?.player?.pause()
        }
        is PreviewSessionMath.Output.Commit -> commit()
        is PreviewSessionMath.Output.DiscardBuilt -> Unit
        is PreviewSessionMath.Output.DisposeLoaded -> {
          val old = retiring?.takeIf { it.generation == output.generation }
            ?: loaded?.takeIf { it.generation == output.generation }
          if (old != null) {
            if (retiring === old) retiring = null
            dispose(old)
          }
        }
        PreviewSessionMath.Output.RunCommand, PreviewSessionMath.Output.DropCommand -> Unit
      }
    }
  }

  private fun startBuild(generation: Int, json: String) {
    building = generation
    manager.liveBuilds += 1
    val checkCancelled = {
      if (released || currentGeneration.get() != generation) throw ExportFailure(PreviewSessionMath.CANCELLED, "Preview build superseded")
    }
    val posted = buildHandler.post {
      var media: MediaComposition? = null
      val outcome: Result<Built> = try {
        checkCancelled()
        val plan = PlanParser.parse(json)
        val built = MediaComposition(context, plan, checkCancelled, forPreview = true)
        media = built
        built.checkInputs()
        val composition = forPlayer(built.build(), checkCancelled)
        checkCancelled()
        Result.success(Built(built, composition, plan.output))
      } catch (error: Throwable) {
        media?.releaseImages()
        Result.failure(error)
      }
      main.post { finishBuild(generation, outcome) }
    }
    if (!posted) finishBuild(generation, Result.failure(ExportFailure("E_INTERRUPTED", "Preview build worker unavailable")))
  }

  // CompositionPlayer requires every item to carry a known duration; Transformer export does not.
  private fun forPlayer(composition: Composition, checkCancelled: () -> Unit): Composition {
    val sourceDurations = HashMap<String, Long>()
    fun withDuration(item: EditedMediaItem): EditedMediaItem {
      checkCancelled()
      if (item.durationUs != C.TIME_UNSET) return item
      val uri = item.mediaItem.localConfiguration?.uri
      var durationUs = C.TIME_UNSET
      if (uri != null) {
        val key = uri.toString()
        durationUs = sourceDurations[key] ?: run {
          checkCancelled()
          sourceDurationUs(uri).also { sourceDurations[key] = it }
        }
      }
      val endUs = item.mediaItem.clippingConfiguration.endPositionUs
      if (endUs != C.TIME_END_OF_SOURCE) durationUs = maxOf(durationUs, endUs)
      if (durationUs == C.TIME_UNSET || durationUs <= 0) throw ExportFailure("E_INPUT_UNREADABLE", "Unknown media duration")
      return item.buildUpon().setDurationUs(durationUs).build()
    }
    val sequences = composition.sequences.map { sequence ->
      EditedMediaItemSequence.Builder(sequence.editedMediaItems.map { withDuration(it) })
        .setIsLooping(sequence.isLooping)
        .experimentalSetForceAudioTrack(sequence.forceAudioTrack)
        .experimentalSetForceVideoTrack(sequence.forceVideoTrack)
        .build()
    }
    return Composition.Builder(sequences)
      .setVideoCompositorSettings(composition.videoCompositorSettings)
      .setEffects(composition.effects)
      .experimentalSetForceAudioTrack(composition.forceAudioTrack)
      .setTransmuxAudio(composition.transmuxAudio)
      .setTransmuxVideo(composition.transmuxVideo)
      .setHdrMode(composition.hdrMode)
      .experimentalSetRetainHdrFromUltraHdrImage(composition.retainHdrFromUltraHdrImage)
      .build()
  }

  private fun sourceDurationUs(uri: android.net.Uri): Long {
    val extractor = MediaExtractor()
    return try {
      extractor.setDataSource(context, uri, null)
      var max = C.TIME_UNSET
      for (i in 0 until extractor.trackCount) {
        val format = extractor.getTrackFormat(i)
        if (format.containsKey(android.media.MediaFormat.KEY_DURATION)) {
          max = maxOf(max, format.getLong(android.media.MediaFormat.KEY_DURATION))
        }
      }
      max
    } catch (error: Exception) {
      C.TIME_UNSET
    } finally {
      extractor.release()
    }
  }

  private fun finishBuild(generation: Int, outcome: Result<Built>) {
    if (building == generation) {
      building = null
      manager.liveBuilds -= 1
    }
    outcome.onSuccess { built ->
      if (released || phase.building != generation) {
        built.media.releaseImages()
        return
      }
      prepare(generation, built)
    }
    outcome.onFailure { error ->
      val code = codeOf(error)
      if (code != PreviewSessionMath.CANCELLED) Log.w(TAG, "Preview build failed generation=$generation code=$code type=${error.javaClass.simpleName}")
      if (!released) apply(PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.BuildFinished(generation, false, code)))
    }
  }

  // --- commit / dispose ---

  private fun prepare(generation: Int, built: Built) {
    val media = built.media
    val composition = built.composition
    val builder = CompositionPlayer.Builder(context).setLooper(Looper.getMainLooper())
    // Custom compositor settings or more than one video-carrying sequence (layer.multi, held frames)
    // need the multiple-input graph. A sequence carries video if forced or any item keeps its video.
    val videoSequences = composition.sequences.count { sequence ->
      // Gap items (no local configuration) keep removeVideo = false but carry no picture.
      sequence.forceVideoTrack || sequence.editedMediaItems.any { !it.removeVideo && it.mediaItem.localConfiguration != null }
    }
    if (composition.videoCompositorSettings !== VideoCompositorSettings.DEFAULT || videoSequences > 1) {
      builder.setVideoGraphFactory(MultipleInputVideoGraph.Factory())
    }
    val player = try {
      builder.build()
    } catch (error: RuntimeException) {
      Log.w(TAG, "CompositionPlayer build failed generation=$generation type=${error.javaClass.simpleName} cause=${error.cause?.javaClass?.simpleName}")
      media.releaseImages()
      failLoad(generation, codeOf(error))
      return
    }
    manager.livePlayers += 1
    val durationUs = Math.round(built.output.duration * 1e6)
    val fps = built.output.fps
    val startSec = startByGeneration.remove(generation) ?: 0.0
    val next = Loaded(
      generation, player, media, built.output, durationUs, fps,
      PreviewSessionMath.clampTimeUs(startSec, durationUs, fps) / 1000,
    )
    preparing = next
    if (attached == null) manager.surfacesFor(id).firstOrNull()?.let { attach(it) }
    player.repeatMode = Player.REPEAT_MODE_ALL
    player.volume = volume
    player.addListener(object : Player.Listener {
      override fun onPlaybackStateChanged(state: Int) {
        if (released || state != Player.STATE_READY) return
        if (preparing === next) advancePreparation(next)
        else if (loaded === next) finishSeekIfAtTarget(next)
      }

      override fun onRenderedFirstFrame() {
        if (released) return
        if (preparing === next && next.startSeekDone) finishPreparation(next)
        else if (loaded === next) finishSeekIfAtTarget(next)
      }

      override fun onPlayerError(error: PlaybackException) {
        if (released) return
        Log.w(TAG, "onPlayerError generation=${next.generation} code=${error.errorCodeName} type=${error.javaClass.simpleName} cause=${error.cause?.javaClass?.simpleName}")
        val code = if (error.errorCode == PlaybackException.ERROR_CODE_IO_FILE_NOT_FOUND) "E_INPUT_UNREADABLE" else "E_ENCODER"
        if (preparing === next) failLoad(next.generation, code)
        else if (loaded === next) fail(next, code)
      }

      override fun onPositionDiscontinuity(old: Player.PositionInfo, new: Player.PositionInfo, reason: Int) {
        if (loaded !== next || released) return
        if (reason == Player.DISCONTINUITY_REASON_AUTO_TRANSITION) emit(id, next.generation, "loop", emptyMap())
      }
    })
    try {
      player.setComposition(composition)
      player.prepare()
    } catch (error: RuntimeException) {
      Log.w(TAG, "setComposition/prepare failed generation=$generation type=${error.javaClass.simpleName} cause=${error.cause?.javaClass?.simpleName}")
      if (preparing === next) failLoad(generation, codeOf(error))
    }
  }

  private fun commit() {
    resetSeeks()
    retiring = loaded
    loaded = preparing
    preparing = null
    wantsPlaying = false
    main.removeCallbacks(ticker)
    main.postDelayed(ticker, TICK_MS)
  }

  private fun advancePreparation(next: Loaded) {
    if (next.startSeekDone) return
    if (!next.startSeekIssued) {
      next.startSeekIssued = true
      if (next.startMs > 0) {
        next.player.seekTo(next.startMs)
        // CompositionPlayer can stay READY through a seek, with no second READY callback.
        main.postDelayed({
          if (preparing === next && !released && next.player.playbackState == Player.STATE_READY) {
            advancePreparation(next)
          }
        }, SEEK_SETTLE_MS)
        main.postDelayed({
          if (preparing === next && !released && !next.startSeekDone) failLoad(next.generation, "E_ENCODER")
        }, START_SEEK_TIMEOUT_MS)
        return
      }
    }
    if (next.player.currentPosition == next.startMs) showPreparedPlayer(next)
  }

  private fun showPreparedPlayer(next: Loaded) {
    if (released) return
    wantsPlaying = false
    loaded?.player?.pause()
    next.startSeekDone = true
    val view = attached
    if (view == null) {
      finishPreparation(next)
    } else {
      loaded?.player?.clearVideoSurfaceView(view)
      next.player.setVideoSurfaceView(view)
    }
  }

  private fun finishPreparation(next: Loaded) {
    if (released || preparing !== next || phase.building != next.generation) return
    apply(PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.BuildFinished(next.generation, true)))
    val promise = loadPromises.remove(next.generation) ?: return
    promise.resolve(
      mapOf(
        "generation" to next.generation,
        "durationSec" to next.durationUs / 1e6,
        "width" to next.output.width,
        "height" to next.output.height,
      )
    )
  }

  private fun failLoad(generation: Int, code: String) {
    preparing?.takeIf { it.generation == generation }?.let { cancelPreparation(it) }
    apply(PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.BuildFinished(generation, false, code)))
  }

  private fun cancelPreparation(target: Loaded) {
    preparing = null
    val view = attached?.takeIf { target.startSeekDone }
    view?.let { target.player.clearVideoSurfaceView(it) }
    dispose(target)
    if (view != null && !released) loaded?.player?.setVideoSurfaceView(view)
  }

  private fun fail(target: Loaded, code: String) {
    wantsPlaying = false
    target.player.pause()
    emit(id, target.generation, "error", mapOf("code" to code))
  }

  private fun dispose(target: Loaded) {
    if (loaded === target) loaded = null
    // Order (SPEC 9.2): release the player first, then the PNGs its image items read.
    target.player.release()
    manager.livePlayers -= 1
    target.media.releaseImages()
  }

  // --- view ---

  fun attach(view: SurfaceView) {
    if (attached === view) return
    attached?.let { surfacePlayer?.clearVideoSurfaceView(it) }
    attached = view
    surfacePlayer?.setVideoSurfaceView(view)
  }

  fun detach(view: SurfaceView) {
    if (attached !== view) return
    surfacePlayer?.clearVideoSurfaceView(view)
    attached = null
    // No surface left to render to: a load waiting only for its first frame can resolve now.
    preparing?.takeIf { it.startSeekDone && !released }?.let { finishPreparation(it) }
  }

  // --- transport ---

  private fun command(generation: Int): Boolean =
    PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.Command(generation)).outputs == listOf(PreviewSessionMath.Output.RunCommand)

  fun play(generation: Int) {
    if (released || !command(generation)) return
    val current = loaded ?: return
    wantsPlaying = true
    if (PreviewSessionMath.isAtEnd(current.player.currentPosition * 1000, current.durationUs, current.fps)) current.player.seekTo(0)
    current.player.play()
  }

  fun pause(generation: Int) {
    if (released || !command(generation)) return
    wantsPlaying = false
    loaded?.player?.pause()
  }

  fun seek(generation: Int, timeSec: Double, promise: Promise) {
    val current = loaded
    if (released || current == null || !command(generation)) {
      promise.resolve(mapOf("timeSec" to (if (timeSec.isFinite() && timeSec > 0) timeSec else 0.0), "applied" to false))
      return
    }
    val target = PreviewSessionMath.clampTimeUs(timeSec, current.durationUs, current.fps)
    val flightBefore = seeks.inFlight
    val start = seeks.request(target)
    when {
      start != null -> {
        inFlightSeekPromises = mutableListOf(promise)
        runSeek(start, current)
      }
      flightBefore == target && seeks.pending == null -> inFlightSeekPromises += promise
      else -> {
        pendingSeekPromise?.resolve(mapOf("timeSec" to timeSec, "applied" to false))
        pendingSeekPromise = promise
      }
    }
  }

  private fun runSeek(us: Long, current: Loaded) {
    val token = ++seekToken
    current.player.seekTo(us / 1000)
    // READY or a rendered frame can confirm the target; the timer only keeps the queue moving.
    main.postDelayed({
      if (loaded === current && !released && seekToken == token && seeks.inFlight == us) finishSeek(applied = false)
    }, SEEK_SETTLE_MS)
  }

  private fun finishSeekIfAtTarget(current: Loaded) {
    val targetMs = (seeks.inFlight ?: return) / 1000
    if (kotlin.math.abs(current.player.currentPosition - targetMs) <= SEEK_POSITION_TOLERANCE_MS) {
      finishSeek(applied = true)
    }
  }

  private fun finishSeek(applied: Boolean) {
    val us = seeks.inFlight ?: return
    val current = loaded ?: return
    seekToken += 1
    val done = inFlightSeekPromises
    inFlightSeekPromises = mutableListOf()
    done.forEach { it.resolve(mapOf("timeSec" to us / 1e6, "applied" to applied)) }
    val next = seeks.finished()
    if (next != null) {
      inFlightSeekPromises = pendingSeekPromise?.let { mutableListOf(it) } ?: mutableListOf()
      pendingSeekPromise = null
      runSeek(next, current)
    }
  }

  private fun resetSeeks() {
    seeks.reset()
    val waiting = inFlightSeekPromises + listOfNotNull(pendingSeekPromise)
    inFlightSeekPromises = mutableListOf()
    pendingSeekPromise = null
    waiting.forEach { it.resolve(mapOf("timeSec" to 0.0, "applied" to false)) }
  }

  fun setVolume(value: Double) {
    volume = (if (value.isFinite()) value else 1.0).coerceIn(0.0, 1.0).toFloat()
    loaded?.player?.volume = volume
    preparing?.player?.volume = volume
  }

  /** Also reported while a load is in flight, so JS drops its play intent before that load resolves. */
  fun interruptForBackground() {
    if (released || (loaded == null && phase.building == null)) return
    wantsPlaying = false
    loaded?.player?.pause()
    emit(id, eventGeneration, "interrupted", mapOf("reason" to "background"))
  }

  // --- release ---

  /** Export took the decoders: callbacks of this session are dropped from now on (any thread). */
  fun discardCallbacks() {
    released = true
  }

  fun release() {
    released = true
    main.removeCallbacks(ticker)
    wantsPlaying = false
    resetSeeks()
    attached?.let { surfacePlayer?.clearVideoSurfaceView(it) }
    attached = null
    apply(PreviewSessionMath.reducePhase(phase, PreviewSessionMath.Action.Release))
    retiring?.let { dispose(it) }
    retiring = null
    loaded?.let { dispose(it) }
    loadPromises.values.forEach { it.reject(PreviewSessionMath.CANCELLED, "Preview session released", null) }
    loadPromises.clear()
    startByGeneration.clear()
  }

  private fun codeOf(error: Throwable): String = when (error) {
    is ExportFailure -> if (error.code == "E_PLAN_VERSION") "E_UNSUPPORTED_VERSION" else error.code
    is InterruptedException -> PreviewSessionMath.CANCELLED
    else -> "E_ENCODER"
  }

  private companion object {
    const val TAG = "PreviewSession"
    const val TICK_MS = 100L
    const val SEEK_SETTLE_MS = 500L
    const val SEEK_POSITION_TOLERANCE_MS = 250L
    const val START_SEEK_TIMEOUT_MS = 5_000L
  }
}
