package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Matrix
import android.net.Uri
import android.opengl.GLES20
import android.os.Handler
import android.os.HandlerThread
import android.system.Os
import android.system.OsConstants
import androidx.media3.common.ColorInfo
import androidx.media3.common.DebugViewProvider
import androidx.media3.common.Effect
import androidx.media3.common.Format
import androidx.media3.common.PlaybackException
import androidx.media3.common.VideoFrameProcessingException
import androidx.media3.common.VideoFrameProcessor
import androidx.media3.common.util.ConstantRateTimestampIterator
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.DefaultVideoFrameProcessor
import androidx.media3.effect.MatrixTransformation
import androidx.media3.transformer.ExperimentalFrameExtractor
import expo.modules.kotlin.Promise
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executor

@UnstableApi
internal class FrameRenderer(private val lock: Any) {
  private class Request(val id: String, val promise: Promise) {
    @Volatile var cancellation: ExportFailure? = null
    var extractor: ExperimentalFrameExtractor? = null
    var processor: VideoFrameProcessor? = null
    var unqueuedBitmap: Bitmap? = null

    fun checkCancelled() { cancellation?.let { throw it } }

    fun release() {
      runCatching { extractor?.release() }
      runCatching { processor?.release() }
      unqueuedBitmap?.recycle()
      extractor = null
      processor = null
      unqueuedBitmap = null
    }
  }

  private val thread = HandlerThread("NativeExportFrame").apply { start() }
  private val handler = Handler(thread.looper)
  private val execute = Executor { handler.post(it) }

  // Accessed under the module's lifecycle lock, the same lock used to reserve export jobs.
  private var current: Request? = null

  fun start(context: Context?, json: String, index: Double, uri: String, id: String,
            exporting: Boolean, closed: Boolean, promise: Promise) {
    if (current != null || exporting) {
      promise.reject("E_BUSY", "A native render is already running", null)
      return
    }
    if (closed || context == null) {
      promise.reject("E_INTERRUPTED", "Android context unavailable", null)
      return
    }
    val request = Request(id, promise)
    current = request
    handler.post {
      try {
        request.checkCancelled()
        val plan = PlanParser.parse(json)
        val time = index / plan.output.fps
        if (!index.isFinite() || index < 0 || index > Int.MAX_VALUE.toDouble() ||
          index % 1.0 != 0.0 || time >= plan.output.duration) {
          throw ExportFailure("E_FRAME_RANGE", "Frame is outside the output timeline")
        }
        val output = destination(uri)
        val media = MediaComposition(context, plan, request::checkCancelled)
        val source = media.frameAt(time)
        if (source is MediaComposition.FrameSource.Image) request.unqueuedBitmap = source.bitmap
        request.checkCancelled()
        val receive: (Result<Bitmap>) -> Unit = { result ->
          try {
            result.getOrThrow().let { image ->
              val bytes = try {
                request.checkCancelled()
                check(image.width == plan.output.width && image.height == plan.output.height)
                ByteArrayOutputStream().apply {
                  check(image.compress(Bitmap.CompressFormat.PNG, 100, this))
                }.toByteArray()
              } finally {
                image.recycle()
              }
              settle(request) {
                write(output, bytes)
                promise.resolve(mapOf("uri" to uri, "width" to plan.output.width,
                  "height" to plan.output.height, "frameIndex" to index.toInt()))
              }
            }
          } catch (error: Exception) {
            fail(request, error)
          }
        }
        when (source) {
          is MediaComposition.FrameSource.Video -> extract(context, request, source, receive)
          is MediaComposition.FrameSource.Image -> renderBitmap(context, request, source, receive)
        }
      } catch (error: Exception) {
        fail(request, error)
      }
    }
  }

  fun cancel(id: String? = null, failure: ExportFailure) {
    val request = current ?: return
    if ((id != null && request.id != id) || request.cancellation != null) return
    request.cancellation = failure
    handler.post { fail(request, failure) }
  }

  fun close() {
    cancel(failure = ExportFailure("E_CANCELLED", "Export module destroyed"))
    thread.quitSafely()
  }

  private fun extract(context: Context, request: Request, source: MediaComposition.FrameSource.Video,
                      receive: (Result<Bitmap>) -> Unit) {
    val extractor = ExperimentalFrameExtractor(context, ExperimentalFrameExtractor.Configuration.Builder().build())
    request.extractor = extractor
    extractor.setMediaItem(source.item, source.effects)
    val future = extractor.getFrame(source.positionMs)
    future.addListener({
      receive(runCatching { future.get().bitmap })
    }, execute)
  }

  // Synthetic gaps and EOF holds enter the same Media3 effects pipeline as export bitmap items.
  private fun renderBitmap(context: Context, request: Request, source: MediaComposition.FrameSource.Image,
                           receive: (Result<Bitmap>) -> Unit) {
    val flipForReadback = MatrixTransformation { Matrix().apply { setScale(1f, -1f) } }
    val processor = DefaultVideoFrameProcessor.Factory.Builder()
      .setTextureOutput({ producer, texture, timestamp, _ ->
        try {
          request.checkCancelled()
          GlUtil.focusFramebufferUsingCurrentContext(texture.fboId, texture.width, texture.height)
          val pixels = ByteBuffer.allocateDirect(Math.multiplyExact(
            Math.multiplyExact(texture.width, texture.height), 4
          ))
          GLES20.glReadPixels(0, 0, texture.width, texture.height, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels)
          GlUtil.checkGlError()
          val bitmap = Bitmap.createBitmap(texture.width, texture.height, Bitmap.Config.ARGB_8888)
          bitmap.copyPixelsFromBuffer(pixels)
          if (!handler.post { receive(Result.success(bitmap)) }) bitmap.recycle()
        } catch (error: Exception) {
          handler.post { receive(Result.failure(error)) }
        } finally {
          producer.releaseOutputTexture(timestamp)
        }
      }, 1)
      .build()
      .create(context, DebugViewProvider.NONE, ColorInfo.SDR_BT709_LIMITED, true, execute,
        object : VideoFrameProcessor.Listener {
          override fun onInputStreamRegistered(inputType: Int, format: Format, effects: List<Effect>) {
            val processor = request.processor ?: return
            if (request.cancellation != null) return
            try {
              check(processor.queueInputBitmap(source.bitmap, ConstantRateTimestampIterator(1_000_000L, 1f)))
              request.unqueuedBitmap = null
              processor.signalEndOfInput()
            } catch (error: Exception) {
              receive(Result.failure(error))
            }
          }

          override fun onError(exception: VideoFrameProcessingException) {
            receive(Result.failure(exception))
          }
        })
    request.processor = processor
    val format = Format.Builder().setWidth(source.bitmap.width).setHeight(source.bitmap.height)
      .setColorInfo(ColorInfo.SRGB_BT709_FULL).build()
    processor.registerInputStream(VideoFrameProcessor.INPUT_TYPE_BITMAP, format, source.effects + flipForReadback, 0)
  }

  private fun settle(request: Request, finish: () -> Unit) {
    request.release()
    synchronized(lock) {
      if (current !== request) return
      current = null
      try {
        request.checkCancelled()
        finish()
      } catch (error: Exception) {
        reject(request, error)
      }
    }
  }

  private fun fail(request: Request, error: Throwable) = settle(request) { reject(request, error) }

  private fun reject(request: Request, error: Throwable) {
    val cause = if (error is ExecutionException) error.cause ?: error else error
    val inputError = cause is PlaybackException && (
      cause.errorCode in PlaybackException.ERROR_CODE_IO_UNSPECIFIED..PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE ||
        cause.errorCode == PlaybackException.ERROR_CODE_DECODING_FAILED ||
        cause.errorCode == PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED
      )
    val failure = cause as? ExportFailure ?: ExportFailure(
      if (inputError) "E_INPUT_UNREADABLE" else "E_ENCODER",
      cause.message ?: "Cannot render the frame", cause
    )
    request.promise.reject(failure.code, failure.message, failure)
  }

  private fun destination(uri: String): File {
    try {
      val parsed = Uri.parse(uri)
      require(uri.startsWith("file://") && parsed.scheme == "file" &&
        (parsed.authority.isNullOrEmpty() || parsed.authority == "localhost") &&
        parsed.query == null && parsed.fragment == null)
      val path = requireNotNull(parsed.path)
      val encodedPath = requireNotNull(parsed.encodedPath)
      require(path.startsWith("/") && '\u0000' !in path && !path.endsWith("/") && path.endsWith(".png"))
      require(".." !in encodedPath.split('/') && ".." !in path.split('/'))
      val file = File(path).normalize()
      val parent = requireNotNull(file.parentFile)
      require(parent.isDirectory && parent.canWrite() && !ExportFiles.entryExists(file))
      return file
    } catch (error: Exception) {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write frame output", error)
    }
  }

  private fun write(output: File, bytes: ByteArray) {
    var owned = false
    try {
      val flags = OsConstants.O_WRONLY or OsConstants.O_CREAT or OsConstants.O_EXCL
      val fd = Os.open(output.path, flags, OsConstants.S_IRUSR or OsConstants.S_IWUSR)
      owned = true
      try {
        var offset = 0
        while (offset < bytes.size) {
          val written = Os.write(fd, bytes, offset, bytes.size - offset)
          check(written > 0)
          offset += written
        }
      } finally {
        Os.close(fd)
      }
    } catch (error: Exception) {
      if (owned) output.delete()
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write frame output", error)
    }
  }
}
