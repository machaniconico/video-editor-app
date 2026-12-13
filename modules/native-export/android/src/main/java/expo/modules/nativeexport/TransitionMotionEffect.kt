package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.opengl.GLES20
import android.opengl.GLUtils
import androidx.media3.common.ColorInfo
import androidx.media3.common.DebugViewProvider
import androidx.media3.common.Effect
import androidx.media3.common.Format
import androidx.media3.common.VideoFrameProcessingException
import androidx.media3.common.VideoFrameProcessor
import androidx.media3.common.util.ConstantRateTimestampIterator
import androidx.media3.common.util.GlProgram
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BaseGlShaderProgram
import androidx.media3.effect.DefaultVideoFrameProcessor
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import androidx.media3.effect.MatrixTransformation
import java.io.File
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.floor
import kotlin.math.roundToInt

/**
 * A motion transition (SPEC §4.7) in one pass over B's full-canvas frame, which must already be
 * output-sized: after the look and the geometry pass, before the composition-level titles.
 * `priorImage` is the Prior full-canvas picture in the chain's own code values, upright; null means
 * the Prior is the plan background. It is read when the shader program is created and dropped when
 * the program is released, so only the window being drawn holds one.
 */
@UnstableApi
internal class TransitionMotionEffect(
  private val type: String,
  private val width: Int,
  private val height: Int,
  private val background: Int,
  private val priorImage: File?,
  private val progress: (Long) -> Double
) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    TransitionMotionShaderProgram(
      useHdr, type, width, height, GeometryEffect.workingBackground(background), priorImage, progress
    )
}

@UnstableApi
private class TransitionMotionShaderProgram(
  useHdr: Boolean,
  private val type: String,
  private val width: Int,
  private val height: Int,
  private val background: FloatArray,
  priorImage: File?,
  private val progress: (Long) -> Double
) : BaseGlShaderProgram(useHdr, 1) {
  private val program: GlProgram
  private var priorTexture: Int? = null
  private var released = false

  init {
    // Read before any GL object exists, so a picture that cannot be read leaves nothing behind.
    val picture = priorImage?.let(::decode)
    try {
      val created = try {
        GlProgram(VERTEX_SHADER, FRAGMENT_SHADER)
      } catch (failure: GlUtil.GlException) {
        throw VideoFrameProcessingException(failure)
      }
      try {
        created.setBufferAttribute(
          "aFramePosition", GlUtil.getNormalizedCoordinateBounds(), GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE
        )
        priorTexture = picture?.let(::upload)
      } catch (failure: Exception) {
        try {
          created.delete()
        } catch (error: GlUtil.GlException) {
          failure.addSuppressed(error)
        }
        throw if (failure is VideoFrameProcessingException) failure else VideoFrameProcessingException(failure)
      }
      program = created
    } finally {
      picture?.recycle()
    }
  }

  override fun configure(inputWidth: Int, inputHeight: Int): Size = Size(width, height)

  override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
    try {
      val p = progress(presentationTimeUs)
      // M7: the integer boundary and offsets come from TransitionMotionMath as they are.
      val frame = checkNotNull(TransitionMotionMath.frame(type, p, width, height)) { "Not a motion type: $type" }
      program.use()
      program.setSamplerTexIdUniform("uCurrent", inputTexId, 0)
      program.setSamplerTexIdUniform("uPrior", priorTexture ?: inputTexId, 1)
      program.setFloatUniform("uHasPrior", if (priorTexture == null) 0f else 1f)
      program.setFloatsUniform("uBackground", background)
      program.setFloatsUniform("uSize", floatArrayOf(width.toFloat(), height.toFloat()))
      program.setFloatUniform("uProgress", p.toFloat())
      program.setFloatsUniform(
        "uPriorMove", floatArrayOf(frame.priorDx.toFloat(), frame.priorDy.toFloat(), frame.priorScale.toFloat())
      )
      program.setFloatsUniform(
        "uCurrentMove",
        floatArrayOf(frame.currentDx.toFloat(), frame.currentDy.toFloat(), frame.currentScale.toFloat())
      )
      program.setFloatsUniform(
        "uReveal", floatArrayOf(
          frame.revealX0.toFloat(), frame.revealY0.toFloat(), frame.revealX1.toFloat(), frame.revealY1.toFloat()
        )
      )
      program.setFloatUniform("uMix", frame.mix.toFloat())
      program.bindAttributesAndUniforms()
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
      GlUtil.checkGlError()
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure, presentationTimeUs)
    } catch (failure: IllegalStateException) {
      throw VideoFrameProcessingException(failure, presentationTimeUs)
    }
  }

  // Same contract as GeometryEffect: the output pool, then our own GL objects, reporting the first failure.
  override fun release() {
    if (released) return
    released = true
    var failure: VideoFrameProcessingException? = null
    try {
      super.release()
    } catch (error: VideoFrameProcessingException) {
      failure = error
    }
    priorTexture?.let { GLES20.glDeleteTextures(1, intArrayOf(it), 0) }
    priorTexture = null
    try {
      program.delete()
    } catch (error: GlUtil.GlException) {
      if (failure == null) failure = VideoFrameProcessingException(error) else failure.addSuppressed(error)
    }
    failure?.let { throw it }
  }

  // The Prior PNG is A's held frame, so failing to read it is the same input failure as for fade (M4).
  private fun decode(image: File): Bitmap {
    val bitmap = try {
      BitmapFactory.decodeFile(image.path)
    } catch (failure: Exception) {
      throw VideoFrameProcessingException(
        ExportFailure("E_INPUT_UNREADABLE", "Cannot read the transition picture", failure)
      )
    } ?: throw VideoFrameProcessingException(ExportFailure("E_INPUT_UNREADABLE", "Cannot read the transition picture"))
    if (bitmap.width != width || bitmap.height != height) {
      bitmap.recycle()
      throw VideoFrameProcessingException(IllegalStateException("Transition picture is not output-sized"))
    }
    return bitmap
  }

  // Deletes the texture again if anything after its creation fails.
  private fun upload(bitmap: Bitmap): Int {
    val id = IntArray(1)
    GLES20.glGenTextures(1, id, 0)
    try {
      GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, id[0])
      // Linear with clamped edges is the bilinear sampling of SPEC §4.6, edge pixels repeated.
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
      GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)
      GlUtil.checkGlError()
      return id[0]
    } catch (failure: Throwable) {
      // Any failure after glGenTextures (GL_OUT_OF_MEMORY, an Error from the driver) frees the handle.
      GLES20.glDeleteTextures(1, id, 0)
      throw failure
    }
  }

  private companion object {
    const val VERTEX_SHADER = """
attribute vec4 aFramePosition;
void main() {
  gl_Position = aFramePosition;
}
"""

    // SPEC §4.7 in pixels with a top-left origin. gl_FragCoord is bottom-left based, so y is flipped once,
    // here (M6). The rest only maps a top-left source point onto each texture's own row order: a frame
    // texture starts with the bottom row, the uploaded Prior bitmap with the top one.
    const val FRAGMENT_SHADER = """
precision highp float;
uniform sampler2D uCurrent;
uniform sampler2D uPrior;
uniform float uHasPrior;
uniform vec4 uBackground;
uniform vec2 uSize;
uniform float uProgress;
uniform vec3 uPriorMove;
uniform vec3 uCurrentMove;
uniform vec4 uReveal;
uniform float uMix;
highp vec2 sourcePoint(vec3 move, highp vec2 pixel) {
  highp vec2 center = uSize * 0.5;
  return center + ((pixel + 0.5) - center) / move.z - move.xy;
}
vec4 prior(highp vec2 source) {
  if (uHasPrior < 0.5) return uBackground;
  return texture2D(uPrior, source / uSize);
}
vec4 current(highp vec2 source) {
  return texture2D(uCurrent, vec2(source.x / uSize.x, 1.0 - source.y / uSize.y));
}
void main() {
  highp vec2 pixel = floor(vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y));
  if (uProgress <= 0.0) {
    gl_FragColor = prior(pixel + 0.5);
    return;
  }
  if (uProgress >= 1.0) {
    gl_FragColor = current(pixel + 0.5);
    return;
  }
  vec4 before = prior(sourcePoint(uPriorMove, pixel));
  if (pixel.x < uReveal.x || pixel.x >= uReveal.z || pixel.y < uReveal.y || pixel.y >= uReveal.w) {
    gl_FragColor = before;
    return;
  }
  vec4 after = current(sourcePoint(uCurrentMove, pixel));
  gl_FragColor = uMix >= 1.0 ? after : mix(before, after, uMix);
}
"""
  }
}

/** SPEC §4.7 step 4 on packed, opaque ARGB pixels in row order, for renderFrame (M5). */
internal object TransitionMotionPixels {
  fun composite(
    prior: IntArray, current: IntArray, width: Int, height: Int, type: String, progress: Double,
    checkCancelled: () -> Unit = {}
  ): IntArray {
    require(prior.size == width * height && current.size == width * height)
    if (progress <= 0.0) return prior.copyOf()
    if (progress >= 1.0) return current.copyOf()
    val frame = requireNotNull(TransitionMotionMath.frame(type, progress, width, height)) { "Not a motion type: $type" }
    val out = IntArray(width * height)
    val before = DoubleArray(3)
    val after = DoubleArray(3)
    for (y in 0 until height) {
      checkCancelled()
      for (x in 0 until width) {
        val (pu, pv) = TransitionMotionMath.sourcePoint(
          frame.priorDx, frame.priorDy, frame.priorScale, width, height, x, y
        )
        sample(prior, width, height, pu, pv, before)
        if (!TransitionMotionMath.reveals(frame, x, y)) {
          out[y * width + x] = pack(before)
          continue
        }
        val (cu, cv) = TransitionMotionMath.sourcePoint(
          frame.currentDx, frame.currentDy, frame.currentScale, width, height, x, y
        )
        sample(current, width, height, cu, cv, after)
        if (frame.mix >= 1.0) {
          out[y * width + x] = pack(after)
        } else {
          for (c in 0 until 3) before[c] = TransitionMath.mix(before[c], after[c], frame.mix)
          out[y * width + x] = pack(before)
        }
      }
    }
    return out
  }

  // SPEC §4.6, per channel, in the operation order written there.
  private fun sample(image: IntArray, width: Int, height: Int, u: Double, v: Double, into: DoubleArray) {
    val fx = u - 0.5
    val fy = v - 0.5
    val x0 = floor(fx)
    val y0 = floor(fy)
    val tx = fx - x0
    val ty = fy - y0
    val xa = x0.toInt().coerceIn(0, width - 1)
    val xb = (x0.toInt() + 1).coerceIn(0, width - 1)
    val ya = y0.toInt().coerceIn(0, height - 1)
    val yb = (y0.toInt() + 1).coerceIn(0, height - 1)
    val aa = image[ya * width + xa]
    val ba = image[ya * width + xb]
    val ab = image[yb * width + xa]
    val bb = image[yb * width + xb]
    for (c in 0 until 3) {
      val shift = 16 - 8 * c
      val iaa = ((aa shr shift) and 0xFF).toDouble()
      val iba = ((ba shr shift) and 0xFF).toDouble()
      val iab = ((ab shr shift) and 0xFF).toDouble()
      val ibb = ((bb shr shift) and 0xFF).toDouble()
      val top = iaa + (iba - iaa) * tx
      val bot = iab + (ibb - iab) * tx
      into[c] = top + (bot - top) * ty
    }
  }

  private fun pack(rgb: DoubleArray): Int {
    fun channel(value: Double): Int = value.roundToInt().coerceIn(0, 255)
    return (0xFF shl 24) or (channel(rgb[0]) shl 16) or (channel(rgb[1]) shl 8) or channel(rgb[2])
  }
}

/**
 * Draws `bitmap` through `effects` off screen and reads the output-sized result back upright, in the
 * chain's code values: the same pass FrameRenderer uses for a still. Blocks the calling thread, which
 * must not be a Media3 GL thread, and gives up when `checkCancelled` throws.
 */
@UnstableApi
internal object TransitionPriorPicture {
  fun render(context: Context, bitmap: Bitmap, effects: List<Effect>, checkCancelled: () -> Unit): Bitmap {
    val listener = Executors.newSingleThreadExecutor()
    val result = AtomicReference<Result<Bitmap>?>(null)
    val done = CountDownLatch(1)
    fun settle(value: Result<Bitmap>) {
      if (result.compareAndSet(null, value)) done.countDown() else value.getOrNull()?.recycle()
    }
    val processorRef = AtomicReference<VideoFrameProcessor?>(null)
    var taken = false
    try {
      val processor = DefaultVideoFrameProcessor.Factory.Builder()
        .setTextureOutput({ producer, texture, timestamp, _ ->
          try {
            GlUtil.focusFramebufferUsingCurrentContext(texture.fboId, texture.width, texture.height)
            val pixels = ByteBuffer.allocateDirect(Math.multiplyExact(
              Math.multiplyExact(texture.width, texture.height), 4
            ))
            GLES20.glReadPixels(0, 0, texture.width, texture.height, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels)
            GlUtil.checkGlError()
            val picture = Bitmap.createBitmap(texture.width, texture.height, Bitmap.Config.ARGB_8888)
            picture.copyPixelsFromBuffer(pixels)
            settle(Result.success(picture))
          } catch (error: Exception) {
            settle(Result.failure(error))
          } finally {
            producer.releaseOutputTexture(timestamp)
          }
        }, 1)
        .build()
        .create(context, DebugViewProvider.NONE, ColorInfo.SDR_BT709_LIMITED, true, listener,
          object : VideoFrameProcessor.Listener {
            override fun onInputStreamRegistered(inputType: Int, format: Format, effects: List<Effect>) {
              try {
                val created = checkNotNull(processorRef.get())
                check(created.queueInputBitmap(bitmap, ConstantRateTimestampIterator(1_000_000L, 1f)))
                created.signalEndOfInput()
              } catch (error: Exception) {
                settle(Result.failure(error))
              }
            }

            override fun onError(exception: VideoFrameProcessingException) {
              settle(Result.failure(exception))
            }
          })
      processorRef.set(processor)
      val format = Format.Builder().setWidth(bitmap.width).setHeight(bitmap.height)
        .setColorInfo(ColorInfo.SRGB_BT709_FULL).build()
      // Readback starts with the bottom row, so flip once to read the picture upright.
      val flipForReadback = MatrixTransformation { Matrix().apply { setScale(1f, -1f) } }
      processor.registerInputStream(VideoFrameProcessor.INPUT_TYPE_BITMAP, format, effects + flipForReadback, 0)
      while (!done.await(50, TimeUnit.MILLISECONDS)) checkCancelled()
      val picture = checkNotNull(result.get()).getOrThrow()
      taken = true
      return picture
    } finally {
      runCatching { processorRef.get()?.release() }
      listener.shutdown()
      // A picture that arrives after a failure or cancellation is nobody's.
      if (!taken) result.getAndSet(Result.failure(IllegalStateException("Abandoned")))?.getOrNull()?.recycle()
    }
  }
}
