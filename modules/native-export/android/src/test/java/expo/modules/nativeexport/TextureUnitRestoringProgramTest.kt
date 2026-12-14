package expo.modules.nativeexport

import androidx.media3.common.GlObjectsProvider
import androidx.media3.common.GlTextureInfo
import androidx.media3.common.util.UnstableApi
import androidx.media3.effect.GlShaderProgram
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test
import java.lang.reflect.Proxy

// LM-DV-07: the look program of an overlay must hand the shared GL context back with texture unit 0 active.
@UnstableApi
class TextureUnitRestoringProgramTest {
  private val calls = mutableListOf<String>()
  private val texture = GlTextureInfo(7, -1, -1, 4, 4)
  private val provider = Proxy.newProxyInstance(
    GlObjectsProvider::class.java.classLoader, arrayOf(GlObjectsProvider::class.java)
  ) { _, _, _ -> error("unused") } as GlObjectsProvider

  // Records every call; `draw` runs inside queueInputFrame.
  private fun delegate(draw: () -> Unit = {}): GlShaderProgram = Proxy.newProxyInstance(
    GlShaderProgram::class.java.classLoader, arrayOf(GlShaderProgram::class.java)
  ) { _, method, args ->
    calls.add(method.name)
    if (method.name == "queueInputFrame") {
      assertSame(provider, args[0])
      assertSame(texture, args[1])
      assertEquals(33L, args[2])
      draw()
    }
    null
  } as GlShaderProgram

  @Test fun restoresTheTextureUnitAfterEveryDraw() {
    val program = TextureUnitRestoringProgram(delegate()) { calls.add("restore") }
    program.queueInputFrame(provider, texture, 33L)
    program.queueInputFrame(provider, texture, 33L)
    assertEquals(listOf("queueInputFrame", "restore", "queueInputFrame", "restore"), calls)
  }

  @Test fun restoresTheTextureUnitWhenTheDrawFails() {
    val program = TextureUnitRestoringProgram(delegate { throw IllegalStateException("draw") }) { calls.add("restore") }
    try {
      program.queueInputFrame(provider, texture, 33L)
      fail("expected the draw failure")
    } catch (expected: IllegalStateException) {
      assertEquals("draw", expected.message)
    }
    assertEquals(listOf("queueInputFrame", "restore"), calls)
  }

  @Test fun forwardsTheOtherCallsWithoutRestoring() {
    val program = TextureUnitRestoringProgram(delegate()) { calls.add("restore") }
    program.releaseOutputFrame(texture)
    program.signalEndOfCurrentInputStream()
    program.flush()
    program.release()
    assertEquals(listOf("releaseOutputFrame", "signalEndOfCurrentInputStream", "flush", "release"), calls)
  }
}
