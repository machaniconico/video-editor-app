package expo.modules.nativeexport

import android.content.Context
import android.graphics.BitmapFactory
import android.opengl.GLES20
import android.opengl.GLUtils
import androidx.media3.common.GlObjectsProvider
import androidx.media3.common.GlTextureInfo
import androidx.media3.common.VideoFrameProcessingException
import androidx.media3.common.util.GlProgram
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

/**
 * Passes frames through until `fromUs`, then replaces each one, at its own size and timestamp, with the
 * picture in `image`. That picture holds the values DecoderFrameReader read, upright, and they are
 * written as they are: no transfer function applies, unlike for an image item. So it goes after the
 * timing effects and before the look and the geometry.
 *
 * The source can have no frame for a while, and the frame dropper can lose frames, so the hold may be
 * left without one. Frames of the held picture are then added at `slots`: one ahead of a first held
 * frame that comes too late, and, when the input ends, as many as it takes to reach the end of the item.
 *
 * A played frame at `heldPtsUs`, give or take a microsecond of rounding, is the held frame itself. It is
 * sent as it is, and the picture is on screen from then on, since every later frame either is it again or
 * is replaced: `fromUs` comes before the next source frame. So nothing is added ahead of a late one.
 *
 * None are added at the end if the last frame shows the held picture, neither of the last two frames was
 * an added one, and their spacing reaches the end of the item. Frames added earlier do not matter.
 * Padding would cut short the time the muxer gives the last frame, and with it the file.
 * No frame before the hold is added, dropped or retimed.
 *
 * The muxer writes the first video frame of a file at 0, whatever its timestamp. `opening` is given when
 * this item starts the file. If its first frame is then at or past `fromUs`, that frame is sent at 0,
 * with nothing added ahead of it, and the later effects still go by its own timestamp. It keeps its
 * picture if it comes before the held one in the source (`firstBeforeHeld`), since it is then on screen
 * before the hold, and shows the held picture otherwise.
 */
@UnstableApi
internal class HoldFrameEffect(
  private val image: File,
  private val fromUs: Long,
  private val slots: FreezeMath.HoldSlots,
  private val opening: OpeningFrameTime?,
  private val firstBeforeHeld: Boolean,
  // Where the held source frame plays in this item. Null matches no played frame.
  private val heldPtsUs: Long? = null
) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    HoldFrameShaderProgram(useHdr, image, fromUs, slots, opening, firstBeforeHeld, heldPtsUs)
}

// Remembers the timestamp of a frame that HoldFrameEffect moved to 0, for the later effects that go by
// time. Any other timestamp is returned unchanged, and so is 0 if no frame was moved. One per composition.
internal class OpeningFrameTime {
  private val originalUs = AtomicLong(0)

  fun movedToZero(ptsUs: Long) = originalUs.set(ptsUs)

  fun originalUs(ptsUs: Long): Long = if (ptsUs == 0L) originalUs.get() else ptsUs
}

// It has one output texture, so at most one of its frames is downstream at a time. Not a
// BaseGlShaderProgram, which draws only in answer to an input frame.
@UnstableApi
private class HoldFrameShaderProgram(
  private val useHdr: Boolean,
  image: File,
  private val fromUs: Long,
  private val slots: FreezeMath.HoldSlots,
  private val opening: OpeningFrameTime?,
  private val firstBeforeHeld: Boolean,
  private val heldPtsUs: Long?
) : GlShaderProgram {
  private class Input(val provider: GlObjectsProvider, val texture: GlTextureInfo, val ptsUs: Long)

  private val program: GlProgram
  // The bitmap is read back from its file here, so only one is in memory however many segments freeze.
  private val heldTexture: Int

  private lateinit var inputListener: GlShaderProgram.InputListener
  private lateinit var outputListener: GlShaderProgram.OutputListener
  private lateinit var errorListener: GlShaderProgram.ErrorListener
  private lateinit var errorExecutor: Executor

  private var output: GlTextureInfo? = null
  // Downstream has not released `output` yet.
  private var outputInUse = false
  // The input frame still to be drawn, because an added frame goes first or `output` is in use.
  private var pending: Input? = null
  // Upstream has been told to send a frame and has not done so.
  private var awaitingInput = false
  private var inputEnded = false
  // The timestamps of the last frame sent in this stream and of the one before it.
  private var lastUs: Long? = null
  private var previousUs: Long? = null
  // The last frame sent shows the held picture, whether it was played, replaced or added.
  private var heldOnScreen = false
  // The timestamp of the last frame sent in this stream with no input frame behind it.
  private var lastAddedUs: Long? = null

  init {
    try {
      program = GlProgram(VERTEX_SHADER, FRAGMENT_SHADER)
      program.setBufferAttribute(
        "aFramePosition", GlUtil.getNormalizedCoordinateBounds(), GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE
      )
      heldTexture = upload(image)
    } catch (failure: Exception) {
      throw VideoFrameProcessingException(failure)
    }
  }

  override fun setInputListener(inputListener: GlShaderProgram.InputListener) {
    this.inputListener = inputListener
    advance()
  }

  override fun setOutputListener(outputListener: GlShaderProgram.OutputListener) {
    this.outputListener = outputListener
  }

  override fun setErrorListener(errorListenerExecutor: Executor, errorListener: GlShaderProgram.ErrorListener) {
    this.errorExecutor = errorListenerExecutor
    this.errorListener = errorListener
  }

  override fun queueInputFrame(
    glObjectsProvider: GlObjectsProvider, inputTexture: GlTextureInfo, presentationTimeUs: Long
  ) {
    awaitingInput = false
    pending = Input(glObjectsProvider, inputTexture, presentationTimeUs)
    advance()
  }

  override fun releaseOutputFrame(outputTexture: GlTextureInfo) {
    if (outputTexture !== output) return
    outputInUse = false
    advance()
  }

  // Can come while a frame is pending or downstream, so the stream ends only once all of them are sent.
  override fun signalEndOfCurrentInputStream() {
    inputEnded = true
    advance()
  }

  override fun flush() {
    pending = null
    outputInUse = false
    awaitingInput = false
    resetStream()
    inputListener.onFlush()
    advance()
  }

  // Also the way out of a cancelled export: nothing here runs unless a callback asks for it.
  override fun release() {
    pending = null
    val texture = output
    output = null
    GLES20.glDeleteTextures(1, intArrayOf(heldTexture), 0)
    try {
      try {
        texture?.release()
      } finally {
        program.delete()
      }
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure)
    }
  }

  // Takes the next step that is possible now: send a frame, end the stream, or ask for input.
  private fun advance() {
    try {
      val input = pending
      if (input != null) {
        if (!outputInUse) sendFor(input)
      } else if (inputEnded) {
        endStream()
      } else if (!outputInUse && !awaitingInput) {
        awaitingInput = true
        inputListener.onReadyToAcceptInputFrame()
      }
    } catch (failure: Exception) {
      val error = failure as? VideoFrameProcessingException ?: VideoFrameProcessingException(failure)
      errorExecutor.execute { errorListener.onError(error) }
    }
  }

  // Sends the pending frame, or the added one that has to go ahead of it.
  private fun sendFor(input: Input) {
    val target = outputFor(input)
    // Set when this is the file's first frame and its timestamp is at or past the switch.
    val movedToZero = opening?.takeIf { lastUs == null && input.ptsUs >= fromUs }
    val held = input.ptsUs >= fromUs && (movedToZero == null || !firstBeforeHeld)
    // Nothing goes ahead of a frame moved to 0: the muxer would put the added one there instead.
    val addedUs = if (movedToZero == null && held && !heldOnScreen) slots.beforeLate(input.ptsUs, lastUs) else null
    if (addedUs != null) {
      sendAdded(target, addedUs)
      return
    }
    movedToZero?.movedToZero(input.ptsUs)
    draw(target, if (held) null else input.texture.texId)
    pending = null
    val showsHeld = held || (heldPtsUs != null && abs(input.ptsUs - heldPtsUs) <= 1)
    send(target, showsHeld, if (movedToZero != null) 0L else input.ptsUs)
    inputListener.onInputFrameProcessed(input.texture)
    if (inputEnded) endStream()
  }

  // Adds the frames the item still lacks, one each time `output` is free, and ends the stream right
  // after the last one, which stays in `output` until downstream releases it.
  private fun endStream() {
    endSlotUs()?.let { slotUs ->
      if (outputInUse) return
      val target = checkNotNull(output) { "No frame reached the freeze" }
      sendAdded(target, slotUs)
      if (!inputEnded || slots.next(slotUs) != null) return
    }
    resetStream()
    outputListener.onCurrentOutputStreamEnded()
  }

  // The next frame to add after the input has ended, or null when the item needs no more. The cadence
  // counts only if neither of the last two frames was added, so once filling starts here it goes on to
  // the end.
  private fun endSlotUs(): Long? {
    val last = lastUs
    val previous = previousUs
    val added = lastAddedUs
    // With a single frame there is no spacing to go by.
    val covered = heldOnScreen && last != null && previous != null &&
      (added == null || added < previous) && slots.cadenceReachesEnd(previous, last)
    return if (covered) null else slots.next(last)
  }

  private fun resetStream() {
    inputEnded = false
    lastUs = null
    previousUs = null
    heldOnScreen = false
    lastAddedUs = null
  }

  private fun sendAdded(target: GlTextureInfo, ptsUs: Long) {
    draw(target, null)
    lastAddedUs = ptsUs
    send(target, true, ptsUs)
  }

  private fun send(target: GlTextureInfo, showsHeld: Boolean, ptsUs: Long) {
    outputInUse = true
    previousUs = lastUs
    lastUs = ptsUs
    heldOnScreen = showsHeld
    outputListener.onOutputFrameAvailable(target, ptsUs)
  }

  private fun outputFor(input: Input): GlTextureInfo {
    val width = input.texture.width
    val height = input.texture.height
    output?.let {
      if (it.width == width && it.height == height) return it
      output = null
      it.release()
    }
    val texture = GlUtil.createTexture(width, height, useHdr)
    return input.provider.createBuffersForTexture(texture, width, height).also { output = it }
  }

  // Draws the frame in `playedTexture`, or the held picture when that is null.
  private fun draw(target: GlTextureInfo, playedTexture: Int?) {
    GlUtil.focusFramebufferUsingCurrentContext(target.fboId, target.width, target.height)
    GlUtil.clearFocusedBuffers()
    program.use()
    program.setSamplerTexIdUniform("uTexSampler", playedTexture ?: heldTexture, 0)
    program.setFloatsUniform("uSize", floatArrayOf(target.width.toFloat(), target.height.toFloat()))
    // A frame texture starts with the bottom row, the uploaded bitmap with the top one.
    program.setFloatsUniform("uRows", if (playedTexture == null) floatArrayOf(-1f, 1f) else floatArrayOf(1f, 0f))
    program.bindAttributesAndUniforms()
    GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
    GlUtil.checkGlError()
  }

  private fun upload(image: File): Int {
    val bitmap = checkNotNull(BitmapFactory.decodeFile(image.path)) { "Cannot read the held frame" }
    try {
      val id = IntArray(1)
      GLES20.glGenTextures(1, id, 0)
      GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, id[0])
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
      GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
      GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)
      GlUtil.checkGlError()
      return id[0]
    } finally {
      bitmap.recycle()
    }
  }

  private companion object {
    const val VERTEX_SHADER = """
attribute vec4 aFramePosition;
void main() {
  gl_Position = aFramePosition;
}
"""

    const val FRAGMENT_SHADER = """
precision highp float;
uniform sampler2D uTexSampler;
uniform vec2 uSize;
uniform vec2 uRows;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  gl_FragColor = texture2D(uTexSampler, vec2(uv.x, uRows.x * uv.y + uRows.y));
}
"""
  }
}
