package expo.modules.nativeexport

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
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

  // --- audio.pan (SPEC AP-A-15, AP-A-16) ---

  private fun panProcessor(pan: Double?, eq: AudioEq? = voice, fadeIn: AudioFade? = fade) =
    AudioFxProcessor(Segment("x", 0.0, 1.0, 0.0, 1.0, 1.0, eq = eq, fade = fadeIn, pan = pan), AudioFxRun(), startsRun = true)

  private fun panConfigured(format: AudioProcessor.AudioFormat, pan: Double?, eq: AudioEq? = voice, fadeIn: AudioFade? = fade) =
    panProcessor(pan, eq, fadeIn).also { it.configure(format); it.flush() }

  private val stereoFloat = AudioProcessor.AudioFormat(48000, 2, C.ENCODING_PCM_FLOAT)

  private fun floatStereoBytes(frames: Int): ByteArray {
    val buffer = ByteBuffer.allocate(frames * 8).order(ByteOrder.nativeOrder())
    for (i in 0 until frames) {
      buffer.putFloat((0.8 * Math.sin(2 * Math.PI * 440 * i / 48000)).toFloat())
      buffer.putFloat((0.6 * Math.cos(2 * Math.PI * 97 * i / 48000) - 0.1).toFloat())
    }
    return buffer.array()
  }

  private fun feedInSizes(p: AudioFxProcessor, data: ByteArray, sizes: List<Int>): ByteArray {
    assertEquals("the split covers the data", data.size, sizes.sum())
    var at = 0
    var out = ByteArray(0)
    for (size in sizes) {
      out += feed(p, data.copyOfRange(at, at + size))
      at += size
    }
    return out
  }

  @Test fun AP_A_15_splitInsideAFrameWithPanMatchesWhole() {
    // 16 bit stereo: 40 bytes = 10 frames of 4 bytes. Float stereo: 40 frames of 8 bytes = 320 bytes.
    val data16 = ByteArray(40) { (it * 37 + 11).toByte() }
    val dataFloat = floatStereoBytes(40)
    val splits16 = listOf(listOf(1, 1, 1, 1, 36), listOf(3, 5, 7, 11, 14), listOf(2, 2, 2, 34), listOf(39, 1), listOf(6, 34))
    val splitsFloat = listOf(listOf(1, 7, 8, 304), listOf(3, 5, 7, 11, 14, 280), listOf(319, 1), listOf(4, 4, 4, 4, 304), listOf(12, 308))
    for (pan in listOf(0.5, -0.37, 1.0)) {
      for ((eq, fadeIn) in listOf<Pair<AudioEq?, AudioFade?>>(voice to fade, null to null)) {
        val whole16 = feed(panConfigured(stereo16, pan, eq, fadeIn), data16)
        assertEquals(40, whole16.size)
        for (sizes in splits16) {
          assertArrayEquals("16 bit pan=$pan eq=${eq != null} split $sizes", whole16, feedInSizes(panConfigured(stereo16, pan, eq, fadeIn), data16, sizes))
        }
        val wholeFloat = feed(panConfigured(stereoFloat, pan, eq, fadeIn), dataFloat)
        assertEquals(320, wholeFloat.size)
        for (sizes in splitsFloat) {
          assertArrayEquals(
            "float pan=$pan eq=${eq != null} split $sizes", wholeFloat, feedInSizes(panConfigured(stereoFloat, pan, eq, fadeIn), dataFloat, sizes)
          )
        }
      }
    }

    // The pan really is applied by the processor: full left silences the right channel of the 16 bit stream, in whole and in pieces.
    val left = feed(panConfigured(stereo16, -1.0, null, null), data16)
    val leftSplit = feedInSizes(panConfigured(stereo16, -1.0, null, null), data16, listOf(3, 5, 7, 11, 14))
    assertArrayEquals(left, leftSplit)
    for (frame in 0 until 10) {
      assertEquals("right sample of frame $frame", 0, left[frame * 4 + 2].toInt())
      assertEquals("right sample of frame $frame", 0, left[frame * 4 + 3].toInt())
    }
    assertTrue("the left channel is not silent", left.indices.any { it % 4 < 2 && left[it].toInt() != 0 })
    // And it differs from the same stream without a pan.
    val unpanned = feed(panConfigured(stereo16, null, null, null), data16)
    assertTrue("pan changes the output", !unpanned.contentEquals(left))
  }

  @Test fun AP_A_16_panWithMonoFormatIsUnhandled() {
    val monoFormats = listOf(
      AudioProcessor.AudioFormat(48000, 1, C.ENCODING_PCM_16BIT),
      AudioProcessor.AudioFormat(44100, 1, C.ENCODING_PCM_FLOAT)
    )
    for (format in monoFormats) {
      try {
        panProcessor(0.5).configure(format)
        fail("encoding ${format.encoding}: expected UnhandledAudioFormatException")
      } catch (expected: AudioProcessor.UnhandledAudioFormatException) {
        // A pan never passes a one channel stream through.
      }
      try {
        panProcessor(-1.0, null, null).configure(format)
        fail("encoding ${format.encoding} (pan only): expected UnhandledAudioFormatException")
      } catch (expected: AudioProcessor.UnhandledAudioFormatException) {
        // As above.
      }
      // Without a pan the same mono format stays fine.
      panProcessor(null).configure(format)
    }
    // More than two channels are refused as well.
    try {
      panProcessor(0.5).configure(AudioProcessor.AudioFormat(48000, 3, C.ENCODING_PCM_16BIT))
      fail("3 channels: expected UnhandledAudioFormatException")
    } catch (expected: AudioProcessor.UnhandledAudioFormatException) {
      // As above.
    }
    // Two channels configure.
    panProcessor(0.5).configure(stereo16)
    panProcessor(0.5).configure(stereoFloat)
  }
}
