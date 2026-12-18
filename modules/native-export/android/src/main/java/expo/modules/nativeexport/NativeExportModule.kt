package expo.modules.nativeexport

import android.content.Context
import android.media.MediaExtractor
import android.media.MediaFormat
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Log
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.Presentation
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.DefaultMuxer
import androidx.media3.transformer.EditedMediaItem
import androidx.media3.transformer.EditedMediaItemSequence
import androidx.media3.transformer.Effects
import androidx.media3.transformer.EncoderSelector
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

@UnstableApi
class NativeExportModule : Module() {
  private class Job(val ticket: JobGate.Ticket, val outputUri: String, val promise: Promise) {
    val progress = ProgressTracker()
    var proxyHdr = false
    var proxySize: ProxyMath.Size? = null
    var poll: Runnable? = null
    var partial: File? = null
    var transformer: Transformer? = null
    var media: MediaComposition? = null
  }

  private val lifecycle = Any()
  private val gate = JobGate()
  private val frames = FrameRenderer(lifecycle)
  private var exportReserved = false
  private var proxyRunning = false
  private var reverseReserved = false
  private var pending: Job? = null // Guarded by lifecycle until the worker claims it.
  private var closed = false
  private val thread = HandlerThread("NativeExport").apply { start() }
  private val handler = Handler(thread.looper)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val backgroundObserver = object : DefaultLifecycleObserver {
    override fun onStop(owner: LifecycleOwner) {
      val failure = ExportFailure("E_INTERRUPTED", "App entered the background")
      synchronized(lifecycle) { frames.cancel(failure = failure) }
      requestCancellation(null, failure)
      previews?.enterBackground()
    }
  }
  // Only the worker Looper reads or mutates the active job and Transformer.
  private var active: Job? = null
  // Realtime preview (SPEC realtime-gpu-preview-3a §6 / §9). Created and used on the main thread;
  // export / renderReverse only mark it under `lifecycle` and post the release to main.
  @Volatile private var previews: PreviewSessionManager? = null

  private fun previewManager(): PreviewSessionManager? {
    previews?.let { return it }
    val context = appContext.reactContext?.applicationContext ?: return null
    return PreviewSessionManager(context) { sessionId, generation, type, extra ->
      if (!synchronized(lifecycle) { closed }) {
        sendEvent("onPreviewEvent", mapOf("sessionId" to sessionId, "generation" to generation, "type" to type) + extra)
      }
    }.also { previews = it }
  }

  /** Inside synchronized(lifecycle): an export or reverse render takes the decoders from the preview. */
  private fun releasePreviewForExport() {
    val manager = previews ?: return
    manager.markReleasedForExport()
    mainHandler.post { manager.releaseForExport() }
  }

  override fun definition() = ModuleDefinition {
    Name("NativeExport")
    Events("onProgress", "onPreviewEvent")
    // Plan features this build renders. The JS runner refuses a plan that needs more.
    // One Constants block: each Constants call replaces the provider, so a second call would drop these.
    // Realtime preview fields: only features whose device probe passed (SPEC 9.1).
    Constants(
      "capabilities" to PlanParser.capabilities,
      "renderFrameVersion" to 1,
      "proxyVersion" to ProxyMath.VERSION,
      "reverseVersion" to ReverseMath.VERSION,
      "previewVersion" to 1,
      "previewCapabilities" to PreviewSessionMath.PREVIEW_CAPABILITIES,
    )

    AsyncFunction("export") { planJson: String, outputUri: String, jobId: String, promise: Promise ->
      synchronized(lifecycle) {
        if (closed) {
          promise.reject("E_INTERRUPTED", "Export module closed", null)
        } else {
          val ticket = gate.start(jobId)
          if (ticket == null) {
            promise.reject("E_BUSY", "An export is already active", null)
          } else {
            exportReserved = true
            releasePreviewForExport()
            frames.cancel(failure = ExportFailure("E_CANCELLED", "Export took priority"))
            val job = Job(ticket, outputUri, promise)
            pending = job
            if (!handler.post { start(job, planJson) }) {
              pending = null
              rejectJob(job, ExportFailure("E_INTERRUPTED", "Export worker unavailable"))
            }
          }
        }
      }
    }

    AsyncFunction("renderReverse") { sourceUri: String, inUs: Double, outUs: Double,
                                      outputUri: String, jobId: String, promise: Promise ->
      synchronized(lifecycle) {
        val context = appContext.reactContext?.applicationContext
        if (closed || context == null) {
          promise.reject("E_INTERRUPTED", "Export context unavailable", null)
        } else {
          val ticket = gate.start(jobId)
          if (ticket == null) {
            promise.reject("E_BUSY", "An export is already active", null)
          } else {
            exportReserved = true
            reverseReserved = true
            releasePreviewForExport()
            frames.cancel(failure = ExportFailure("E_CANCELLED", "Reverse took priority"))
            val job = Job(ticket, outputUri, promise)
            pending = job
            if (!handler.post { startReverse(job, context, sourceUri, inUs, outUs) }) {
              pending = null
              rejectJob(job, ExportFailure("E_INTERRUPTED", "Export worker unavailable"))
            }
          }
        }
      }
    }

    AsyncFunction("transcodeProxy") { source: String, output: String, resolution: Double, quality: String,
                                      jobId: String, promise: Promise ->
      synchronized(lifecycle) {
        val context = appContext.reactContext?.applicationContext
        val invalid = ProxyMath.validateProxyParams(source, output, resolution, quality)
        if (invalid != null || jobId.isEmpty()) {
          promise.reject("E_PLAN_INVALID", invalid ?: "Empty job id", null)
        } else if (closed || context == null) {
          promise.reject("E_INTERRUPTED", "Export context unavailable", null)
        } else {
          val ticket = gate.start(jobId)
          if (ticket == null) {
            promise.reject("E_BUSY", "Another job is active", null)
          } else {
            val job = Job(ticket, output, promise)
            proxyRunning = true
            pending = job
            if (!handler.post { startProxy(job, context, source, resolution, quality) }) {
              pending = null
              rejectJob(job, ExportFailure("E_INTERRUPTED", "Worker unavailable"))
            }
          }
        }
      }
    }

    AsyncFunction("cancel") { jobId: String ->
      requestCancellation(jobId, ExportFailure("E_CANCELLED", "Export cancelled"))
    }

    AsyncFunction("renderFrame") { json: String, index: Double, uri: String, id: String, promise: Promise ->
      synchronized(lifecycle) {
        frames.start(appContext.reactContext?.applicationContext, json, index, uri, id, exportReserved, closed, promise)
      }
    }

    AsyncFunction("cancelFrame") { id: String ->
      synchronized(lifecycle) { frames.cancel(id, ExportFailure("E_CANCELLED", "Frame cancelled")) }
    }

    // Realtime preview. Every player operation runs on the main thread.
    // The busy check and the session registration share the export reservation's lock: an export either
    // sees (and releases) the new session, or the load sees the reservation and is refused.
    AsyncFunction("previewLoad") { sessionId: String, generation: Int, planJson: String, startSec: Double, promise: Promise ->
      synchronized(lifecycle) {
        val manager = if (exportReserved || closed) null else previewManager()
        when {
          exportReserved -> promise.reject("E_BUSY", "An export is running", null)
          manager == null -> promise.reject("E_INTERRUPTED", "Preview context unavailable", null)
          else -> manager.load(sessionId, generation, planJson, startSec, promise)
        }
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewPlay") { sessionId: String, generation: Int, promise: Promise ->
      previews?.play(sessionId, generation, promise) ?: promise.resolve(null)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewPause") { sessionId: String, generation: Int, promise: Promise ->
      previews?.pause(sessionId, generation, promise) ?: promise.resolve(null)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewSeek") { sessionId: String, generation: Int, timeSec: Double, promise: Promise ->
      val manager = previews
      if (manager == null) {
        promise.resolve(mapOf("timeSec" to (if (timeSec.isFinite() && timeSec > 0) timeSec else 0.0), "applied" to false))
      } else {
        manager.seek(sessionId, generation, timeSec, promise)
      }
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewSetVolume") { sessionId: String, volume: Double ->
      previews?.setVolume(sessionId, volume)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewRelease") { sessionId: String ->
      previews?.release(sessionId)
    }.runOnQueue(Queues.MAIN)

    AsyncFunction("previewDebugStats") {
      previews?.debugStats() ?: mapOf("sessions" to 0, "players" to 0, "builds" to 0, "scratch" to 0)
    }.runOnQueue(Queues.MAIN)

    View(NativePreviewView::class) {
      Prop("sessionId") { view: NativePreviewView, sessionId: String ->
        view.bind(sessionId, previewManager())
      }
    }

    // Decoding runs on WaveformPeaks' own worker, so this entry point returns immediately.
    AsyncFunction("readWaveform") { uri: String, promise: Promise ->
      val context = appContext.reactContext?.applicationContext
      if (context == null) {
        promise.reject("E_INTERRUPTED", "Android context unavailable", null)
      } else {
        val checkOpen: () -> Unit = {
          val isClosed = synchronized(lifecycle) { closed }
          if (isClosed) throw ExportFailure("E_CANCELLED", "Export module closed")
        }
        WaveformPeaks.readAsync(context, uri, checkOpen) { result ->
          result.onSuccess { promise.resolve(mapOf("duration" to it.duration, "peaks" to it.peaks)) }
          result.onFailure {
            val failure = it as? ExportFailure ?: ExportFailure("E_INPUT_UNREADABLE", "Cannot read waveform", it)
            promise.reject(failure.code, failure.message, failure)
          }
        }
      }
    }

    // Decoding and the WAV write run on AudioWavExtractor's own worker, so this entry point returns immediately.
    AsyncFunction("extractAudioWav") { uri: String, startSec: Double, endSec: Double, sampleRate: Double,
                                       outputUri: String, promise: Promise ->
      val context = appContext.reactContext?.applicationContext
      if (context == null) {
        promise.reject("E_INTERRUPTED", "Android context unavailable", null)
      } else {
        AudioWavExtractor.extractAsync(context, uri, startSec, endSec, sampleRate, outputUri) { result ->
          result.onSuccess {
            promise.resolve(mapOf("sampleRate" to it.sampleRate, "channels" to 1,
              "durationSec" to it.durationSec, "bytes" to it.bytes.toDouble()))
          }
          result.onFailure {
            val failure = it as? ExportFailure ?: ExportFailure("E_INPUT_UNREADABLE", "Cannot extract audio", it)
            promise.reject(failure.code, failure.message, failure)
          }
        }
      }
    }

    OnCreate {
      // Remember a load failure so exports can reject through the normal path.
      ExportFiles.libraryLoad
      mainHandler.post {
        synchronized(lifecycle) {
          if (!closed) ProcessLifecycleOwner.get().lifecycle.addObserver(backgroundObserver)
        }
      }
    }

    OnActivityEntersBackground {
      synchronized(lifecycle) {
        val failure = ExportFailure("E_INTERRUPTED", "App entered the background")
        frames.cancel(failure = failure)
        if (reverseReserved || proxyRunning) requestCancellation(null, failure)
      }
    }

    OnDestroy {
      synchronized(lifecycle) {
        closed = true
        frames.close()
        requestCancellation(null, ExportFailure("E_CANCELLED", "Export module destroyed"))
        // A published job may be waiting for its final progress interval.
        handler.postDelayed({ thread.quitSafely() }, 100)
      }
      mainHandler.post {
        previews?.close()
        previews = null
        ProcessLifecycleOwner.get().lifecycle.removeObserver(backgroundObserver)
      }
    }
  }

  private fun requestCancellation(id: String?, failure: ExportFailure) {
    synchronized(lifecycle) {
      val ticket = gate.cancel(id, failure) ?: return
      val job = pending
      if (job != null && job.ticket === ticket) {
        pending = null
        rejectJob(job, failure)
      } else {
        handler.post {
          active?.takeIf { it.ticket === ticket }?.let { fail(it, failure) }
        }
      }
    }
  }

  private fun start(job: Job, planJson: String) {
    synchronized(lifecycle) {
      if (pending !== job) return
      pending = null
      active = job
    }
    try {
      job.ticket.cancellation?.let { throw it }
      val plan = PlanParser.parse(planJson)
      val (output, partial) = outputFiles(job.outputUri)
      ExportFiles.libraryLoad.exceptionOrNull()?.let {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot load export file publisher", it)
      }
      val context = appContext.reactContext?.applicationContext
        ?: throw ExportFailure("E_INTERRUPTED", "Android context unavailable")
      ExportTempImages.sweep(context.cacheDir)
      ReverseTempFiles.sweep(context.cacheDir)
      val media = MediaComposition(context, plan, checkCancelled = { job.ticket.cancellation?.let { throw it } })
      job.media = media
      media.checkInputs()
      job.ticket.cancellation?.let { throw it }
      val composition = media.build()
      val encoder = DefaultEncoderFactory.Builder(context)
        .setEnableFallback(false)
        .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder().setBitrate(plan.output.videoBitrate).build())
        .setRequestedAudioEncoderSettings(AudioEncoderSettings.Builder().setBitrate(plan.output.audioBitrate).build())
        .build()
      val videoMime = if (plan.output.videoCodec == "hevc") MimeTypes.VIDEO_H265 else MimeTypes.VIDEO_H264
      transform(job, context, composition, encoder, videoMime, output, partial)
    } catch (failure: Exception) {
      fail(job, failure as? ExportFailure ?: ExportFailure("E_ENCODER", "Could not start encoding", failure))
    }
  }

  private fun transform(job: Job, context: Context, composition: Composition, encoder: DefaultEncoderFactory,
                        videoMime: String, output: File, partial: File) {
    val recorder = AudioEncoderNameRecorder(encoder, forceEncoding = job.proxySize != null)
    val muxerFactory = AacPrimingMuxerFactory(
      DefaultMuxer.Factory(), Build.VERSION.SDK_INT, AacPrimingMath.runtimeMedia3Version(), { recorder.audioEncoderName }
    ) { encoderName, sampleRate, primingSamples, delayUs ->
      Log.i(
        "NativeExportAacPriming",
        "encoder=$encoderName sampleRate=$sampleRate primingSamples=$primingSamples delayUs=$delayUs"
      )
    }
    if (EncoderSelector.DEFAULT.selectEncoderInfos(videoMime).isEmpty()) {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "No encoder for $videoMime")
    }
    job.ticket.cancellation?.let { throw it }
    reservePartial(job, partial)
    val transformer = Transformer.Builder(context)
      .setLooper(thread.looper)
      .setEncoderFactory(recorder)
      .setMuxerFactory(muxerFactory)
      .setVideoMimeType(videoMime)
      .setAudioMimeType(MimeTypes.AUDIO_AAC)
      .addListener(object : Transformer.Listener {
        override fun onCompleted(composition: Composition, result: ExportResult) {
          complete(job, output, partial, result.durationMs)
        }
        override fun onError(composition: Composition, result: ExportResult, exception: ExportException) {
          val failure = transformerFailure(exception)
          val unsupported = job.proxySize != null && failure.code == "E_ENCODER" &&
            (job.proxyHdr || exception.errorCode == ExportException.ERROR_CODE_DECODER_INIT_FAILED ||
              exception.errorCode == ExportException.ERROR_CODE_ENCODER_INIT_FAILED)
          fail(job, if (unsupported) ExportFailure("E_CODEC_UNSUPPORTED", "Proxy codec unavailable", exception) else failure)
        }
      })
      .build()
    job.transformer = transformer
    transformer.start(composition, partial.absolutePath)
    pollProgress(job, transformer)
  }

  private fun proxySize(job: Job, context: Context, uri: Uri, resolution: Double): ProxyMath.Size {
    val extractor = MediaExtractor()
    try {
      extractor.setDataSource(context, uri, null)
      val format = (0 until extractor.trackCount).map { extractor.getTrackFormat(it) }
        .first { it.getString(MediaFormat.KEY_MIME)?.startsWith("video/") == true }
      require(format.getLong(MediaFormat.KEY_DURATION) > 0)
      val transfer = if (format.containsKey(MediaFormat.KEY_COLOR_TRANSFER)) format.getInteger(MediaFormat.KEY_COLOR_TRANSFER) else 0
      job.proxyHdr = transfer == MediaFormat.COLOR_TRANSFER_ST2084 || transfer == MediaFormat.COLOR_TRANSFER_HLG ||
        format.containsKey(MediaFormat.KEY_HDR_STATIC_INFO) || format.containsKey("hdr10-plus-info") ||
        format.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_VIDEO_DOLBY_VISION
      val rotation = if (format.containsKey(MediaFormat.KEY_ROTATION)) format.getInteger(MediaFormat.KEY_ROTATION) else 0
      val shown = ProxyMath.orientedSize(format.getInteger(MediaFormat.KEY_WIDTH).toDouble(),
        format.getInteger(MediaFormat.KEY_HEIGHT).toDouble(), rotation.toDouble())
      return shown?.let { ProxyMath.computeProxyDimensions(it.width.toDouble(), it.height.toDouble(), resolution) }
        ?: throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported video dimensions")
    } catch (e: Exception) {
      throw e as? ExportFailure ?: ExportFailure("E_INPUT_UNREADABLE", "Cannot read video", e)
    } finally {
      extractor.release()
    }
  }

  private fun startProxy(job: Job, context: Context, source: String, resolution: Double, quality: String) {
    synchronized(lifecycle) {
      if (pending !== job) return
      pending = null
      active = job
    }
    try {
      val (output, partial) = outputFiles(job.outputUri)
      if (ExportFiles.libraryLoad.isFailure || output.parentFile?.canonicalFile != context.cacheDir.canonicalFile) {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Proxy requires a writable cache destination")
      }
      val uri = Uri.parse(source)
      val size = proxySize(job, context, uri, resolution)
      job.proxySize = size
      val scale = Presentation.createForWidthAndHeight(size.width, size.height, Presentation.LAYOUT_SCALE_TO_FIT)
      val item = EditedMediaItem.Builder(MediaItem.fromUri(uri)).setEffects(Effects(emptyList(), listOf(scale))).build()
      val sequence = EditedMediaItemSequence.Builder().addItem(item).build()
      val composition = Composition.Builder(listOf(sequence))
        .setHdrMode(Composition.HDR_MODE_TONE_MAP_HDR_TO_SDR_USING_OPEN_GL).build()
      val encoder = DefaultEncoderFactory.Builder(context).setEnableFallback(false)
        .setRequestedVideoEncoderSettings(VideoEncoderSettings.Builder()
          .setBitrate(requireNotNull(ProxyMath.computeProxyBitrate(resolution, quality)))
          .setiFrameIntervalSeconds(ProxyMath.KEYFRAME_INTERVAL_SEC.toFloat()).build())
        .setRequestedAudioEncoderSettings(AudioEncoderSettings.Builder().setBitrate(ProxyMath.AUDIO_BITRATE).build())
        .build()
      transform(job, context, composition, encoder, MimeTypes.VIDEO_H264, output, partial)
    } catch (e: Exception) {
      fail(job, e as? ExportFailure ?: ExportFailure("E_ENCODER", "Proxy encoding failed", e))
    }
  }

  private fun startReverse(job: Job, context: Context, sourceUri: String, inUs: Double, outUs: Double) {
    synchronized(lifecycle) {
      if (pending !== job) return
      pending = null
      active = job
    }
    try {
      val checkCancelled = { job.ticket.cancellation?.let { throw it }; Unit }
      checkCancelled()
      val window = ReverseMath.window(inUs, outUs)
      val (output, partial) = outputFiles(job.outputUri)
      ExportFiles.libraryLoad.exceptionOrNull()?.let {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot load reverse file publisher", it)
      }
      ReverseTempFiles.sweep(context.cacheDir)
      val renderer = ReverseRenderer(context, sourceUri, window, checkCancelled) { fraction ->
        synchronized(lifecycle) {
          if (job.ticket.cancellation == null) {
            job.progress.update(fraction, SystemClock.elapsedRealtime())?.let { emit(job, it) }
          }
        }
      }
      val frameCount = renderer.render(partial) { reservePartial(job, partial) }
      publishResult(job, output, partial, window.length / 1_000_000.0, frameCount)
    } catch (error: Exception) {
      fail(job, error as? ExportFailure ?: ExportFailure("E_ENCODER", "Reverse rendering failed", error))
    }
  }

  private fun outputFiles(uri: String): Pair<File, File> {
    try {
      val parsed = Uri.parse(uri)
      require(uri.startsWith("file://") && parsed.authority.isNullOrEmpty())
      require(parsed.query == null && parsed.fragment == null)
      val output = File(requireNotNull(parsed.path))
      require(output.isAbsolute && '\u0000' !in output.path)
      val parent = requireNotNull(output.parentFile)
      val partial = File(parent, output.name.removeSuffix(".mp4") + ".partial.mp4")
      require(parent.isDirectory && parent.canWrite() && parent.usableSpace > 0 &&
        !ExportFiles.entryExists(output) && !ExportFiles.entryExists(partial))
      return output to partial
    } catch (failure: Exception) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write to export destination", failure)
    }
  }

  private fun reservePartial(job: Job, partial: File) {
    try {
      check(partial.createNewFile())
      job.partial = partial
    } catch (failure: Exception) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot create partial output", failure)
    }
  }

  private fun pollProgress(job: Job, transformer: Transformer) {
    val holder = ProgressHolder()
    val poll = object : Runnable {
      override fun run() {
        if (active !== job || job.ticket.cancellation != null) return
        val state = transformer.getProgress(holder)
        if (state != Transformer.PROGRESS_STATE_NOT_STARTED && state != Transformer.PROGRESS_STATE_UNAVAILABLE) {
          // While waiting for Media3's first estimate, report zero.
          val fraction = if (state == Transformer.PROGRESS_STATE_AVAILABLE) holder.progress / 100.0 else 0.0
          job.progress.update(fraction, SystemClock.elapsedRealtime())?.let { emit(job, it) }
        }
        handler.postDelayed(this, 250)
      }
    }
    job.poll = poll
    poll.run()
  }

  private fun complete(job: Job, output: File, partial: File, durationMs: Long) {
    if (active !== job) return
    stopPolling(job)
    job.transformer = null
    job.media?.releaseImages()
    job.media = null
    publishResult(job, output, partial, durationMs / 1000.0)
  }

  private fun publishResult(job: Job, output: File, partial: File, duration: Double, frameCount: Int? = null) {
    try {
      if (duration <= 0 || partial.length() == 0L) throw ExportFailure("E_ENCODER", "Empty exported video")
      gate.publish(job.ticket) {
        try {
          ExportFiles.publish(partial, output)
          job.partial = null
        } catch (failure: Throwable) {
          throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot publish exported video", failure)
        }
        if ((frameCount != null || job.proxySize != null) && (!output.isFile || output.length() == 0L)) {
          output.delete()
          throw ExportFailure("E_ENCODER", "Published MP4 is empty")
        }
      }
    } catch (failure: ExportFailure) {
      fail(job, failure)
      return
    }
    val settle = Runnable {
      active = null
      synchronized(lifecycle) {
        gate.settle(job.ticket) {
          exportReserved = false
          reverseReserved = false
          proxyRunning = false
          job.progress.finish()?.let { emit(job, it) }
          val result = mutableMapOf<String, Any>("uri" to job.outputUri, "durationSec" to duration)
          job.proxySize?.let {
            result["width"] = it.width
            result["height"] = it.height
            result["sizeBytes"] = output.length().toDouble()
          }
          if (frameCount != null) result["frameCount"] = frameCount
          job.promise.resolve(result)
        }
      }
    }
    val delay = job.progress.remainingDelay(SystemClock.elapsedRealtime())
    if (delay == 0L) settle.run() else handler.postDelayed(settle, delay)
  }

  private fun fail(job: Job, failure: ExportFailure) {
    if (active !== job) return
    stopPolling(job)
    job.progress.cancel()
    try {
      job.transformer?.cancel()
    } catch (exception: Exception) {
      failure.addSuppressed(exception)
    } finally {
      job.transformer = null
      job.media?.releaseImages()
      job.media = null
      try {
        job.partial?.let { if (it.exists() && !it.delete()) {
          failure.addSuppressed(IllegalStateException("Could not delete ${it.name}"))
        } }
      } catch (exception: Exception) {
        failure.addSuppressed(exception)
      }
      job.partial = null
      active = null
      synchronized(lifecycle) {
        rejectJob(job, failure)
      }
    }
  }

  private fun rejectJob(job: Job, failure: ExportFailure) {
    gate.settle(job.ticket) { cancellation ->
      exportReserved = false
      reverseReserved = false
      proxyRunning = false
      val error = cancellation ?: failure
      job.promise.reject(error.code, error.message, error)
    }
  }

  private fun stopPolling(job: Job) {
    job.poll?.let { handler.removeCallbacks(it) }
    job.poll = null
  }

  private fun emit(job: Job, progress: Double) {
    synchronized(lifecycle) {
      if (!closed) sendEvent("onProgress", mapOf("jobId" to job.ticket.id, "progress" to progress))
    }
  }

  private fun transformerFailure(error: ExportException): ExportFailure {
    val diskFull = generateSequence<Throwable>(error) { it.cause }.any {
      (it is ErrnoException && it.errno == OsConstants.ENOSPC) ||
        it.message?.contains("No space left on device") == true
    }
    if (diskFull) return ExportFailure("E_OUTPUT_UNWRITABLE", "Export storage is full", error)
    // Only TransitionMotionEffect raises this inside Media3: its Prior picture could not be read.
    generateSequence<Throwable>(error) { it.cause }.filterIsInstance<ExportFailure>()
      .firstOrNull { it.code == "E_INPUT_UNREADABLE" }?.let { return it }
    val code = when (error.errorCode) {
      ExportException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
      ExportException.ERROR_CODE_ENCODING_FORMAT_UNSUPPORTED -> "E_CODEC_UNSUPPORTED"
      in ExportException.ERROR_CODE_IO_UNSPECIFIED..ExportException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE ->
        "E_INPUT_UNREADABLE"
      else -> "E_ENCODER"
    }
    return ExportFailure(code, error.cause?.message ?: error.message ?: "Encoding failed", error)
  }
}
