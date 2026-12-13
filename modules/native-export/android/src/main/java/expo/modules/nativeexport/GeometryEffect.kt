package expo.modules.nativeexport

import android.content.Context
import android.graphics.Color
import android.opengl.GLES20
import androidx.media3.common.VideoFrameProcessingException
import androidx.media3.common.util.GlProgram
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.BaseGlShaderProgram
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram

/**
 * RenderPlan v2 crop, flip and contain in one pass. Output is always exactly outWidth x outHeight,
 * so the composition-level Presentation is an identity for these items. `geom` may be null: a plain
 * video or hold item inside a v2 plan still needs the same contain fit and the plan background.
 */
@UnstableApi
internal class GeometryEffect(
  private val geom: Geom?,
  private val outWidth: Int,
  private val outHeight: Int,
  private val background: Int,
  private val transform: ((Long) -> TransformState)? = null,
  // The input is a premultiplied chroma-keyed picture: composite it over the background with its alpha.
  private val keyed: Boolean = false,
  private val opacity: (Long) -> Float = { 1f }
) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    GeometryShaderProgram(useHdr, geom, outWidth, outHeight, workingBackground(background), transform, opacity, keyed)

  companion object {
    // The SDR background is written as is, with no transfer function conversion. The encoder drops
    // alpha, so the result is the 8-bit rounded premultiplied color with alpha 1.
    internal fun workingBackground(argb: Int): FloatArray {
      val alpha = Color.alpha(argb)
      fun channel(value: Int): Float = ((value * alpha + 127) / 255) / 255f
      return floatArrayOf(channel(Color.red(argb)), channel(Color.green(argb)), channel(Color.blue(argb)), 1f)
    }
  }
}

@UnstableApi
private class GeometryShaderProgram(
  useHdr: Boolean,
  private val geom: Geom?,
  private val outWidth: Int,
  private val outHeight: Int,
  private val background: FloatArray,
  private val transform: ((Long) -> TransformState)?,
  private val opacity: (Long) -> Float,
  private val keyed: Boolean
) : BaseGlShaderProgram(useHdr, 1) {
  private val program: GlProgram = createProgram()
  private var inputWidth = -1
  private var inputHeight = -1
  private var crop = FloatArray(4)
  private var dest = FloatArray(4)
  private val rotationScale = floatArrayOf(1f, 0f, 1f)
  private val translation = FloatArray(2)

  // Layout depends on the actual oriented input size, which can differ per item (and for the EOF-hold
  // bitmap). Media3 calls this for every frame, so only recompute when the size changes.
  override fun configure(inputWidth: Int, inputHeight: Int): Size {
    if (inputWidth != this.inputWidth || inputHeight != this.inputHeight) {
      val layout = GeomMath.layout(inputWidth, inputHeight, geom, outWidth, outHeight)
      crop = floatArrayOf(
        layout.crop.x.toFloat(), layout.crop.y.toFloat(), layout.crop.width.toFloat(), layout.crop.height.toFloat()
      )
      dest = floatArrayOf(
        layout.dest.x.toFloat(), layout.dest.y.toFloat(), layout.dest.width.toFloat(), layout.dest.height.toFloat()
      )
      this.inputWidth = inputWidth
      this.inputHeight = inputHeight
    }
    return Size(outWidth, outHeight)
  }

  override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
    try {
      program.use()
      program.setSamplerTexIdUniform("uTexSampler", inputTexId, 0)
      program.setFloatsUniform("uInputSize", floatArrayOf(inputWidth.toFloat(), inputHeight.toFloat()))
      program.setFloatsUniform("uOutputSize", floatArrayOf(outWidth.toFloat(), outHeight.toFloat()))
      program.setFloatsUniform("uCrop", crop)
      program.setFloatsUniform("uDest", dest)
      program.setFloatsUniform(
        "uFlip", floatArrayOf(if (geom?.flipH == true) 1f else 0f, if (geom?.flipV == true) 1f else 0f)
      )
      program.setFloatsUniform("uBackground", background)
      program.setFloatUniform("uOpacity", opacity(presentationTimeUs))
      transform?.invoke(presentationTimeUs)?.let { state ->
        val (cosine, sine) = TransformMath.unitRotation(state.rotation)
        rotationScale[0] = cosine.toFloat()
        rotationScale[1] = sine.toFloat()
        rotationScale[2] = state.scale.toFloat()
        translation[0] = (state.x * outWidth).toFloat()
        translation[1] = (state.y * outHeight).toFloat()
      }
      program.setFloatUniform("uHasTransform", if (transform == null) 0f else 1f)
      program.setFloatsUniform("uRotationScale", rotationScale)
      program.setFloatsUniform("uTranslation", translation)
      program.bindAttributesAndUniforms()
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
      GlUtil.checkGlError()
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure, presentationTimeUs)
    }
  }

  // Same contract as the base class: free the output texture pool, then our own GL object, and report
  // the first failure without skipping the second step.
  override fun release() {
    var failure: VideoFrameProcessingException? = null
    try {
      super.release()
    } catch (error: VideoFrameProcessingException) {
      failure = error
    }
    try {
      program.delete()
    } catch (error: GlUtil.GlException) {
      if (failure == null) failure = VideoFrameProcessingException(error) else failure.addSuppressed(error)
    }
    failure?.let { throw it }
  }

  private fun createProgram(): GlProgram {
    val created = try {
      GlProgram(VERTEX_SHADER, if (keyed) KEYED_FRAGMENT_SHADER else FRAGMENT_SHADER)
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure)
    }
    try {
      created.setBufferAttribute(
        "aFramePosition", GlUtil.getNormalizedCoordinateBounds(), GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE
      )
    } catch (failure: Exception) {
      deleteQuietly(created, failure)
      throw if (failure is VideoFrameProcessingException) failure else VideoFrameProcessingException(failure)
    }
    return created
  }

  private fun deleteQuietly(created: GlProgram, primary: Throwable) {
    try {
      created.delete()
    } catch (error: GlUtil.GlException) {
      primary.addSuppressed(error)
    }
  }

  private companion object {
    const val VERTEX_SHADER = """
attribute vec4 aFramePosition;
void main() {
  gl_Position = aFramePosition;
}
"""

    // Everything is in pixels with a top-left origin, evaluated at the pixel center. gl_FragCoord is
    // bottom-left based, so y is flipped once on the way in; the source is flipped back once when it
    // becomes a texture coordinate (texture y = 1 - sourceY / height). Regions are half-open.
    const val FRAGMENT_SHADER = """
precision highp float;
uniform sampler2D uTexSampler;
uniform vec2 uInputSize;
uniform vec2 uOutputSize;
uniform vec4 uCrop;
uniform vec4 uDest;
uniform vec2 uFlip;
uniform vec4 uBackground;
uniform float uOpacity;
uniform float uHasTransform;
uniform vec3 uRotationScale;
uniform vec2 uTranslation;
void main() {
  highp vec2 pixel = vec2(gl_FragCoord.x, uOutputSize.y - gl_FragCoord.y);
  if (uHasTransform > 0.0) {
    if (uRotationScale.z <= 0.0) {
      gl_FragColor = uBackground;
      return;
    }
    // Undo translation, clockwise rotation, and scale before sampling the fitted picture.
    highp vec2 center = uOutputSize * 0.5;
    highp vec2 delta = pixel - center - uTranslation;
    highp float cosine = uRotationScale.x;
    highp float sine = uRotationScale.y;
    pixel = center + vec2(cosine * delta.x + sine * delta.y,
                          cosine * delta.y - sine * delta.x) / uRotationScale.z;
  }
  highp vec2 destEnd = uDest.xy + uDest.zw;
  if (uOpacity == 0.0 || uDest.z <= 0.0 || uDest.w <= 0.0 ||
      pixel.x < uDest.x || pixel.x >= destEnd.x || pixel.y < uDest.y || pixel.y >= destEnd.y) {
    gl_FragColor = uBackground;
    return;
  }
  highp vec2 uv = (pixel - uDest.xy) / uDest.zw;
  if (uFlip.x > 0.5) uv.x = 1.0 - uv.x;
  if (uFlip.y > 0.5) uv.y = 1.0 - uv.y;
  highp vec2 source = uCrop.xy + uv * uCrop.zw;
  // The normative continuous sourcePoint map is sampled exactly; only ordinary texture filtering applies.
  vec4 picture = texture2D(uTexSampler, vec2(source.x / uInputSize.x, 1.0 - source.y / uInputSize.y));
  gl_FragColor = uOpacity == 1.0 ? picture : mix(uBackground, picture, uOpacity);
}
"""

    // FRAGMENT_SHADER with only the final output changed: the premultiplied picture over the opaque background.
    val KEYED_FRAGMENT_SHADER = FRAGMENT_SHADER.replace(
      "gl_FragColor = uOpacity == 1.0 ? picture : mix(uBackground, picture, uOpacity);",
      "gl_FragColor = vec4(picture.rgb * uOpacity + uBackground.rgb * (1.0 - picture.a * uOpacity), 1.0);"
    ).also { check(it != FRAGMENT_SHADER) }
  }
}
