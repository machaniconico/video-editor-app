package expo.modules.nativeexport

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import kotlin.random.Random

class WavEncodeMathTest {
  private fun failureCode(block: () -> Unit): String {
    try {
      block()
    } catch (failure: ExportFailure) {
      return failure.code
    }
    fail("Expected ExportFailure")
    return ""
  }

  private fun bytes(vararg values: Int) = ByteArray(values.size) { values[it].toByte() }

  // --- header ----------------------------------------------------------------------------------

  @Test fun headerBytesAreExact() {
    val expected = bytes(
      0x52, 0x49, 0x46, 0x46, 0x24, 0x7D, 0x00, 0x00, // "RIFF", 36 + 32000
      0x57, 0x41, 0x56, 0x45, 0x66, 0x6D, 0x74, 0x20, // "WAVE", "fmt "
      0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, // fmt size 16, PCM, mono
      0x80, 0x3E, 0x00, 0x00, 0x00, 0x7D, 0x00, 0x00, // 16000 Hz, byteRate 32000
      0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61, // blockAlign 2, 16 bits, "data"
      0x00, 0x7D, 0x00, 0x00, // data size 32000
    )
    assertArrayEquals(expected, WavEncodeMath.header(32_000, 16_000))
  }

  @Test fun headerForEmptyData() {
    val header = WavEncodeMath.header(0, 48_000)
    assertEquals(44, header.size)
    assertArrayEquals(bytes(36, 0, 0, 0), header.copyOfRange(4, 8))
    assertArrayEquals(bytes(0x80, 0xBB, 0, 0), header.copyOfRange(24, 28))
    assertArrayEquals(bytes(0x00, 0x77, 0x01, 0), header.copyOfRange(28, 32))
    assertArrayEquals(bytes(0, 0, 0, 0), header.copyOfRange(40, 44))
  }

  // --- validation ------------------------------------------------------------------------------

  @Test fun sampleRateBoundaries() {
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, 1.0, 7_999.0) })
    assertEquals(8_000, WavEncodeMath.validate(0.0, 1.0, 8_000.0).sampleRate)
    assertEquals(48_000, WavEncodeMath.validate(0.0, 1.0, 48_000.0).sampleRate)
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, 1.0, 48_001.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, 1.0, 16_000.5) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, 1.0, Double.NaN) })
  }

  @Test fun rangeBoundaries() {
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(Double.NaN, 1.0, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, Double.NaN, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, Double.POSITIVE_INFINITY, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(Double.NEGATIVE_INFINITY, 1.0, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(-0.001, 1.0, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(1.0, 1.0, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(2.0, 1.0, 16_000.0) })
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(86_399.0, 86_400.001, 16_000.0) })

    val request = WavEncodeMath.validate(1.5, 2.25, 16_000.0)
    assertEquals(1_500_000L, request.startUs)
    assertEquals(2_250_000L, request.endUs)
    assertEquals(12_000L, request.frames)
    assertEquals(1L, WavEncodeMath.validate(0.0, 0.00001, 16_000.0).frames) // ceil of 0.16
  }

  @Test fun capBoundary() {
    // 44 + 16_777_194 * 2 == 32 MiB exactly; durations are exact binary fractions at 8192 Hz.
    assertEquals(16_777_194L, WavEncodeMath.validate(0.0, 16_777_194 / 8_192.0, 8_192.0).frames)
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(0.0, 16_777_195 / 8_192.0, 8_192.0) })
    WavEncodeMath.checkCap(WavEncodeMath.MAX_WAV_BYTES - 44)
    assertEquals("E_OUTPUT_UNWRITABLE", failureCode { WavEncodeMath.checkCap(WavEncodeMath.MAX_WAV_BYTES - 43) })
  }

  // --- downmix ---------------------------------------------------------------------------------

  @Test fun downmixAveragesAndClamps() {
    val stereo = shortArrayOf(32767, 32767, -32768, -32768, 32767, -32768, 1, 2, -1, -2, 100, -100)
    assertArrayEquals(shortArrayOf(32767, -32768, 0, 2, -1, 0), WavEncodeMath.downmix(stereo, 6, 2))
    val threeChannels = shortArrayOf(32767, 32767, 32767, 3, 3, 4)
    assertArrayEquals(shortArrayOf(32767, 3), WavEncodeMath.downmix(threeChannels, 2, 3))
    assertArrayEquals(shortArrayOf(5, 6), WavEncodeMath.downmix(shortArrayOf(5, 6, 7), 2, 1))
  }

  @Test fun floatToPcm16Clamps() {
    assertEquals(32767.toShort(), WavEncodeMath.floatToPcm16(1f))
    assertEquals((-32768).toShort(), WavEncodeMath.floatToPcm16(-1f))
    assertEquals(32767.toShort(), WavEncodeMath.floatToPcm16(2f))
    assertEquals((-32768).toShort(), WavEncodeMath.floatToPcm16(-2f))
    assertEquals(0.toShort(), WavEncodeMath.floatToPcm16(Float.NaN))
    assertEquals(16384.toShort(), WavEncodeMath.floatToPcm16(0.5f)) // round(16383.5)
  }

  // --- resampler -------------------------------------------------------------------------------

  private fun ramp(count: Int) = ShortArray(count) { ((it * 37) % 65536 - 32768).toShort() }

  private fun oneShot(input: ShortArray, src: Int, dst: Int): ShortArray {
    val resampler = WavEncodeMath.Resampler(src, dst)
    return resampler.process(input) + resampler.flush()
  }

  private fun chunked(input: ShortArray, src: Int, dst: Int, seed: Int): ShortArray {
    val random = Random(seed)
    val resampler = WavEncodeMath.Resampler(src, dst)
    var out = ShortArray(0)
    var at = 0
    while (at < input.size) {
      val size = minOf(input.size - at, random.nextInt(0, 700))
      out += resampler.process(input.copyOfRange(at, at + size))
      at += size
    }
    return out + resampler.flush()
  }

  @Test fun resamplerIsIdentityAtEqualRates() {
    val input = ramp(1_000)
    assertArrayEquals(input, oneShot(input, 16_000, 16_000))
    assertArrayEquals(input, chunked(input, 16_000, 16_000, 1))
  }

  @Test fun resamplerDecimates48kTo16k() {
    val input = ramp(48_000)
    val out = oneShot(input, 48_000, 16_000)
    assertEquals(16_000, out.size)
    for (k in out.indices) assertEquals(input[k * 3], out[k])
  }

  @Test fun resamplerInterpolatesUpsampling() {
    val out = oneShot(shortArrayOf(0, 300, 600), 16_000, 48_000)
    assertArrayEquals(shortArrayOf(0, 100, 200, 300, 400, 500, 600, 600, 600), out)
  }

  @Test fun resamplerChunkedMatchesOneShot() {
    val input = ShortArray(20_000) { (Math.sin(it * 0.05) * 20_000).toInt().toShort() }
    for ((src, dst) in listOf(44_100 to 16_000, 48_000 to 16_000, 22_050 to 48_000, 8_000 to 8_000, 32_000 to 44_100)) {
      val expected = oneShot(input, src, dst)
      for (seed in 1..5) {
        val actual = chunked(input, src, dst, seed)
        assertEquals("$src->$dst length", expected.size, actual.size)
        for (i in expected.indices) {
          assertTrue("$src->$dst at $i", Math.abs(expected[i] - actual[i]) <= 1)
        }
      }
      // Output length is ceil(n * dst / src).
      assertEquals(Math.ceil(input.size.toDouble() * dst / src).toInt(), expected.size)
    }
  }

  @Test fun resamplerEmptyInput() {
    val resampler = WavEncodeMath.Resampler(44_100, 16_000)
    assertEquals(0, resampler.process(ShortArray(0)).size)
    assertEquals(0, resampler.flush().size)
  }

  // --- output path -----------------------------------------------------------------------------

  @Test fun resolvesFileUrisAndAbsolutePaths() {
    assertEquals("/data/user/0/app/cache/a.wav", WavEncodeMath.resolveOutputPath("file:///data/user/0/app/cache/a.wav"))
    assertEquals("/cache/a b.wav", WavEncodeMath.resolveOutputPath("file:///cache/a%20b.wav"))
    assertEquals("/cache/a.wav", WavEncodeMath.resolveOutputPath("/cache/a.wav"))
  }

  @Test fun acceptsLocalhostHostCaseInsensitively() {
    assertTrue(WavEncodeMath.isSameFile("file://localhost/cache/a.mp4", "/cache/a.mp4"))
    assertTrue(WavEncodeMath.isSameFile("FILE://LOCALHOST/cache/a.mp4", "/cache/a.mp4"))
    assertEquals("/cache/a.wav", WavEncodeMath.resolveOutputPath("file://localhost/cache/a.wav"))
    assertEquals("/cache/a.wav", WavEncodeMath.resolveOutputPath("FILE://LocalHost/cache/a.wav"))
  }

  @Test fun nonLocalhostHostKeepsRejection() {
    assertTrue(!WavEncodeMath.isSameFile("file://evil/cache/a.mp4", "/cache/a.mp4"))
    assertEquals(null, WavEncodeMath.inputFilePath("file://evil/cache/a.mp4"))
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.resolveOutputPath("file://evil/cache/a.wav") })
  }

  @Test fun rejectsOtherOutputs() {
    for (uri in listOf("content://media/external/a.wav", "https://x/a.wav", "relative/a.wav", "",
                       "file://host/a.wav", "file:///cache/", "file:")) {
      assertEquals(uri, "E_PLAN_INVALID", failureCode { WavEncodeMath.resolveOutputPath(uri) })
    }
  }

  // --- window ----------------------------------------------------------------------------------

  @Test fun windowTrimsToHalfOpenRange() {
    // 1000 Hz: frame i of a chunk at pts 0 sits at i ms. (Inputs moved from microseconds to seconds.)
    assertEquals(11 until 20, WavEncodeMath.window(0, 100, 1_000, 0.0105, 0.020))
    assertEquals(10 until 21, WavEncodeMath.window(0, 100, 1_000, 0.010, 0.020001))
    assertEquals(0 until 100, WavEncodeMath.window(50_000, 100, 1_000, 0.0, 1.0))
    assertEquals(0 until 5, WavEncodeMath.window(50_000, 100, 1_000, 0.0, 0.055))
    assertEquals(95 until 100, WavEncodeMath.window(0, 100, 1_000, 0.095, 1.0))
    assertTrue(WavEncodeMath.window(0, 100, 1_000, 0.1, 0.2).isEmpty())
    assertTrue(WavEncodeMath.window(200_000, 100, 1_000, 0.0, 0.2).isEmpty())
    assertTrue(WavEncodeMath.window(0, 0, 1_000, 0.0, 0.2).isEmpty())
    // 44.1 kHz: start 1 s falls between frames 44099 and 44100 relative to pts 0.
    assertEquals(44_100, WavEncodeMath.window(0, 50_000, 44_100, 1.0, 2.0).first)
    assertEquals(1, WavEncodeMath.window(0, 50_000, 44_100, 0.000001, 2.0).first)
  }

  @Test fun windowKeepsOneFrameRangeThatMicrosecondRoundingDrops() {
    // 1/16000 s = 62.5 us and 2/16000 s = 125 us: rounding to 63 / 125 us put both indices at 2.
    assertEquals(1 until 2, WavEncodeMath.window(0, 100, 16_000, 1.0 / 16_000.0, 2.0 / 16_000.0))
  }

  @Test fun windowKeepsFrameAtFloat64UlpBoundaryOneHourIn() {
    // At t = 3600 s the float64 ULP is ~4.5e-13, so (3600.000375 - 3600.0) * 16000 carries ~7e-9 of
    // error, more than the old 1e-9 tolerance: frame 6 of the chunk was dropped. Exact window is 6 until 7.
    assertEquals(6 until 7, WavEncodeMath.window(3_600_000_000L, 100, 16_000, 3600.000375, 3600.0004375))
    // Same boundary near the 24 h cap at 48 kHz: frames 3 until 4 (62.5 / 20.833 us offsets).
    assertEquals(3 until 4, WavEncodeMath.window(86_399_000_000L, 100, 48_000, 86399.0000625, 86399.000083333333))
  }

  // --- 32 MiB exact boundary ------------------------------------------------------------------

  @Test fun capBoundaryAtSixteenKhzDoesNotRoundUp() {
    // 9/16000 s .. +16_777_194/16000 s is exactly 16_777_194 frames == 33_554_432 bytes with header.
    val start = 0.0005625
    val end = 1048.5751875
    assertEquals(16_777_194L, WavEncodeMath.validate(start, end, 16_000.0).frames)
    assertEquals("E_PLAN_INVALID", failureCode { WavEncodeMath.validate(start, end + 1.0 / 16_000.0, 16_000.0) })
  }

  // --- input path / same-file ------------------------------------------------------------------

  @Test fun inputFilePathOnlyForLocalFiles() {
    assertEquals("/a/b.mp4", WavEncodeMath.inputFilePath("/a/b.mp4"))
    assertEquals("/a/b c.mp4", WavEncodeMath.inputFilePath("file:///a/b%20c.mp4"))
    assertEquals(null, WavEncodeMath.inputFilePath("content://media/external/video/1"))
    assertEquals(null, WavEncodeMath.inputFilePath("https://x/a.mp4"))
  }

  @Test fun isSameFileHandlesUnencodedSpaceInFileUri() {
    assertTrue(WavEncodeMath.isSameFile("file:///cache/a b.mp4", "/cache/a b.mp4"))
    assertTrue(WavEncodeMath.isSameFile("file:///cache/a%20b.mp4", "/cache/a b.mp4"))
    assertTrue(WavEncodeMath.isSameFile("FILE://localhost/cache/a b%E3%81%82.mp4?x#y", "/cache/a b\u3042.mp4"))
    assertEquals("/cache/a b%zz.mp4", WavEncodeMath.resolveOutputPath("file:///cache/a b%zz.mp4"))
  }

  @Test fun isSameFileKeepsSurrogatePairsInUnencodedFileUri() {
    assertTrue(WavEncodeMath.isSameFile("file:///cache/\uD83C\uDFAC a.mp4", "/cache/\uD83C\uDFAC a.mp4"))
    assertTrue(WavEncodeMath.isSameFile("file:///cache/\u3042\uD83C\uDFAC%20a.mp4", "/cache/\u3042\uD83C\uDFAC a.mp4"))
  }

  @Test fun singleSlashFileUriIsALocalFile() {
    assertTrue(WavEncodeMath.isSameFile("file:/cache/a.mp4", "/cache/a.mp4"))
    assertTrue(WavEncodeMath.isSameFile("FILE:/cache/a b.mp4", "/cache/a b.mp4"))
    assertEquals("/cache/a.mp4", WavEncodeMath.inputFilePath("file:/cache/a.mp4"))
    assertEquals("/cache/a b.wav", WavEncodeMath.resolveOutputPath("file:/cache/a b.wav"))
  }

  @Test fun isSameFileCanonicalizesInputAndOutput() {
    val dir = java.nio.file.Files.createTempDirectory("wavmath").toFile()
    try {
      val file = java.io.File(dir, "in.mp4").apply { writeText("x") }
      val indirect = dir.path + "/sub/../in.mp4"
      assertTrue(WavEncodeMath.isSameFile(file.path, indirect))
      assertTrue(WavEncodeMath.isSameFile("file://" + file.canonicalPath, file.path))
      assertTrue(!WavEncodeMath.isSameFile(file.path, dir.path + "/out.wav"))
      assertTrue(!WavEncodeMath.isSameFile("content://media/external/video/1", file.path))
    } finally {
      dir.deleteRecursively()
    }
  }

  // --- silence padding -------------------------------------------------------------------------

  @Test fun leadingOffsetPadsSilenceFrames() {
    assertEquals(32_000L, WavEncodeMath.silenceFramesBefore(2.0, 0.0, 0L, 16_000))
    assertEquals(16_000L, WavEncodeMath.silenceFramesBefore(5.0, 4.0, 0L, 16_000))
  }

  @Test fun internalGapPadsOnlyMissingFrames() {
    // 1 s of audio emitted at 16 kHz, next buffer starts at 1.5 s -> 8,000 frames of silence.
    assertEquals(8_000L, WavEncodeMath.silenceFramesBefore(1.5, 0.0, 16_000L, 16_000))
  }

  @Test fun noPaddingWhenWindowStartsAtOrBeforeCursor() {
    assertEquals(0L, WavEncodeMath.silenceFramesBefore(1.0, 0.0, 16_000L, 16_000))
    assertEquals(0L, WavEncodeMath.silenceFramesBefore(0.5, 0.0, 16_000L, 16_000))
    assertEquals(0L, WavEncodeMath.silenceFramesBefore(0.0, 0.0, 0L, 16_000))
  }

  // --- contiguous buffers must not gain false frames ---------------------------------------------

  // Mirrors the per-buffer loop in AudioWavExtractor.decode: gap detection counts the resampler's
  // pending tail, a real gap flushes it, pads silence and restarts the resampler phase.
  private fun decodeLike(src: Int, dst: Int, buffers: List<Pair<Double, ShortArray>>): ShortArray {
    var resampler = WavEncodeMath.Resampler(src, dst)
    var out = ShortArray(0)
    for ((startSec, samples) in buffers) {
      val gap = WavEncodeMath.gapFrames(startSec, 0.0, out.size + resampler.pendingFrames(), dst)
      if (gap > 0) {
        out += resampler.flush()
        out += ShortArray(gap.toInt())
        resampler = WavEncodeMath.Resampler(src, dst)
      }
      out += resampler.process(samples)
    }
    return out + resampler.flush()
  }

  @Test fun contiguous16kBuffersEmitNoSpuriousZero() {
    // [1, 2] at PTS 0 and [3, 4] at PTS 125 us (= 2 frames at 16 kHz), fed like the extractor does.
    val resampler = WavEncodeMath.Resampler(16_000, 16_000)
    var out = ShortArray(0)
    for ((ptsUs, samples) in listOf(0L to shortArrayOf(1, 2), 125L to shortArrayOf(3, 4))) {
      val silence = WavEncodeMath.silenceFramesBefore(ptsUs / 1_000_000.0, 0.0, out.size.toLong(), 16_000)
      assertEquals("silence before PTS $ptsUs", 0L, silence)
      out += resampler.process(samples)
    }
    out += resampler.flush()
    assertArrayEquals(shortArrayOf(1, 2, 3, 4), out)
  }

  @Test fun equalRatesPassThroughWithoutHoldingATail() {
    val resampler = WavEncodeMath.Resampler(16_000, 16_000)
    assertArrayEquals(shortArrayOf(7, 8, 9), resampler.process(shortArrayOf(7, 8, 9)))
    assertEquals(0L, resampler.pendingFrames())
    assertEquals(0, resampler.flush().size)
  }

  @Test fun pendingFramesMatchesWhatFlushEmits() {
    for ((src, dst) in listOf(16_000 to 48_000, 48_000 to 16_000, 44_100 to 16_000, 22_050 to 48_000)) {
      for (count in listOf(1, 2, 3, 4, 5, 7, 441)) {
        val resampler = WavEncodeMath.Resampler(src, dst)
        resampler.process(ramp(count))
        assertEquals("$src->$dst x$count", resampler.pendingFrames(), resampler.flush().size.toLong())
      }
    }
  }

  @Test fun contiguousBuffersAcrossRatesMatchOneShotWithoutPadding() {
    val input = ShortArray(3_000) { (Math.sin(it * 0.03) * 20_000).toInt().toShort() }
    for ((src, dst, chunk) in listOf(Triple(16_000, 48_000, 2), Triple(16_000, 48_000, 160), Triple(44_100, 16_000, 441),
                                     Triple(48_000, 16_000, 4), Triple(22_050, 48_000, 7))) {
      val buffers = (input.indices step chunk).map { at ->
        (at.toDouble() / src) to input.copyOfRange(at, minOf(input.size, at + chunk))
      }
      assertArrayEquals("$src->$dst chunk $chunk", oneShot(input, src, dst), decodeLike(src, dst, buffers))
    }
  }

  @Test fun genuineGapFlushesTailPadsSilenceAndRestartsPhase() {
    // 16 kHz: [1, 2] then a hole of 14 frames, then [3, 4] starting at frame 16.
    val buffers = listOf(0.0 to shortArrayOf(1, 2), 16.0 / 16_000 to shortArrayOf(3, 4))
    val expected = shortArrayOf(1, 2) + ShortArray(14) + shortArrayOf(3, 4)
    assertArrayEquals(expected, decodeLike(16_000, 16_000, buffers))
    // Upsampled: the first buffer's held tail frames precede the silence; the second restarts at its own time.
    // 16 -> 48 kHz: [1, 2] gives 1, 1, 2 plus a flushed hold of 2, 2, 2; 42 zeros reach frame 48 (16 * 3);
    // the restarted resampler then gives 3, 3, 4 and its own hold 4, 4, 4.
    val expectedUp = shortArrayOf(1, 1, 2, 2, 2, 2) + ShortArray(42) + shortArrayOf(3, 3, 4, 4, 4, 4)
    assertArrayEquals(expectedUp, decodeLike(16_000, 48_000, buffers))
  }

  @Test fun subFrameTimestampJitterIsNotAGap() {
    assertEquals(0L, WavEncodeMath.gapFrames(2.0 / 16_000 + 0.00004, 0.0, 2L, 16_000)) // 1 frame late
    assertEquals(2L, WavEncodeMath.gapFrames(4.0 / 16_000, 0.0, 2L, 16_000))
  }

  // --- content:// alias detection --------------------------------------------------------------

  @Test fun sameInodeMatchesEqualDevAndIno() {
    assertTrue(WavEncodeMath.sameInode(7L, 1234L, 7L, 1234L))
  }

  @Test fun sameInodeRejectsDifferentDevice() {
    assertTrue(!WavEncodeMath.sameInode(7L, 1234L, 8L, 1234L))
  }

  @Test fun sameInodeRejectsDifferentInode() {
    assertTrue(!WavEncodeMath.sameInode(7L, 1234L, 7L, 1235L))
  }

  @Test fun sameInodeRejectsZeroInode() {
    assertTrue(!WavEncodeMath.sameInode(7L, 0L, 7L, 0L))
  }

  @Test fun startFirstUsableTrackSkipsAudioTracksWhoseDecoderFails() {
    val tried = mutableListOf<Int>()
    val (track, codec) = WavEncodeMath.startFirstUsableTrack(listOf(1, 3, 4)) {
      tried += it
      if (it == 1) throw ExportFailure("E_INPUT_UNREADABLE", "Cannot decode audio track", IllegalStateException("bad"))
      "codec-$it"
    }
    assertEquals(3, track)
    assertEquals("codec-3", codec)
    assertEquals(listOf(1, 3), tried)
  }

  @Test fun startFirstUsableTrackRejectsMissingAudio() {
    assertEquals("E_NO_AUDIO", failureCode { WavEncodeMath.startFirstUsableTrack(emptyList<Int>()) { "codec" } })
  }

  @Test fun startFirstUsableTrackReportsLastErrorWhenEveryDecoderFails() {
    val last = IllegalStateException("last")
    try {
      WavEncodeMath.startFirstUsableTrack(listOf(0, 2)) {
        throw ExportFailure("E_INPUT_UNREADABLE", "Cannot decode audio track", if (it == 0) IllegalStateException("first") else last)
      }
      fail("Expected ExportFailure")
    } catch (failure: ExportFailure) {
      assertEquals("E_INPUT_UNREADABLE", failure.code)
      assertEquals("Cannot decode audio track", failure.message)
      assertTrue(failure.cause === last)
    }
  }
}
