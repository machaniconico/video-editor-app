package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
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
import kotlin.math.roundToInt

@UnstableApi
internal class FrameRenderer(private val lock: Any) {
  private class Request(val id: String, val promise: Promise) {
    @Volatile var cancellation: ExportFailure? = null
    var extractor: ExperimentalFrameExtractor? = null
    var processor: VideoFrameProcessor? = null
    val bitmaps = mutableSetOf<Bitmap>()
    var renderVersion = 0
      private set

    fun checkCancelled() { cancellation?.let { throw it } }

    fun releaseRenderer() {
      renderVersion++
      runCatching { extractor?.release() }
      runCatching { processor?.release() }
      extractor = null
      processor = null
    }

    fun release() {
      releaseRenderer()
      bitmaps.forEach { if (!it.isRecycled) it.recycle() }
      bitmaps.clear()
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
        track(request, source)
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
          is MediaComposition.FrameSource.Blend -> renderBlend(context, request, source, receive)
          is MediaComposition.FrameSource.Stack -> renderStack(context, request, source, receive)
          else -> render(context, request, source, receive)
        }
      } catch (error: Exception) {
        fail(request, error)
      }
    }
  }

  // The request owns every bitmap a source carries, so a failed or cancelled render still recycles them.
  private fun track(request: Request, source: MediaComposition.FrameSource) {
    when (source) {
      is MediaComposition.FrameSource.Blend -> {
        request.bitmaps.add(source.prior.bitmap)
        (source.current as? MediaComposition.FrameSource.Image)?.let { request.bitmaps.add(it.bitmap) }
      }
      is MediaComposition.FrameSource.Image -> request.bitmaps.add(source.bitmap)
      is MediaComposition.FrameSource.Video -> Unit
      is MediaComposition.FrameSource.Stack -> track(request, source.base)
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

  // Each pass releases its Media3 resources before the next one starts. Late callbacks cannot
  // act on a subsequent pass or publish a frame after cancellation.
  private fun render(context: Context, request: Request, source: MediaComposition.FrameSource,
                     receive: (Result<Bitmap>) -> Unit, codeValues: Boolean = false) {
    request.checkCancelled()
    val version = request.renderVersion
    val complete: (Result<Bitmap>) -> Unit = { result ->
      if (request.renderVersion != version || request.cancellation != null) {
        result.getOrNull()?.recycle()
      } else {
        request.releaseRenderer()
        if (source is MediaComposition.FrameSource.Image && request.bitmaps.remove(source.bitmap)) {
          if (!source.bitmap.isRecycled) source.bitmap.recycle()
        }
        receive(result)
      }
    }
    when (source) {
      is MediaComposition.FrameSource.Video -> extract(context, request, source, complete)
      is MediaComposition.FrameSource.Image -> renderBitmap(context, request, source, complete, codeValues)
      is MediaComposition.FrameSource.Blend -> error("A fade can only mix two complete pictures")
      is MediaComposition.FrameSource.Stack -> error("Layers are drawn one pass at a time")
    }
  }

  private fun renderBlend(context: Context, request: Request, source: MediaComposition.FrameSource.Blend,
                          receive: (Result<Bitmap>) -> Unit) {
    fun finish(picture: Bitmap) {
      if (source.effects.isEmpty()) {
        receive(Result.success(picture))
      } else {
        request.bitmaps.add(picture)
        render(context, request, MediaComposition.FrameSource.Image(picture, source.effects),
          receive, codeValues = true)
      }
    }

    render(context, request, source.prior, { first ->
      try {
        val prior = first.getOrThrow()
        request.bitmaps.add(prior)
        if (source.progress == 0.0) {
          finish(prior)
        } else {
          render(context, request, source.current, { second ->
            try {
              val current = second.getOrThrow()
              try {
                if (source.type == "fade") {
                  mixPictures(prior, current, source.progress, request::checkCancelled)
                } else movePictures(prior, current, source.type, source.progress, request::checkCancelled)
              } finally {
                current.recycle()
              }
              finish(prior)
            } catch (error: Exception) {
              receive(Result.failure(error))
            }
          })
        }
      } catch (error: Exception) {
        receive(Result.failure(error))
      }
    })
  }

  // Layer 0 first, then one GPU pass per layer above it, bottom first, each drawing its layer over the picture below
  // it (GeometryEffect with a Picture backdrop), then the titles. Every pass releases its Media3 resources before the
  // next one starts, and the picture below is recycled once the pass over it has finished.
  private fun renderStack(context: Context, request: Request, source: MediaComposition.FrameSource.Stack,
                          receive: (Result<Bitmap>) -> Unit) {
    fun finish(picture: Bitmap) {
      if (source.effects.isEmpty()) {
        receive(Result.success(picture))
      } else {
        render(context, request, MediaComposition.FrameSource.Image(picture, source.effects),
          receive, codeValues = true)
      }
    }

    fun layer(index: Int, below: Bitmap) {
      try {
        request.checkCancelled()
        if (index == source.layers.size) {
          finish(below)
          return
        }
        val pass = source.layers[index](LayerBackdrop.Picture(below))
        if (pass == null) {
          layer(index + 1, below)
          return
        }
        track(request, pass)
        render(context, request, pass, { result ->
          try {
            val picture = result.getOrThrow()
            request.bitmaps.add(picture)
            if (request.bitmaps.remove(below) && !below.isRecycled) below.recycle()
            layer(index + 1, picture)
          } catch (error: Exception) {
            receive(Result.failure(error))
          }
        })
      } catch (error: Exception) {
        receive(Result.failure(error))
      }
    }

    val first: (Result<Bitmap>) -> Unit = { result ->
      try {
        val base = result.getOrThrow()
        request.bitmaps.add(base)
        layer(0, base)
      } catch (error: Exception) {
        receive(Result.failure(error))
      }
    }
    when (val base = source.base) {
      is MediaComposition.FrameSource.Blend -> renderBlend(context, request, base, first)
      is MediaComposition.FrameSource.Stack -> error("Layer 0 is a single picture")
      else -> render(context, request, base, first)
    }
  }

  // Both inputs are opaque, output-sized pictures in encoded RGB. Reuse the mutable held bitmap.
  private fun mixPictures(prior: Bitmap, current: Bitmap, progress: Double, checkCancelled: () -> Unit) {
    check(prior.width == current.width && prior.height == current.height)
    val from = IntArray(prior.width)
    val to = IntArray(prior.width)
    fun channel(a: Int, b: Int): Int = TransitionMath.mix(a.toDouble(), b.toDouble(), progress).roundToInt()
    for (y in 0 until prior.height) {
      checkCancelled()
      prior.getPixels(from, 0, from.size, 0, y, from.size, 1)
      current.getPixels(to, 0, to.size, 0, y, to.size, 1)
      for (x in from.indices) {
        val a = from[x]
        val b = to[x]
        from[x] = Color.rgb(channel(Color.red(a), Color.red(b)), channel(Color.green(a), Color.green(b)),
          channel(Color.blue(a), Color.blue(b)))
      }
      prior.setPixels(from, 0, from.size, 0, y, from.size, 1)
    }
  }

  // SPEC §4.7 on the two full-canvas pictures, written back into the mutable Prior bitmap.
  private fun movePictures(prior: Bitmap, current: Bitmap, type: String, progress: Double,
                           checkCancelled: () -> Unit) {
    check(prior.width == current.width && prior.height == current.height)
    val width = prior.width
    val height = prior.height
    val from = IntArray(Math.multiplyExact(width, height))
    val to = IntArray(from.size)
    prior.getPixels(from, 0, width, 0, 0, width, height)
    current.getPixels(to, 0, width, 0, 0, width, height)
    val out = TransitionMotionPixels.composite(from, to, width, height, type, progress, checkCancelled)
    prior.setPixels(out, 0, width, 0, 0, width, height)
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
                           receive: (Result<Bitmap>) -> Unit, codeValues: Boolean) {
    val version = request.renderVersion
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
      .create(context, DebugViewProvider.NONE,
        if (codeValues) ColorInfo.SRGB_BT709_FULL else ColorInfo.SDR_BT709_LIMITED, true, execute,
        object : VideoFrameProcessor.Listener {
          override fun onInputStreamRegistered(inputType: Int, format: Format, effects: List<Effect>) {
            val processor = request.processor ?: return
            if (request.cancellation != null || request.renderVersion != version) return
            try {
              check(processor.queueInputBitmap(source.bitmap, ConstantRateTimestampIterator(1_000_000L, 1f)))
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
