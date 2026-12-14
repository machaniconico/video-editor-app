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
 * fx.blend on export (SPEC 7.3): the compositor lays the video layers out as the tiles of [atlas], and this
 * composition-level pass composites them into the width x height output. Tile 0 is layer 0 (opaque); tile n is layer n
 * over transparent, i.e. premultiplied. [spans] lists, for layers 1..k bottom first, the blend mode by output time.
 */
@UnstableApi
internal class BlendCompositeEffect(
  private val atlas: BlendMath.Atlas,
  private val spans: List<List<BlendMath.Span>>,
  private val width: Int,
  private val height: Int
) : GlEffect {
  init {
    require(spans.size == atlas.tiles.size - 1) { "One span list per layer above layer 0" }
  }

  override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram =
    BlendCompositeProgram(useHdr, atlas, spans, width, height)
}

@UnstableApi
private class BlendCompositeProgram(
  useHdr: Boolean,
  private val atlas: BlendMath.Atlas,
  private val spans: List<List<BlendMath.Span>>,
  private val width: Int,
  private val height: Int
) : BaseGlShaderProgram(useHdr, 1) {
  private val program: GlProgram = createProgram()

  override fun configure(inputWidth: Int, inputHeight: Int): Size {
    if (inputWidth != atlas.width || inputHeight != atlas.height) {
      throw VideoFrameProcessingException(
        "Blend atlas is ${inputWidth}x$inputHeight, expected ${atlas.width}x${atlas.height}"
      )
    }
    return Size(width, height)
  }

  override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
    try {
      program.use()
      program.setSamplerTexIdUniform("uAtlas", inputTexId, 0)
      program.setFloatsUniform("uAtlasSize", floatArrayOf(atlas.width.toFloat(), atlas.height.toFloat()))
      program.setFloatsUniform("uOutputSize", floatArrayOf(width.toFloat(), height.toFloat()))
      program.setFloatUniform("uLayers", atlas.tiles.size.toFloat())
      for (layer in 1 until MAX_TILES) {
        // Unused layers keep a valid tile origin and no mode; the shader never composites them.
        val tile = atlas.tiles.getOrNull(layer) ?: atlas.tiles[0]
        program.setFloatsUniform("uTile$layer", floatArrayOf(tile.x.toFloat(), tile.y.toFloat()))
        val mode = spans.getOrNull(layer - 1)?.let { BlendMath.modeAt(it, presentationTimeUs) }
        program.setFloatUniform("uMode$layer", BlendGlsl.code(mode))
      }
      program.bindAttributesAndUniforms()
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
      GlUtil.checkGlError()
    } catch (failure: GlUtil.GlException) {
      throw VideoFrameProcessingException(failure, presentationTimeUs)
    }
  }

  // Same contract as GeometryShaderProgram: free the output texture pool, then the program, reporting the first failure.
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

  // An atlas the GPU cannot hold, or a shader that does not build, fails the export (SPEC D17): never a normal picture.
  private fun createProgram(): GlProgram {
    val limit = IntArray(1)
    GLES20.glGetIntegerv(GLES20.GL_MAX_TEXTURE_SIZE, limit, 0)
    if (limit[0] <= 0 || atlas.width > limit[0] || atlas.height > limit[0]) {
      throw VideoFrameProcessingException(
        "Blend atlas ${atlas.width}x${atlas.height} exceeds GL_MAX_TEXTURE_SIZE ${limit[0]}"
      )
    }
    val created = try {
      GlProgram(VERTEX_SHADER, FRAGMENT_SHADER)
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
    const val MAX_TILES = LayerMath.MAX_LAYERS

    const val VERTEX_SHADER = """
attribute vec4 aFramePosition;
void main() {
  gl_Position = aFramePosition;
}
"""

    // Tiles are in atlas pixels with a top-left origin. gl_FragCoord is bottom-left based, and the atlas texture keeps
    // its top row at t = 1, so each output pixel reads the texel center of the same pixel in every tile.
    val FRAGMENT_SHADER = """
precision highp float;
uniform sampler2D uAtlas;
uniform vec2 uAtlasSize;
uniform vec2 uOutputSize;
uniform float uLayers;
uniform vec2 uTile1;
uniform vec2 uTile2;
uniform vec2 uTile3;
uniform float uMode1;
uniform float uMode2;
uniform float uMode3;
""" + BlendGlsl.FUNCTIONS + """
vec4 tile(vec2 origin) {
  highp vec2 pixel = vec2(gl_FragCoord.x, uOutputSize.y - gl_FragCoord.y);
  highp vec2 atlasPixel = origin + pixel;
  return texture2D(uAtlas, vec2(atlasPixel.x / uAtlasSize.x, 1.0 - atlasPixel.y / uAtlasSize.y));
}
vec3 composite(vec3 c, vec4 t, float mode) {
  float a = t.a;
  if (a <= 0.0) return c;
  if (mode < 0.5) return c * (1.0 - a) + t.rgb;
  return c * (1.0 - a) + a * blendColor(mode, c, clamp(t.rgb / a, 0.0, 1.0));
}
void main() {
  vec3 c = tile(vec2(0.0)).rgb;
  if (uLayers > 1.5) c = composite(c, tile(uTile1), uMode1);
  if (uLayers > 2.5) c = composite(c, tile(uTile2), uMode2);
  if (uLayers > 3.5) c = composite(c, tile(uTile3), uMode3);
  gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
}
"""
  }
}
