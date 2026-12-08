package expo.modules.nativeexport

import android.net.Uri
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.os.Looper
import android.system.ErrnoException
import android.system.OsConstants
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.transformer.AudioEncoderSettings
import androidx.media3.transformer.Composition
import androidx.media3.transformer.DefaultEncoderFactory
import androidx.media3.transformer.EncoderSelector
import androidx.media3.transformer.ExportException
import androidx.media3.transformer.ExportResult
import androidx.media3.transformer.ProgressHolder
import androidx.media3.transformer.Transformer
import androidx.media3.transformer.VideoEncoderSettings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

@UnstableApi
class NativeExportModule : Module() {
  private class Job(val ticket: JobGate.Ticket, val outputUri: String, val promise: Promise) {
    val progress = ProgressTracker()
    var poll: Runnable? = null
    var partial: File? = null
    var transformer: Transformer? = null
    var media: MediaComposition? = null
  }

  private val lifecycle = Any()
  private val gate = JobGate()
  private var closed = false
  private val thread = HandlerThread("NativeExport").apply { start() }
  private val handler = Handler(thread.looper)
  private val mainHandler = Handler(Looper.getMainLooper())
  private val backgroundObserver = object : DefaultLifecycleObserver {
    override fun onStop(owner: LifecycleOwner) {
      requestCancellation(null, ExportFailure("E_INTERRUPTED", "App entered the background"))
    }
  }
  // Only the worker Looper reads or mutates the active job and Transformer.
  private var active: Job? = null

  override fun definition() = ModuleDefinition {
    Name("NativeExport")
    Events("onProgress")

    AsyncFunction("export") { planJson: String, outputUri: String, jobId: String, promise: Promise ->
      synchronized(lifecycle) {
        if (closed) {
          promise.reject("E_INTERRUPTED", "Export module closed", null)
        } else {
          val ticket = gate.start(jobId)
          if (ticket == null) {
            promise.reject("E_BUSY", "An export is already active", null)
          } else {
            val job = Job(ticket, outputUri, promise)
            handler.post { start(job, planJson) }
          }
        }
      }
    }

    AsyncFunction("cancel") { jobId: String ->
      requestCancellation(jobId, ExportFailure("E_CANCELLED", "Export cancelled"))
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

    OnDestroy {
      synchronized(lifecycle) {
        closed = true
        requestCancellation(null, ExportFailure("E_CANCELLED", "Export module destroyed"))
        // A published job may be waiting for its final progress interval.
        handler.postDelayed({ thread.quitSafely() }, 100)
      }
      mainHandler.post { ProcessLifecycleOwner.get().lifecycle.removeObserver(backgroundObserver) }
    }
  }

  private fun requestCancellation(id: String?, failure: ExportFailure) {
    val ticket = gate.cancel(id, failure) ?: return
    handler.post {
      active?.takeIf { it.ticket === ticket }?.let { fail(it, failure) }
    }
  }

  private fun start(job: Job, planJson: String) {
    active = job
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
      val media = MediaComposition(context, plan) { job.ticket.cancellation?.let { throw it } }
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

      if (EncoderSelector.DEFAULT.selectEncoderInfos(videoMime).isEmpty()) {
        throw ExportFailure("E_CODEC_UNSUPPORTED", "No encoder for $videoMime")
      }
      job.ticket.cancellation?.let { throw it }
      reservePartial(job, partial)
      val transformer = Transformer.Builder(context)
        .setLooper(thread.looper)
        .setEncoderFactory(encoder)
        .setVideoMimeType(videoMime)
        .setAudioMimeType(MimeTypes.AUDIO_AAC)
        .addListener(object : Transformer.Listener {
          override fun onCompleted(composition: Composition, result: ExportResult) {
            complete(job, output, partial, result.durationMs)
          }

          override fun onError(composition: Composition, result: ExportResult, exception: ExportException) {
            fail(job, transformerFailure(exception))
          }
        })
        .build()
      job.transformer = transformer
      transformer.start(composition, partial.absolutePath)
      pollProgress(job, transformer)
    } catch (failure: Exception) {
      fail(job, failure as? ExportFailure ?: ExportFailure("E_ENCODER", "Could not start encoding", failure))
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
    try {
      if (durationMs <= 0 || partial.length() == 0L) throw ExportFailure("E_ENCODER", "Empty exported video")
      gate.publish(job.ticket) {
        try {
          ExportFiles.publish(partial, output)
          job.partial = null
        } catch (failure: Throwable) {
          throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot publish exported video", failure)
        }
      }
    } catch (failure: ExportFailure) {
      fail(job, failure)
      return
    }
    val settle = Runnable {
      active = null
      gate.settle(job.ticket) {
        job.progress.finish()?.let { emit(job, it) }
        job.promise.resolve(mapOf("uri" to job.outputUri, "durationSec" to durationMs / 1000.0))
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
      gate.settle(job.ticket) { cancellation ->
        val error = cancellation ?: failure
        job.promise.reject(error.code, error.message, error)
      }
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
