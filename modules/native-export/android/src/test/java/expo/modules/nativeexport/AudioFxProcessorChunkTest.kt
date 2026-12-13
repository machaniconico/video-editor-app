package expo.modules.nativeexport

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

// AudioFxProcessor wiring: partial frames carried across queueInput calls, and a new format applied only at flush.
@UnstableApi
class AudioFxProcessorChunkTest {
  private val voice = AudioEq(3.0, -2.0, 4.0)
  private val fade = AudioFade(0.0, 1.0, 0.0001, 0.0)

  private fun processor(eq: AudioEq? = voice, fadeIn: AudioFade? = fade) =
    AudioFxProcessor(Segment("x", 0.0, 1.0, 0.0, 1.0, 1.0, eq = eq, fade = fadeIn), AudioFxRun(), startsRun = true)

  private fun configured(format: AudioProcessor.AudioFormat, eq: AudioEq? = voice) =
    processor(eq).also { it.configure(format); it.flush() }

  private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }

  private fun feed(p: AudioFxProcessor, chunk: ByteArray): ByteArray {
    val input = ByteBuffer.allocateDirect(chunk.size).order(ByteOrder.nativeOrder())
    input.put(chunk).flip()
    p.queueInput(input)
    assertEquals("input fully consumed", 0, input.remaining())
    val output = p.output
    return ByteArray(output.remaining()).also { output.get(it) }
  }

  private val stereo16 = AudioProcessor.AudioFormat(48000, 2, C.ENCODING_PCM_16BIT)

  @Test fun pcm16StereoSplit6Then2MatchesWhole() {
    val data = bytes(0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x01)
    val whole = feed(configured(stereo16), data)
    assertEquals(8, whole.size)
    val split = configured(stereo16)
    val first = feed(split, data.copyOfRange(0, 6))
    val second = feed(split, data.copyOfRange(6, 8))
    assertEquals(4, first.size)
    assertEquals(4, second.size)
    assertArrayEquals(whole, first + second)
  }

  @Test fun everySplitOfSeveralFramesMatchesWhole() {
    val data = ByteArray(40) { (it * 37 + 11).toByte() }
    val whole = feed(configured(stereo16), data)
    assertEquals(40, whole.size)
    for (sizes in listOf(listOf(1, 1, 1, 1, 36), listOf(3, 5, 7, 11, 14), listOf(2, 2, 2, 34), listOf(39, 1))) {
      val p = configured(stereo16)
      var at = 0
      var out = ByteArray(0)
      for (size in sizes) {
        out += feed(p, data.copyOfRange(at, at + size))
        at += size
      }
      assertArrayEquals("split $sizes", whole, out)
    }
  }

  @Test fun floatMonoSplitMatchesWhole() {
    val format = AudioProcessor.AudioFormat(44100, 1, C.ENCODING_PCM_FLOAT)
    val samples = ByteBuffer.allocate(16).order(ByteOrder.nativeOrder())
    floatArrayOf(0.1f, -0.4f, 0.25f, 0.9f).forEach { samples.putFloat(it) }
    val data = samples.array()
    val whole = feed(configured(format), data)
    val p = configured(format)
    val split = feed(p, data.copyOfRange(0, 5)) + feed(p, data.copyOfRange(5, 6)) + feed(p, data.copyOfRange(6, 16))
    assertArrayEquals(whole, split)
  }

  @Test fun configureKeepsTheActiveFormatUntilFlush() {
    val data = bytes(0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x01)
    val expected = feed(configured(stereo16), data)
    val p = configured(stereo16)
    p.configure(AudioProcessor.AudioFormat(22050, 1, C.ENCODING_PCM_FLOAT))
    // Still the 16 bit stereo 48 kHz stream until flush promotes the staged format.
    assertArrayEquals(expected, feed(p, data))
    p.flush()
    val mono = ByteBuffer.allocate(8).order(ByteOrder.nativeOrder()).putFloat(0.5f).putFloat(-0.5f).array()
    val expectedMono = feed(configured(AudioProcessor.AudioFormat(22050, 1, C.ENCODING_PCM_FLOAT)), mono)
    assertArrayEquals(expectedMono, feed(p, mono))
  }

  @Test fun flushDropsACarriedPartialFrame() {
    val data = bytes(0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x01)
    val whole = feed(configured(stereo16), data)
    val p = configured(stereo16)
    assertEquals(0, feed(p, data.copyOfRange(0, 3)).size)
    p.flush()
    assertArrayEquals(whole, feed(p, data))
  }

  @Test fun processLeavesTrailingPartialFrameUnread() {
    val input = ByteBuffer.allocate(6).order(ByteOrder.nativeOrder())
    val output = ByteBuffer.allocate(6).order(ByteOrder.nativeOrder())
    val frames = AudioFxMath.process(input, output, false, 2, 48000, 0L, 0.0, null, null, AudioFxMath.EqState(2))
    assertEquals(1, frames)
    assertEquals(4, input.position())
    assertEquals(2, input.remaining())
  }
}
