package expo.modules.nativeexport

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

// audio.duck wiring of AudioFxProcessor (SPEC .omc/plans/render-plan-v2-audio-duck-spec.md sections 8.3 and 11.3: AD-A-14, AD-A-15).
// Frozen RED suite written from the SPEC only: the processor passes `segment.duck` to AudioFxMath.process and keeps the frame
// counting, the carried partial frame, onFlush / onReset and the run sharing as they are.
// Expected baseline failure: compile errors on DuckPoint / AudioDuck / Segment(duck =) / AudioFxMath.process(duck).
@UnstableApi
class AudioDuckProcessorChunkTest {
  private val voice = AudioEq(3.0, -2.0, 4.0)
  private val fade = AudioFade(0.0, 1.0, 0.05, 0.05)

  // g == 1 up to 0.05 s, 0.25 from 0.1 s to 0.2 s, back to 1 at 0.25 s: the data below (0.25 s at 48 kHz) crosses every knee.
  private val duck = AudioDuck(
    listOf(DuckPoint(0.0, 1.0), DuckPoint(0.05, 1.0), DuckPoint(0.1, 0.25), DuckPoint(0.2, 0.25), DuckPoint(0.25, 1.0), DuckPoint(1.0, 1.0))
  )

  private val stereo16 = AudioProcessor.AudioFormat(48000, 2, C.ENCODING_PCM_16BIT)
  private val stereoFloat = AudioProcessor.AudioFormat(48000, 2, C.ENCODING_PCM_FLOAT)
  private val monoFloat22k = AudioProcessor.AudioFormat(22050, 1, C.ENCODING_PCM_FLOAT)

  private fun segment(eq: AudioEq? = null, fadeIn: AudioFade? = null, duckIn: AudioDuck? = duck) =
    Segment("x", 0.0, 1.0, 0.0, 1.0, 1.0, eq = eq, fade = fadeIn, duck = duckIn)

  private fun configured(segment: Segment, format: AudioProcessor.AudioFormat) =
    AudioFxProcessor(segment, AudioFxRun(), startsRun = true).also { it.configure(format); it.flush() }

  private fun feed(p: AudioFxProcessor, chunk: ByteArray): ByteArray {
    val input = ByteBuffer.allocateDirect(chunk.size).order(ByteOrder.nativeOrder())
    input.put(chunk).flip()
    p.queueInput(input)
    assertEquals("input fully consumed", 0, input.remaining())
    val output = p.output
    return ByteArray(output.remaining()).also { output.get(it) }
  }

  /** The concatenated output of feeding `data` in pieces of `size` bytes. */
  private fun fed(p: AudioFxProcessor, data: ByteArray, size: Int): ByteArray {
    val out = ByteArrayOutputStream()
    var at = 0
    while (at < data.size) {
      val end = minOf(at + size, data.size)
      out.write(feed(p, data.copyOfRange(at, end)))
      at = end
    }
    return out.toByteArray()
  }

  private fun stereo16Data(frames: Int): ByteArray {
    val buffer = ByteBuffer.allocate(frames * 4).order(ByteOrder.nativeOrder())
    for (i in 0 until frames) {
      buffer.putShort((Math.sin(i * 0.07) * 12000).toInt().toShort())
      buffer.putShort((Math.cos(i * 0.031) * 9000).toInt().toShort())
    }
    return buffer.array()
  }

  private fun floatData(frames: Int, channels: Int): ByteArray {
    val buffer = ByteBuffer.allocate(frames * channels * 4).order(ByteOrder.nativeOrder())
    for (i in 0 until frames) {
      buffer.putFloat((Math.sin(i * 0.07) * 0.5).toFloat())
      if (channels == 2) buffer.putFloat((Math.cos(i * 0.031) * 0.4).toFloat())
    }
    return buffer.array()
  }

  /** What AudioFxMath.process gives for the whole stream in one call, from frame 0 (the specification of the processor). */
  private fun expected(segment: Segment, data: ByteArray, float: Boolean, channels: Int, sampleRate: Int): ByteArray {
    val input = ByteBuffer.wrap(data).order(ByteOrder.nativeOrder())
    val output = ByteBuffer.allocate(data.size).order(ByteOrder.nativeOrder())
    val biquads = segment.eq?.let { AudioFxMath.biquads(it, sampleRate.toDouble()) }
    val frames = AudioFxMath.process(
      input, output, float, channels, sampleRate, 0L, segment.start, biquads, segment.fade, AudioFxMath.EqState(channels), segment.duck
    )
    assertEquals(data.size / ((if (float) 4 else 2) * channels), frames)
    return output.array().copyOf(frames * (if (float) 4 else 2) * channels)
  }

  // --- AD-A-14: duck only, chunking --------------------------------------------------------------------------------

  @Test fun AD_A_14_duckOnlySixteenBitStereoSplitsMatchWhole() {
    val data = stereo16Data(12000)
    val seg = segment()
    val want = expected(seg, data, float = false, channels = 2, sampleRate = 48000)
    assertEquals(data.size, want.size)
    assertFalse("the duck really changes the signal", want.contentEquals(data))
    // One frame at a time, 7 bytes at a time (a frame is cut in the middle), 4096 bytes at a time, and all at once.
    for (size in listOf(4, 7, 4096, data.size)) {
      val out = fed(configured(seg, stereo16), data, size)
      assertEquals("chunk $size: size", want.size, out.size)
      assertArrayEquals("chunk $size", want, out)
    }
  }

  @Test fun AD_A_14_duckOnlyFloatStereoSplitsMatchWhole() {
    val data = floatData(12000, 2)
    val seg = segment()
    val want = expected(seg, data, float = true, channels = 2, sampleRate = 48000)
    assertEquals(data.size, want.size)
    assertFalse("the duck really changes the signal", want.contentEquals(data))
    for (size in listOf(8, 7, 4096, data.size)) {
      val out = fed(configured(seg, stereoFloat), data, size)
      assertEquals("chunk $size: size", want.size, out.size)
      assertArrayEquals("chunk $size", want, out)
    }
  }

  // --- AD-A-15: state ------------------------------------------------------------------------------------------------

  @Test fun AD_A_15_flushRestartsTheEnvelopeFromSegmentStart() {
    for ((format, float, data) in listOf(
      Triple(stereo16, false, stereo16Data(12000)),
      Triple(stereoFloat, true, floatData(12000, 2))
    )) {
      val seg = segment()
      val want = expected(seg, data, float, 2, 48000)
      assertFalse("float=$float: the duck really changes the signal", want.contentEquals(data))

      val p = configured(seg, format)
      val first = fed(p, data, 4096)
      assertArrayEquals("float=$float: first pass", want, first)
      p.flush()
      val second = fed(p, data, 4096)
      assertArrayEquals("float=$float: after flush() the same input gives the same output", first, second)

      // Without a flush the frame counter keeps going (0.25 s onward, where g == 1), so the test above is not vacuous.
      val continued = configured(seg, format)
      fed(continued, data, 4096)
      assertFalse("float=$float: without flush the envelope continues", want.contentEquals(fed(continued, data, 4096)))
    }
  }

  @Test fun AD_A_15_newFormatSetsTheTimeStepAfterFlush() {
    val seg = segment()
    val old = stereo16Data(3000)
    val p = configured(seg, stereo16)
    feed(p, old)
    // The staged format takes effect at flush() (22.05 kHz mono float): time now advances in 1 / 22050 s.
    p.configure(monoFloat22k)
    p.flush()
    val mono = floatData(5000, 1)
    val want = expected(seg, mono, float = true, channels = 1, sampleRate = 22050)
    assertFalse("the duck really changes the signal", want.contentEquals(mono))
    for (size in listOf(4, 7, 4096, mono.size)) {
      val q = configured(seg, stereo16)
      feed(q, old)
      q.configure(monoFloat22k)
      q.flush()
      assertArrayEquals("chunk $size", want, fed(q, mono, size))
    }
    assertArrayEquals("whole", want, feed(p, mono))
    // The same data read as 48 kHz would be ducked at other frames, so the rate really is the new one.
    assertFalse("48 kHz would differ", want.contentEquals(expected(seg, mono, float = true, channels = 1, sampleRate = 48000)))
  }

  @Test fun AD_A_15_eqFadeAndDuckTogetherAreChunkInvariant() {
    val seg = segment(eq = voice, fadeIn = fade)
    for ((format, float, data) in listOf(
      Triple(stereo16, false, stereo16Data(12000)),
      Triple(stereoFloat, true, floatData(12000, 2))
    )) {
      val want = expected(seg, data, float, 2, 48000)
      assertFalse("float=$float: the effects really change the signal", want.contentEquals(data))
      val frameBytes = (if (float) 4 else 2) * 2
      for (size in listOf(frameBytes, 7, 4096, data.size)) {
        assertArrayEquals("float=$float chunk $size", want, fed(configured(seg, format), data, size))
      }
      // A flush brings the EQ state and the envelope back to the start.
      val p = configured(seg, format)
      val first = fed(p, data, 4096)
      p.flush()
      assertArrayEquals("float=$float: flush() restarts EQ, fade and duck", first, fed(p, data, 7))
    }
  }
}
