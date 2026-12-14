package expo.modules.nativeexport

import android.opengl.GLES20
import androidx.media3.common.GlObjectsProvider
import androidx.media3.common.GlTextureInfo
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.GlShaderProgram

// A shader program that samples a second texture (the LUT of SingleColorLut) leaves GL_TEXTURE1 active after it draws.
// The layers of a multi-layer export share one GL context, and Media3 binds decoder frames (SurfaceTexture
// updateTexImage) and new textures on whatever unit is active, so a later frame of another layer lands on unit 1 and
// the base layer showed the overlay's raw frames (LM-DV-07). After each draw, unbind unit 1 and make unit 0 active
// again, which is the state every other program of the export leaves behind.
@UnstableApi
internal class TextureUnitRestoringProgram(
  private val delegate: GlShaderProgram,
  private val restore: () -> Unit = ::resetTextureUnits
) : GlShaderProgram by delegate {
  override fun queueInputFrame(glObjectsProvider: GlObjectsProvider, inputTexture: GlTextureInfo, presentationTimeUs: Long) {
    try {
      delegate.queueInputFrame(glObjectsProvider, inputTexture, presentationTimeUs)
    } finally {
      restore()
    }
  }

  companion object {
    fun resetTextureUnits() {
      GLES20.glActiveTexture(GLES20.GL_TEXTURE1)
      GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, 0)
      GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
    }
  }
}
