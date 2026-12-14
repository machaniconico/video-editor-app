package expo.modules.nativeexport

import androidx.media3.common.util.UnstableApi
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

// AP-J-01..10: AacPrimingMath, the pure decision table and arithmetic of the Android AAC priming compensation.
// Source of truth: .omc/plans/android-aac-priming-spec.md (sections 4, 5 and 9.1).
@UnstableApi
class AacPrimingMathTest {
  private val c2 = "c2.android.aac.encoder"
  private val aacMime = "audio/mp4a-latm"
  private val supported = "1.8.0"

  // Section 5.3: delayUs(2048, rate) for the 11 table rates.
  private val delayTable = linkedMapOf(
    8000 to 256000L,
    11025 to 185760L,
    12000 to 170667L,
    16000 to 128000L,
    22050 to 92880L,
    24000 to 85333L,
    32000 to 64000L,
    44100 to 46440L,
    48000 to 42667L,
    88200 to 23220L,
    96000 to 21333L
  )

  private fun priming(
    encoderName: String? = c2,
    mime: String? = aacMime,
    codecs: String? = null,
    sdk: Int = 36,
    version: String? = supported
  ): Int = AacPrimingMath.primingSamples(encoderName, mime, codecs, sdk, version)

  @Test fun ap_j_01_delayUs_exactValues() {
    assertEquals("table has 11 rates", 11, delayTable.size)
    for ((rate, expected) in delayTable) {
      assertEquals("delayUs(2048, $rate)", expected, AacPrimingMath.delayUs(2048, rate))
    }
    // 3 * 1_000_000 / 16000 = 187.5: exactly half rounds up.
    assertEquals(188L, AacPrimingMath.delayUs(3, 16000))
    // 1_000_000 / 48000 = 20.83...
    assertEquals(21L, AacPrimingMath.delayUs(1, 48000))
    // 1024 * 1_000_000 / 48000 = 21333.33...
    assertEquals(21333L, AacPrimingMath.delayUs(1024, 48000))
  }

  @Test fun ap_j_02_delayUs_roundTripsThroughMediaTimeFormula() {
    for (rate in delayTable.keys) {
      val delay = AacPrimingMath.delayUs(2048, rate)
      // MPEG4Writer: media_time = floor((delayUs * sampleRate + 500_000) / 1_000_000)
      val mediaTime = (delay * rate.toLong() + 500_000L) / 1_000_000L
      assertEquals("media_time for rate $rate", 2048L, mediaTime)
    }
  }

  @Test fun ap_j_03_delayUs_outOfRangeIsZero() {
    val badSamples = listOf(0, -1, 8193)
    val badRates = listOf(0, -1, 7999, 96001)
    val goodSamples = listOf(1, 1024, 2048, 8192)
    val goodRates = listOf(8000, 16000, 48000, 96000)
    for (samples in badSamples) {
      for (rate in goodRates) {
        assertEquals("primingSamples=$samples rate=$rate", 0L, AacPrimingMath.delayUs(samples, rate))
      }
    }
    for (rate in badRates) {
      for (samples in goodSamples) {
        assertEquals("primingSamples=$samples rate=$rate", 0L, AacPrimingMath.delayUs(samples, rate))
      }
    }
    for (samples in badSamples) {
      for (rate in badRates) {
        assertEquals("primingSamples=$samples rate=$rate", 0L, AacPrimingMath.delayUs(samples, rate))
      }
    }
    // The boundaries themselves are valid.
    assertNotEquals(0L, AacPrimingMath.delayUs(8192, 8000))
    assertNotEquals(0L, AacPrimingMath.delayUs(1, 96000))
    assertEquals(1_024_000L, AacPrimingMath.delayUs(8192, 8000))
    assertEquals(10L, AacPrimingMath.delayUs(1, 96000))
  }

  @Test fun ap_j_04_primingSamples_tableHit() {
    for (codecs in listOf<String?>(null, "mp4a.40.2")) {
      for (sdk in listOf(30, 36)) {
        assertEquals("codecs=$codecs sdk=$sdk", 2048, priming(codecs = codecs, sdk = sdk))
      }
    }
    assertEquals(AacPrimingMath.C2_AAC_PRIMING_SAMPLES, priming())
  }

  @Test fun ap_j_05_primingSamples_encoderNameMustMatchExactly() {
    val names = listOf<String?>(
      null,
      "",
      "OMX.google.aac.encoder",
      "c2.android.aac.encoder ",
      "C2.ANDROID.AAC.ENCODER",
      "c2.android.aac.decoder"
    )
    for (name in names) {
      assertEquals("encoderName=$name", 0, priming(encoderName = name))
    }
  }

  @Test fun ap_j_06_primingSamples_sdkGate() {
    for (sdk in listOf(0, 24, 29)) {
      assertEquals("sdk=$sdk", 0, priming(sdk = sdk))
    }
    assertEquals(2048, priming(sdk = 30))
  }

  @Test fun ap_j_07_primingSamples_mimeAndCodecsGate() {
    val mimes = listOf<String?>(
      null,
      "audio/3gpp",
      "audio/amr-wb",
      "audio/opus",
      "audio/raw",
      "video/avc",
      "AUDIO/MP4A-LATM"
    )
    for (mime in mimes) {
      assertEquals("mime=$mime", 0, priming(mime = mime))
      assertEquals("mime=$mime codecs=mp4a.40.2", 0, priming(mime = mime, codecs = "mp4a.40.2"))
    }
    for (codecs in listOf("mp4a.40.5", "mp4a.40.29", "")) {
      assertEquals("codecs=$codecs", 0, priming(codecs = codecs))
    }
  }

  @Test fun ap_j_08_primingSamples_onlyMedia3_1_8_0() {
    val versions = listOf<String?>(null, "", "1.7.1", "1.8.1", "1.9.0", "1.10.0", "1.8.0 ")
    for (version in versions) {
      assertEquals("version=$version", 0, priming(version = version))
    }
    assertEquals(2048, priming(version = "1.8.0"))
  }

  @Test fun ap_j_09_media3VersionIsPinned() {
    val gradle = File("build.gradle")
    assertTrue(
      "build.gradle must be found from the unit-test working directory (${File(".").absolutePath})",
      gradle.isFile
    )
    val text = gradle.readText()

    // Comments are stripped once, up front, for both (a) and (b): a commented-out
    // `// def media3Version = '1.8.0'` must never satisfy the pin check, and a trailing
    // `// ${media3Version}` must never satisfy the coordinate check.
    // The stripper is quote-aware: `//` inside "..." / '...' (e.g. a URL) is not a comment.
    val code = stripGroovyComments(text)

    // (a) exactly one pin (in live code, not comments), and it is 1.8.0.
    val pin = "def media3Version = '1.8.0'"
    assertEquals("pin line count (comments ignored)", 1, Regex(Regex.escape(pin)).findAll(code).count())
    assertEquals("media3Version declarations (comments ignored)", 1, Regex("def\\s+media3Version\\b").findAll(code).count())

    // (b) every androidx.media3 coordinate goes through the pin.
    // Every `androidx.media3:` occurrence must be the head of a quoted coordinate whose
    // version segment (the part after the last colon) is exactly `${media3Version}`.
    val mentions = Regex(Regex.escape("androidx.media3:")).findAll(code).count()
    assertTrue("at least one androidx.media3 dependency", mentions > 0)
    val pinnedCoordinate = Regex(
      "[\"']androidx\\.media3:[A-Za-z0-9_.-]+:\\\$\\{media3Version\\}[\"']"
    )
    assertEquals(
      "every androidx.media3 coordinate must end with :\${media3Version} (comments ignored)",
      mentions,
      pinnedCoordinate.findAll(code).count()
    )

    // (c) the runtime classpath really is 1.8.0.
    assertEquals("1.8.0", AacPrimingMath.runtimeMedia3Version())

    // (d) the supported version constant.
    assertEquals("1.8.0", AacPrimingMath.SUPPORTED_MEDIA3_VERSION)
  }

  /**
   * Removes `//` line comments and `/* */` block comments, leaving the contents of double- and
   * single-quoted string literals (with backslash escapes) untouched. The newline that ends a
   * line comment is kept so line structure is preserved; a block comment is replaced by nothing.
   */
  private fun stripGroovyComments(src: String): String {
    val out = StringBuilder(src.length)
    var i = 0
    while (i < src.length) {
      val c = src[i]
      val next = if (i + 1 < src.length) src[i + 1] else '\u0000'
      when {
        c == '"' || c == '\'' -> {
          out.append(c)
          i++
          while (i < src.length) {
            val s = src[i]
            out.append(s)
            i++
            if (s == '\\' && i < src.length) {
              out.append(src[i])
              i++
            } else if (s == c) {
              break
            }
          }
        }
        c == '/' && next == '/' -> {
          i += 2
          while (i < src.length && src[i] != '\n') i++
        }
        c == '/' && next == '*' -> {
          i += 2
          while (i < src.length && !(src[i] == '*' && i + 1 < src.length && src[i + 1] == '/')) i++
          i = minOf(i + 2, src.length)
        }
        else -> {
          out.append(c)
          i++
        }
      }
    }
    return out.toString()
  }

  @Test fun ap_j_09b_stripGroovyComments_respectsStringLiterals() {
    // `//` inside quotes must survive, so an unpinned coordinate on the same line stays visible.
    val urlThenUnpinned = "def url = \"https://example.org\"; implementation \"androidx.media3:media3-effect:1.8.0\""
    assertEquals(urlThenUnpinned, stripGroovyComments(urlThenUnpinned))
    assertEquals(
      "def url = 'https://example.org'; implementation 'androidx.media3:media3-effect:1.8.0'",
      stripGroovyComments("def url = 'https://example.org'; implementation 'androidx.media3:media3-effect:1.8.0'")
    )
    // `/* */` inside quotes survives; escaped quotes do not end the literal early.
    assertEquals("def a = \"x /* y */ z\"", stripGroovyComments("def a = \"x /* y */ z\""))
    assertEquals("def b = \"q\\\" // still string\"", stripGroovyComments("def b = \"q\\\" // still string\""))
    assertEquals("def c = 'it\\'s // ok'", stripGroovyComments("def c = 'it\\'s // ok'"))
    // Real comments outside quotes are stripped.
    assertEquals("a \nb", stripGroovyComments("a // \${media3Version}\nb"))
    assertEquals("ab", stripGroovyComments("a/* androidx.media3:x:1 */b"))
    assertEquals("a\nb", stripGroovyComments("a/* x\ny */\nb"))
    assertEquals("x = \"u//v\" ", stripGroovyComments("x = \"u//v\" // trailing"))
    // A commented-out pin must disappear, so it cannot satisfy AP-J-09(a).
    assertEquals("", stripGroovyComments("// def media3Version = '1.8.0'"))
    assertEquals("", stripGroovyComments("/* def media3Version = '1.8.0' */"))
    assertEquals(
      "def media3Version = '1.8.0' ",
      stripGroovyComments("def media3Version = '1.8.0' // pinned")
    )
    // Unterminated constructs do not loop or throw.
    assertEquals("a ", stripGroovyComments("a /* never closed"))
    assertEquals("s = \"open", stripGroovyComments("s = \"open"))
  }

  @Test fun ap_j_10_shiftedTimeUs() {
    val delay = 42667L
    assertEquals(-42667L, AacPrimingMath.shiftedTimeUs(0L, delay))
    assertEquals(-21334L, AacPrimingMath.shiftedTimeUs(21333L, delay))
    assertEquals(-1L, AacPrimingMath.shiftedTimeUs(42666L, delay))
    assertEquals(0L, AacPrimingMath.shiftedTimeUs(42667L, delay))
    assertEquals(21333L, AacPrimingMath.shiftedTimeUs(64000L, delay))

    // delayUs == 0 is the identity.
    for (pts in listOf(Long.MIN_VALUE, Long.MIN_VALUE + 1, -42667L, -1L, 0L, 1L, 64000L, Long.MAX_VALUE)) {
      assertEquals("identity for $pts", pts, AacPrimingMath.shiftedTimeUs(pts, 0L))
    }

    // C.TIME_END_OF_SOURCE (Long.MIN_VALUE), C.TIME_UNSET (Long.MIN_VALUE + 1) and underflow are returned as-is.
    assertEquals(Long.MIN_VALUE, AacPrimingMath.shiftedTimeUs(Long.MIN_VALUE, delay))
    assertEquals(Long.MIN_VALUE + 1, AacPrimingMath.shiftedTimeUs(Long.MIN_VALUE + 1, delay))
    assertEquals(Long.MIN_VALUE + delay, AacPrimingMath.shiftedTimeUs(Long.MIN_VALUE + delay, delay))
    // Exactly at the guard boundary (pts == MIN + 2 + delay) the shift is applied.
    assertEquals(Long.MIN_VALUE + 2, AacPrimingMath.shiftedTimeUs(Long.MIN_VALUE + 2 + delay, delay))
  }
}
