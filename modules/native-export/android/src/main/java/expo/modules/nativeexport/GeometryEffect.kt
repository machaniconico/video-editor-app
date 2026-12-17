package expo.modules.nativeexport

import android.content.Context
import android.graphics.Bitmap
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

/** What GeometryEffect writes outside the fitted picture and under its translucent pixels (layer.multi SPEC 7.3). */
internal sealed class LayerBackdrop {
  /** Layer 0: the plan background. The shaders are the BASE ones. */
  object Color : LayerBackdrop()

  /** An export layer above layer 0: straight alpha for the compositor, transparent outside the picture. */
  object Transparent : LayerBackdrop()

  /** A renderFrame layer above layer 0: composited over the output-sized [bitmap] of the layers below. */
  class Picture(val bitmap: Bitmap) : LayerBackdrop()
}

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
  // Layer 0 keeps Color. Stays before `opacity` so the trailing-lambda call sites are unchanged.
  private val backdrop: LayerBackdrop = LayerBackdrop.Color,
  // fx.blend (SPEC 7.3): only with a Picture backdrop. Null keeps the BASE shaders. Stays before `opacity`, like
  // `backdrop`, so the trailing-lambda call sites are unchanged.
  private val blend: LayerBlend? = null,
  private val masks: List<SegmentMask>? = null,
  private val polyMasks: List<PolyMask>? = null,
  private val blur: SegmentBlur? = null,
  private val maskTime: (Long) -> Double = { it / 1_000_000.0 },
  private val opacity: (Long) -> Float = { 1f }
) : GlEffect {
  init {
    require(blend == null || backdrop is LayerBackdrop.Picture) { "A blend mode needs a Picture backdrop" }
  }

  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    GeometryShaderProgram(
      useHdr, geom, outWidth, outHeight, workingBackground(background), transform, opacity, keyed, backdrop, blend, masks, polyMasks, blur, maskTime
    )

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
  private val keyed: Boolean,
  private val backdrop: LayerBackdrop,
  private val blend: LayerBlend?,
  private val masks: List<SegmentMask>?,
  private val polyMasks: List<PolyMask>?,
  private val blur: SegmentBlur?,
  private val maskTime: (Long) -> Double
) : BaseGlShaderProgram(useHdr, 1) {
  private val rotated = masks?.any(MaskMath::usesKey) == true
  private var maskAspect = 1.0
  private val program: GlProgram = createProgram()
  // The backdrop picture of a Picture pass, uploaded once on the GL thread. 0 when there is none.
  private val backdropTexId: Int = createBackdropTexture()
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
      if (rotated || polyMasks != null) maskAspect = layout.dest.width / layout.dest.height
      try {
        // The fitted dimensions first become available here, including for EOF holds.
        blur?.let {
          val amount = when (it.mode) {
            BlurMode.GAUSSIAN -> BlurMath.gaussianStep(it.intensity, layout.dest.width, layout.dest.height)
            BlurMode.MOSAIC -> BlurMath.mosaicBlock(it.intensity, layout.dest.width, layout.dest.height)
          }
          program.setFloatUniform("uBlur", amount.toFloat())
        }
        polyMasks?.forEachIndexed { i, mask ->
          val u = MaskPolyMath.uniforms(mask, maskAspect)
          program.setFloatsUniform("uPolyOpt$i", floatArrayOf(
            u.band.toFloat(), if (u.inverted) 1f else 0f, u.aspect.toFloat()
          ))
          u.points.chunked(2).forEachIndexed { j, pair ->
            val a = pair.first()
            val b = pair.last()
            program.setFloatsUniform("uPoly${i}_$j", floatArrayOf(
              a.x.toFloat(), a.y.toFloat(), b.x.toFloat(), b.y.toFloat()
            ))
          }
        }
      } catch (failure: Exception) {
        throw VideoFrameProcessingException(failure)
      }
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
      when (backdrop) {
        LayerBackdrop.Color -> program.setFloatsUniform("uBackground", background)
        LayerBackdrop.Transparent -> Unit
        is LayerBackdrop.Picture -> program.setSamplerTexIdUniform("uBackdrop", backdropTexId, 1)
      }
      if (blend != null) program.setFloatUniform("uBlendMode", BlendGlsl.code(blend))
      program.setFloatUniform("uOpacity", opacity(presentationTimeUs))
      if (rotated) {
        val time = maskTime(presentationTimeUs)
        masks?.forEachIndexed { i, mask ->
          val u = MaskMath.uniforms(mask, time, maskAspect)
          program.setFloatsUniform("uMaskBox$i", floatArrayOf(
            u.cx.toFloat(), u.cy.toFloat(), u.hw.toFloat(), u.hh.toFloat()
          ))
          program.setFloatsUniform("uMaskOpt$i", floatArrayOf(
            u.feather.toFloat(), if (u.ellipse) 1f else 0f, if (u.inverted) 1f else 0f
          ))
          program.setFloatsUniform("uMaskRot$i", floatArrayOf(u.rc.toFloat(), u.rx.toFloat(), u.ry.toFloat()))
        }
      }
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
    if (backdropTexId != 0) {
      try {
        GlUtil.deleteTexture(backdropTexId)
      } catch (error: GlUtil.GlException) {
        if (failure == null) failure = VideoFrameProcessingException(error) else failure.addSuppressed(error)
      }
    }
    failure?.let { throw it }
  }

  private fun createBackdropTexture(): Int {
    val picture = (backdrop as? LayerBackdrop.Picture)?.bitmap ?: return 0
    return try {
      check(picture.width == outWidth && picture.height == outHeight && !picture.isRecycled)
      GlUtil.createTexture(picture)
    } catch (failure: Exception) {
      deleteQuietly(program, failure)
      throw if (failure is VideoFrameProcessingException) failure else VideoFrameProcessingException(failure)
    }
  }

  private fun createProgram(): GlProgram {
    val created = try {
      val fragment = when (backdrop) {
        LayerBackdrop.Color -> if (keyed) KEYED_FRAGMENT_SHADER else FRAGMENT_SHADER
        LayerBackdrop.Transparent -> TRANSPARENT_FRAGMENT_SHADER
        is LayerBackdrop.Picture -> if (blend != null) BLEND_PICTURE_FRAGMENT_SHADER else PICTURE_FRAGMENT_SHADER
      }
      val base = if (masks == null) fragment else maskedFragment(fragment, masks.size, rotated)
      val masked = if (polyMasks == null) base else MaskPolyGlsl.fragment(base, polyMasks.map { it.points.size }, masks != null)
      val source = if (blur == null) masked else BlurGlsl.fragment(masked, blur.mode, blur.target == BlurTarget.MASK)
      GlProgram(VERTEX_SHADER, source)
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure)
    }
    try {
      // Static segments keep their original one-time upload.
      if (!rotated) masks?.forEachIndexed { i, mask ->
        val u = MaskMath.uniforms(mask)
        created.setFloatsUniform("uMaskBox$i", floatArrayOf(
          u.cx.toFloat(), u.cy.toFloat(), u.hw.toFloat(), u.hh.toFloat()
        ))
        created.setFloatsUniform("uMaskOpt$i", floatArrayOf(
          u.feather.toFloat(), if (u.ellipse) 1f else 0f, if (u.inverted) 1f else 0f
        ))
      }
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

    private const val FINAL_OUTPUT = "gl_FragColor = uOpacity == 1.0 ? picture : mix(uBackground, picture, uOpacity);"
    private const val BACKGROUND_OUTPUT = "gl_FragColor = uBackground;"

    private fun String.replacing(old: String, new: String): String =
      replace(old, new).also { check(it != this) }

    // Keep the fitted coordinates before flip and attenuate the sampled premultiplied picture
    // before any backdrop-specific output, including conversion to straight colour.
    private fun maskedFragment(base: String, count: Int, rotated: Boolean): String {
      require(count in 1..MaskMath.MAX_MASKS)
      val declarations = (0 until count).joinToString("\n") {
        "uniform vec4 uMaskBox$it;\nuniform vec3 uMaskOpt$it;" +
          if (rotated) "\nuniform vec3 uMaskRot$it;" else ""
      }
      val product = (0 until count).joinToString(" * ") {
        if (rotated) "maskCoverageRotated(maskUv, uMaskBox$it, uMaskOpt$it, uMaskRot$it)"
        else "maskCoverage(maskUv, uMaskBox$it, uMaskOpt$it)"
      }
      val uv = "highp vec2 uv = (pixel - uDest.xy) / uDest.zw;"
      val sample = base.lineSequence().single { it.startsWith("  vec4 picture = texture2D(") }
      return base
        .replacing("void main() {", declarations + (if (rotated) MaskGlsl.ROTATED_FUNCTIONS else MaskGlsl.FUNCTIONS) + "void main() {")
        .replacing(uv, "$uv\n  highp vec2 maskUv = uv;")
        .replacing(sample, "$sample\n  picture *= $product;")
    }

    // FRAGMENT_SHADER for an export layer above layer 0. The input is premultiplied (or opaque); the output is the straight
    // form LayerMath.straight that the Media3 compositor blends with SRC_ALPHA / ONE_MINUS_SRC_ALPHA. Transparent outside.
    val TRANSPARENT_FRAGMENT_SHADER = FRAGMENT_SHADER
      .replacing("uniform vec4 uBackground;\n", "")
      .replacing(BACKGROUND_OUTPUT, "gl_FragColor = vec4(0.0);")
      .replacing(
        FINAL_OUTPUT,
        "gl_FragColor = picture.a > 0.0 ? vec4(picture.rgb / picture.a, picture.a * uOpacity) : vec4(0.0);"
      )
      .also { check("uBackground" !in it) }

    // FRAGMENT_SHADER for a renderFrame layer above layer 0: the premultiplied (or opaque) picture over the backdrop texel
    // of the same output pixel. The backdrop is an uploaded bitmap, so its row 0 (the top) is texture t = 0.
    val PICTURE_FRAGMENT_SHADER = FRAGMENT_SHADER
      .replacing(
        "uniform vec4 uBackground;\n",
        "uniform sampler2D uBackdrop;\n"
      )
      .replacing(
        "void main() {\n",
        "vec4 backdropTexel() {\n" +
          "  return texture2D(uBackdrop, vec2(gl_FragCoord.x / uOutputSize.x, 1.0 - gl_FragCoord.y / uOutputSize.y));\n" +
          "}\n" +
          "void main() {\n"
      )
      .replacing(BACKGROUND_OUTPUT, "gl_FragColor = backdropTexel();")
      .replacing(
        FINAL_OUTPUT,
        "gl_FragColor = vec4(picture.rgb * uOpacity + backdropTexel().rgb * (1.0 - picture.a * uOpacity), 1.0);"
      )
      .also { check("uBackground" !in it) }

    // PICTURE_FRAGMENT_SHADER with only the final output changed (fx.blend, SPEC 7.3): the straight colour of the picture
    // blended with the backdrop texel by the mode `uBlendMode`, weighted by the picture's alpha times the opacity.
    val BLEND_PICTURE_FRAGMENT_SHADER = PICTURE_FRAGMENT_SHADER
      .replacing(
        "vec4 backdropTexel() {\n",
        "uniform float uBlendMode;\n" + BlendGlsl.FUNCTIONS + "vec4 backdropTexel() {\n"
      )
      .replacing(
        "gl_FragColor = vec4(picture.rgb * uOpacity + backdropTexel().rgb * (1.0 - picture.a * uOpacity), 1.0);",
        "float a = picture.a * uOpacity;\n" +
          "  vec3 cs = picture.a > 0.0 ? clamp(picture.rgb / picture.a, 0.0, 1.0) : vec3(0.0);\n" +
          "  vec3 cb = backdropTexel().rgb;\n" +
          "  gl_FragColor = vec4(clamp(cb * (1.0 - a) + a * blendColor(uBlendMode, cb, cs), 0.0, 1.0), 1.0);"
      )
  }
}
