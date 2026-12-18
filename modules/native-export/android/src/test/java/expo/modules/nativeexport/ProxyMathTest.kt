package expo.modules.nativeexport

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// Proxy transcode (transcodeProxy): frozen RED suite, SPEC proxy-transcode v1 sections 1 and 5 (/tmp/px-spec.md).
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 1: internal object ProxyMath (VERSION, MIN_EDGE, MAX_SOURCE_EDGE, MAX_LONG_EDGE, AUDIO_BITRATE,
// KEYFRAME_INTERVAL_SEC, data class Size(width: Int, height: Int),
// orientedSize(codedWidth: Double, codedHeight: Double, rotationDegrees: Double): Size?,
// computeProxyDimensions(srcWidth: Double, srcHeight: Double, maxResolution: Double): Size?,
// computeProxyBitrate(maxResolution: Double, quality: String): Int?,
// validateProxyParams(sourceUri: String, outputUri: String, maxResolution: Double, quality: String): String?).
// Expected baseline failure: compile errors on ProxyMath only.
// The vector file is shared with the TS and Swift tests: modules/native-export/test-vectors/proxy-v1.json.
class ProxyMathTest {
  // --- vector file ------------------------------------------------------------------------------------

  // Gradle runs unit tests with the Gradle project directory as working directory, so walk upwards.
  private fun vectorFile(fileName: String): File {
    val names = listOf("test-vectors/$fileName", "modules/native-export/test-vectors/$fileName")
    val tried = mutableListOf<String>()
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    while (dir != null) {
      for (name in names) {
        val file = File(dir, name)
        tried += file.path
        if (file.isFile) return file
      }
      dir = dir.parentFile
    }
    throw AssertionError("$fileName not found; tried:\n" + tried.joinToString("\n"))
  }

  private val root: JsonObject by lazy { JsonParser.parseString(vectorFile("proxy-v1.json").readText()).asJsonObject }

  private fun list(name: String): List<JsonObject> = root.getAsJsonArray(name).map { it.asJsonObject }

  private fun JsonObject.text(name: String): String = get(name).asString

  private fun JsonObject.double(name: String): Double = get(name).asDouble

  private fun JsonObject.textOrNull(name: String): String? = get(name)?.takeIf { !it.isJsonNull }?.asString

  private fun JsonObject.sizeOrNull(name: String): ProxyMath.Size? {
    val element = get(name)
    if (element == null || element.isJsonNull) return null
    val size = element.asJsonObject
    return ProxyMath.Size(size.get("width").asInt, size.get("height").asInt)
  }

  private fun JsonObject.intOrNull(name: String): Int? = get(name)?.takeIf { !it.isJsonNull }?.asInt

  private val source = "file:///m/a.mp4"
  private val output = "file:///c/proxy_ab_720b.mp4"

  private fun validate(
    sourceUri: String = source,
    outputUri: String = output,
    maxResolution: Double = 720.0,
    quality: String = "balanced"
  ): String? = ProxyMath.validateProxyParams(sourceUri, outputUri, maxResolution, quality)

  private fun dims(w: Int, h: Int, max: Int): ProxyMath.Size? = ProxyMath.computeProxyDimensions(w.toDouble(), h.toDouble(), max.toDouble())

  // --- vectors and spot values --------------------------------------------------------------------------

  @Test fun PM_AND_01_vectorDimensionsMatch() {
    assertEquals(1, root.get("version").asInt)
    val entries = list("dimensions")
    assertTrue("dimension vectors present: ${entries.size}", entries.size >= 40)
    for (entry in entries) {
      val got = ProxyMath.computeProxyDimensions(entry.double("width"), entry.double("height"), entry.double("maxResolution"))
      assertEquals(entry.text("id"), entry.sizeOrNull("expect"), got)
    }
    // spot values from SPEC 1.2
    assertEquals(ProxyMath.Size(1280, 720), dims(1920, 1080, 720))
    assertEquals(ProxyMath.Size(854, 480), dims(1920, 1080, 480))
    assertEquals(ProxyMath.Size(720, 1280), dims(1080, 1920, 720))
    assertEquals(ProxyMath.Size(1706, 720), dims(2560, 1080, 720))
    assertEquals(ProxyMath.Size(852, 480), dims(853, 480, 480))
    assertEquals(ProxyMath.Size(16, 16), dims(17, 17, 480))
    assertEquals(ProxyMath.Size(1920, 540), dims(3840, 1080, 720))
    assertEquals(ProxyMath.Size(1920, 192), dims(4000, 400, 720))
    assertEquals(ProxyMath.Size(1918, 720), dims(1920, 721, 720))
    assertEquals(ProxyMath.Size(480, 480), dims(16384, 16384, 480))
    // exact odd results round up to the even number above (721 -> 722, 541 -> 542)
    assertEquals(ProxyMath.Size(722, 720), dims(1442, 1440, 720))
    assertEquals(ProxyMath.Size(1920, 542), dims(3840, 1082, 720))
    assertNull(dims(15, 100, 720))
    assertNull(dims(16384, 100, 480))
  }

  @Test fun PM_AND_02_orientedSizeMatchesSpec() {
    val entries = list("oriented")
    assertTrue("oriented vectors present: ${entries.size}", entries.size >= 15)
    for (entry in entries) {
      val got = ProxyMath.orientedSize(entry.double("codedWidth"), entry.double("codedHeight"), entry.double("rotationDegrees"))
      assertEquals(entry.text("id"), entry.sizeOrNull("expect"), got)
    }
    assertEquals(ProxyMath.Size(1080, 1920), ProxyMath.orientedSize(1920.0, 1080.0, 90.0))
    assertEquals(ProxyMath.Size(1920, 1080), ProxyMath.orientedSize(1920.0, 1080.0, 180.0))
    assertEquals(ProxyMath.Size(1080, 1920), ProxyMath.orientedSize(1920.0, 1080.0, 270.0))
    assertEquals(ProxyMath.Size(1920, 1080), ProxyMath.orientedSize(1920.0, 1080.0, 0.0))
    assertEquals("-90 is normalized", ProxyMath.Size(1080, 1920), ProxyMath.orientedSize(1920.0, 1080.0, -90.0))
    assertEquals("450 is normalized", ProxyMath.Size(1080, 1920), ProxyMath.orientedSize(1920.0, 1080.0, 450.0))
    assertNull("45 is not a multiple of 90", ProxyMath.orientedSize(1920.0, 1080.0, 45.0))
    assertNull("fractional rotation", ProxyMath.orientedSize(1920.0, 1080.0, 90.5))
    assertNull("fractional width", ProxyMath.orientedSize(1920.5, 1080.0, 0.0))
  }

  @Test fun PM_AND_03_bitrateConstantsMatchSpec() {
    assertEquals(1_000_000L, ProxyMath.computeProxyBitrate(480.0, "fast")?.toLong())
    assertEquals(1_800_000L, ProxyMath.computeProxyBitrate(480.0, "balanced")?.toLong())
    assertEquals(2_000_000L, ProxyMath.computeProxyBitrate(720.0, "fast")?.toLong())
    assertEquals(3_500_000L, ProxyMath.computeProxyBitrate(720.0, "balanced")?.toLong())
    val entries = list("bitrate")
    assertTrue("bitrate vectors present: ${entries.size}", entries.size >= 10)
    assertTrue("null cases present", entries.any { it.intOrNull("expect") == null })
    for (entry in entries) {
      val got = ProxyMath.computeProxyBitrate(entry.double("maxResolution"), entry.text("quality"))
      assertEquals(entry.text("id"), entry.intOrNull("expect")?.toLong(), got?.toLong())
    }
    assertNull(ProxyMath.computeProxyBitrate(1080.0, "fast"))
    assertNull(ProxyMath.computeProxyBitrate(720.0, "best"))
    assertNull(ProxyMath.computeProxyBitrate(720.5, "fast"))
  }

  @Test fun PM_AND_04_vectorValidateMatch() {
    val entries = list("validate")
    assertTrue("validate vectors present: ${entries.size}", entries.size >= 70)
    for (entry in entries) {
      val got = ProxyMath.validateProxyParams(entry.text("sourceUri"), entry.text("outputUri"), entry.double("maxResolution"), entry.text("quality"))
      assertEquals(entry.text("id"), entry.textOrNull("expect"), got)
    }
    val reasons = entries.mapNotNull { it.textOrNull("expect") }.toSet()
    assertEquals(setOf("max-resolution", "quality", "source-uri", "output-uri", "same-path"), reasons)
    assertTrue(entries.any { it.textOrNull("expect") == null })
    // UTF-16 length counting (astral characters count twice)
    assertNull(validate(sourceUri = "file:///" + "\uD83D\uDE00".repeat(2044)))
    assertEquals("source-uri", validate(sourceUri = "file:///" + "\uD83D\uDE00".repeat(2045)))
    assertNull(validate(sourceUri = "file:///" + "a".repeat(4096 - 8)))
    assertEquals("source-uri", validate(sourceUri = "file:///" + "a".repeat(4096 - 8 + 1)))
  }

  // --- constants and properties -------------------------------------------------------------------------

  @Test fun PM_AND_05_constantsMatchSpec() {
    assertEquals(1L, ProxyMath.VERSION.toLong())
    assertEquals(16L, ProxyMath.MIN_EDGE.toLong())
    assertEquals(16384L, ProxyMath.MAX_SOURCE_EDGE.toLong())
    assertEquals(1920L, ProxyMath.MAX_LONG_EDGE.toLong())
    assertEquals(128_000L, ProxyMath.AUDIO_BITRATE.toLong())
    assertEquals(1L, ProxyMath.KEYFRAME_INTERVAL_SEC.toLong())
    assertEquals("vector file version", ProxyMath.VERSION.toLong(), root.get("version").asLong)
  }

  @Test fun PM_AND_06_nonFiniteAndFractionalInputsReturnNull() {
    val bad = listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 0.0, -1.0, -1920.0, 1920.5, 0.5, 16385.0, 1e18, Double.MAX_VALUE)
    for (value in bad) {
      assertNull("width $value", ProxyMath.computeProxyDimensions(value, 1080.0, 720.0))
      assertNull("height $value", ProxyMath.computeProxyDimensions(1920.0, value, 720.0))
      assertNull("height $value @480", ProxyMath.computeProxyDimensions(1920.0, value, 480.0))
    }
    val badMax = listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 0.0, -720.0, 479.0, 481.0, 719.0, 721.0, 720.5, 1080.0, 1e9)
    for (value in badMax) {
      assertNull("max $value", ProxyMath.computeProxyDimensions(1920.0, 1080.0, value))
      assertNull("bitrate max $value", ProxyMath.computeProxyBitrate(value, "fast"))
      assertEquals("validate max $value", "max-resolution", validate(maxResolution = value))
    }
    for (value in listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 45.0, 91.0, -1.0, 89.9, 0.5)) {
      assertNull("rotation $value", ProxyMath.orientedSize(1920.0, 1080.0, value))
    }
    for (value in listOf(Double.NaN, Double.POSITIVE_INFINITY, Double.NEGATIVE_INFINITY, 1920.5, 0.1)) {
      assertNull("oriented width $value", ProxyMath.orientedSize(value, 1080.0, 0.0))
      assertNull("oriented height $value", ProxyMath.orientedSize(1920.0, value, 0.0))
    }
    // the largest allowed edge is 16384
    assertEquals(ProxyMath.Size(480, 480), dims(16384, 16384, 480))
    assertNull(dims(16384, 16385, 480))
  }

  @Test fun PM_AND_07_outputsAreEvenAndNeverUpscaled() {
    val edges = listOf(
      16, 17, 18, 31, 32, 33, 99, 100, 101, 359, 360, 361, 479, 480, 481, 482, 639, 640, 641, 719, 720, 721, 722, 853, 854, 855,
      1000, 1079, 1080, 1081, 1279, 1280, 1281, 1439, 1440, 1441, 1442, 1919, 1920, 1921, 1922, 2159, 2160, 2161, 2560, 3000, 3840, 3841,
      4000, 7680, 8191, 8192, 12345, 16383, 16384
    )
    var produced = 0
    for (w in edges) {
      for (h in edges) {
        for (max in listOf(480, 720)) {
          val id = "${w}x$h@$max"
          val out = dims(w, h, max) ?: continue
          produced += 1
          assertEquals("$id width even", 0, out.width % 2)
          assertEquals("$id height even", 0, out.height % 2)
          assertTrue("$id width <= source", out.width <= w)
          assertTrue("$id height <= source", out.height <= h)
          assertTrue("$id short edge >= 16", minOf(out.width, out.height) >= 16)
          assertTrue("$id short edge <= $max", minOf(out.width, out.height) <= max)
          assertTrue("$id long edge <= 1920", maxOf(out.width, out.height) <= 1920)
          if (w > h) assertTrue("$id keeps landscape", out.width >= out.height)
          if (w < h) assertTrue("$id keeps portrait", out.width <= out.height)
          assertEquals("$id idempotent", out, dims(out.width, out.height, max))
        }
      }
    }
    assertTrue("grid produced outputs: $produced", produced > 4000)
  }

  @Test fun PM_AND_08_validateCheckOrder() {
    val badSource = "https://x/a.mp4"
    val badOutput = "file:///c/export_1.mp4"
    assertEquals("max-resolution", validate(sourceUri = badSource, outputUri = badOutput, maxResolution = 1080.0, quality = "best"))
    assertEquals("quality", validate(sourceUri = badSource, outputUri = badOutput, quality = "best"))
    assertEquals("source-uri", validate(sourceUri = badSource, outputUri = badOutput))
    assertEquals("output-uri", validate(outputUri = badOutput))
    assertEquals("output-uri is checked before same-path", "output-uri", validate(sourceUri = badOutput, outputUri = badOutput))
    assertEquals("same-path", validate(sourceUri = output))
    assertEquals("max-resolution", validate(maxResolution = 720.5, outputUri = ""))
    assertEquals("quality", validate(quality = "", sourceUri = "", outputUri = ""))
    assertNull(validate())
    assertEquals("same-path (case, repeated slashes, query)", "same-path", validate(sourceUri = "file:///C//proxy_ab_720b.mp4?v=1"))
    assertNull("different directory", validate(sourceUri = "file:///d/proxy_ab_720b.mp4"))
  }

  @Test fun PM_AND_09_hostileStringsNeverThrow() {
    val allowed = setOf<String?>(null, "max-resolution", "quality", "source-uri", "output-uri", "same-path")
    val hostile = listOf(
      "",
      " ",
      "\u0000",
      "\u0000".repeat(10),
      "\uD800", // lone high surrogate
      "\uDC00", // lone low surrogate
      "file:///\uD800",
      "file:///\uDC00x.mp4",
      "\uD83D\uDE00",
      "file:///" + "\uD83D\uDE00".repeat(3000),
      "%",
      "%%%",
      "%2",
      "%zz",
      "..",
      "....",
      "file:///" + "..".repeat(1000),
      "file:///" + "%2e".repeat(1000),
      "file:///m/a.mp4?" + "#".repeat(100) + "?".repeat(100),
      "a".repeat(1_000_000),
      "file:///" + "a".repeat(1_000_000),
      "\u202Efile:///m/a.mp4",
      "file:///m/\u0301\u0301\u0301.mp4",
      "file:///m/\uFFFF.mp4",
      "\n",
      "\r\n",
      "\\",
      "file:///m/a\\b.mp4",
      "?",
      "#",
      "/",
      "//",
      "file:///proxy_.mp4",
      "file:///c/proxy_" + "a".repeat(100_000) + ".mp4"
    )
    for (value in hostile) {
      val label = value.take(24).replace("\u0000", "\\0")
      assertTrue("source '$label'", validate(sourceUri = value) in allowed)
      assertTrue("output '$label'", validate(outputUri = value) in allowed)
      assertTrue("both '$label'", validate(sourceUri = value, outputUri = value) in allowed)
      assertTrue("quality '$label'", validate(quality = value) in allowed)
      assertEquals("quality '$label'", "quality", validate(quality = value))
    }
    // clearly over-long strings are rejected rather than crashing
    assertEquals("source-uri", validate(sourceUri = "a".repeat(1_000_000)))
    assertEquals("source-uri", validate(sourceUri = "file:///" + "a".repeat(1_000_000)))
    assertEquals("output-uri", validate(outputUri = "file:///c/proxy_" + "a".repeat(100_000) + ".mp4"))
    assertEquals("source-uri", validate(sourceUri = "\u0000"))
    assertEquals("source-uri", validate(sourceUri = ""))
    // numeric extremes never throw either
    for (value in listOf(Double.MAX_VALUE, -Double.MAX_VALUE, Double.MIN_VALUE, -0.0, 1e300)) {
      assertNull(ProxyMath.computeProxyDimensions(value, value, value))
      ProxyMath.orientedSize(value, value, value)
      assertEquals("max-resolution", validate(maxResolution = value))
      assertNull(ProxyMath.computeProxyBitrate(value, "fast"))
    }
  }
}
