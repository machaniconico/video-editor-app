package expo.modules.nativeexport

import android.content.Context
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
 * RenderPlan v2 `fx.chroma`: ChromaKeyMath.shade per texel. Outputs the STRAIGHT (r', g', b', alpha) at the
 * input size, so a look can still grade the despilled color. ChromaPremultiplyEffect follows the look.
 */
@UnstableApi
internal class ChromaKeyEffect(private val uniforms: ChromaKeyMath.Uniforms) : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    PixelShaderProgram(useHdr, KEY_SHADER) { program ->
      program.setFloatsUniform(
        "uKey", floatArrayOf(uniforms.keyY.toFloat(), uniforms.keyCb.toFloat(), uniforms.keyCr.toFloat())
      )
      program.setFloatUniform("uChromaScale", uniforms.chromaScale.toFloat())
      program.setFloatUniform("uAchromaticWeight", uniforms.achromaticWeight.toFloat())
      program.setFloatUniform("uLumaWeight", uniforms.lumaWeight.toFloat())
      program.setFloatUniform("uSimilarity", uniforms.similarity.toFloat())
      program.setFloatUniform("uSmoothness", uniforms.smoothness.toFloat())
      program.setFloatUniform("uSpill", uniforms.spill.toFloat())
      program.setFloatUniform("uInverseChromaSquared", uniforms.inverseChromaSquared.toFloat())
      program.setFloatsUniform(
        "uOffset",
        floatArrayOf(uniforms.redOffset.toFloat(), uniforms.greenOffset.toFloat(), uniforms.blueOffset.toFloat())
      )
    }

  private companion object {
    // A transcription of ChromaKeyMath.shade. The source alpha is taken as 1.
    const val KEY_SHADER = """
precision highp float;
uniform sampler2D uTexSampler;
uniform vec2 uSize;
uniform vec3 uKey;
uniform float uChromaScale;
uniform float uAchromaticWeight;
uniform float uLumaWeight;
uniform float uSimilarity;
uniform float uSmoothness;
uniform float uSpill;
uniform float uInverseChromaSquared;
uniform vec3 uOffset;
vec3 ycbcr(vec3 c) {
  float y = c.g + 0.299 * (c.r - c.g) + 0.114 * (c.b - c.g);
  return vec3(y, (c.b - y) / 1.772, (c.r - y) / 1.402);
}
float limit(float c, float o, float current) {
  if (o > 0.0) return min(current, c / o);
  if (o < 0.0) return min(current, (1.0 - c) / (-o));
  return current;
}
void main() {
  vec3 rgb = texture2D(uTexSampler, gl_FragCoord.xy / uSize).rgb;
  vec3 ycc = ycbcr(rgb);
  float delta = ycc.x - uKey.x;
  float side = max(delta < 0.0 ? uKey.x : 1.0 - uKey.x, 0.05);
  float gain = min(2.5, uAchromaticWeight + (1.0 - uAchromaticWeight) / side);
  float luma = delta * gain * uLumaWeight;
  vec2 chromaDelta = (ycc.yz - uKey.yz) * uChromaScale;
  float d = clamp(sqrt(dot(chromaDelta, chromaDelta) + luma * luma), 0.0, 1.0);
  float alpha;
  if (d <= uSimilarity) {
    alpha = 0.0;
  } else if (uSmoothness == 0.0) {
    alpha = 1.0;
  } else {
    float t = clamp((d - uSimilarity) / uSmoothness, 0.0, 1.0);
    alpha = t * t * (3.0 - 2.0 * t);
  }
  if (uSpill != 0.0) {
    float along = ycc.y * uKey.y + ycc.z * uKey.z;
    float across = abs(ycc.y * uKey.z - ycc.z * uKey.y);
    float scale = max(0.0, along - across) * uInverseChromaSquared * uSpill;
    scale = limit(rgb.r, uOffset.r, scale);
    scale = limit(rgb.g, uOffset.g, scale);
    scale = limit(rgb.b, uOffset.b, scale);
    rgb = clamp(rgb - scale * uOffset, 0.0, 1.0);
  }
  gl_FragColor = vec4(rgb, alpha);
}
"""
  }
}

/** Turns the straight keyed picture into the premultiplied (rgb * a, a) that GeometryEffect(keyed) resamples. */
@UnstableApi
internal class ChromaPremultiplyEffect : GlEffect {
  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    PixelShaderProgram(useHdr, PREMULTIPLY_SHADER) {}

  private companion object {
    const val PREMULTIPLY_SHADER = """
precision highp float;
uniform sampler2D uTexSampler;
uniform vec2 uSize;
void main() {
  vec4 color = texture2D(uTexSampler, gl_FragCoord.xy / uSize);
  gl_FragColor = vec4(color.rgb * color.a, color.a);
}
"""
  }
}

// One full-frame pass at the input size, texel for texel. A program that cannot be built or drawn surfaces
// as VideoFrameProcessingException, which the export reports as E_ENCODER.
@UnstableApi
private class PixelShaderProgram(
  useHdr: Boolean,
  fragmentShader: String,
  private val setUniforms: (GlProgram) -> Unit
) : BaseGlShaderProgram(useHdr, 1) {
  private val program: GlProgram = createProgram(fragmentShader)
  private var width = -1
  private var height = -1

  override fun configure(inputWidth: Int, inputHeight: Int): Size {
    width = inputWidth
    height = inputHeight
    return Size(inputWidth, inputHeight)
  }

  override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
    try {
      program.use()
      program.setSamplerTexIdUniform("uTexSampler", inputTexId, 0)
      program.setFloatsUniform("uSize", floatArrayOf(width.toFloat(), height.toFloat()))
      setUniforms(program)
      program.bindAttributesAndUniforms()
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
      GlUtil.checkGlError()
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure, presentationTimeUs)
    }
  }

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

  private fun createProgram(fragmentShader: String): GlProgram {
    val created = try {
      GlProgram(VERTEX_SHADER, fragmentShader)
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure)
    }
    try {
      created.setBufferAttribute(
        "aFramePosition", GlUtil.getNormalizedCoordinateBounds(), GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE
      )
    } catch (failure: Exception) {
      try {
        created.delete()
      } catch (error: GlUtil.GlException) {
        failure.addSuppressed(error)
      }
      throw if (failure is VideoFrameProcessingException) failure else VideoFrameProcessingException(failure)
    }
    return created
  }

  private companion object {
    const val VERTEX_SHADER = """
attribute vec4 aFramePosition;
void main() {
  gl_Position = aFramePosition;
}
"""
  }
}
