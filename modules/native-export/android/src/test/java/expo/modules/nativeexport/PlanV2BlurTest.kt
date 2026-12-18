package expo.modules.nativeexport

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// fx.blur (gaussian blur / mosaic): frozen RED suite,
// SPEC R3 / S6 `fx.blur` sections 2, 3, 4.1, 4.3, 7 and 8.4. Test-author file written from the SPEC only.
// Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 4.1 and 4.3: BlurMode { GAUSSIAN, MOSAIC; fromWire }, BlurTarget { CLIP, MASK; fromWire },
// SegmentBlur(mode, intensity, target), Segment.blur (last parameter, default null), PlanParser.capabilities (19 names),
// BlurMath { FEATURE, GAUSS_TAPS, gaussianStep, mosaicBlock, mosaicSample, gaussian, mosaic, mix },
// BlurGlsl { UNIFORM_VECTORS, functions(mode), fragment(base, mode, region) }.
// Expected baseline failure: compile errors on BlurMode / BlurTarget / SegmentBlur / BlurMath / BlurGlsl / Segment.blur.
// Vectors: modules/native-export/test-vectors/blur-v1.json (scripts/gen-blur-vectors.mjs).
// The GLSL cannot run on the JVM; the on-device gate (SPEC 8.5) decides its pixels.
class PlanV2BlurTest {
  // Gradle runs unit tests with the Gradle project directory as working directory, so walk upwards.
  private fun vectorFile(name: String): JsonObject {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    while (dir != null) {
      for (path in listOf("test-vectors/$name", "modules/native-export/test-vectors/$name")) {
        val file = File(dir, path)
        if (file.isFile) return JsonParser.parseString(file.readText()).asJsonObject
      }
      dir = dir.parentFile
    }
    throw AssertionError("$name not found (node scripts/gen-blur-vectors.mjs)")
  }

  private val root: JsonObject by lazy { vectorFile("blur-v1.json") }

  private fun objects(name: String): List<JsonObject> = root.getAsJsonArray(name).map { it.asJsonObject }

  private fun JsonObject.text(name: String): String = get(name).asString

  private fun JsonObject.number(name: String): Double = get(name).asDouble

  private fun JsonObject.integer(name: String): Int = get(name).asInt

  private fun JsonElement.doubles(): DoubleArray = asJsonArray.map { it.asDouble }.toDoubleArray()

  /** Layer 0 is `video`, layers 1.. are `overlays`. */
  private fun layersOf(plan: RenderPlan): List<List<Segment>> = listOf(plan.video) + plan.overlays

  private fun entry(section: String, id: String): JsonObject =
    objects(section).firstOrNull { it.text("id") == id } ?: throw AssertionError("$section $id is missing")

  private fun expectedBlur(value: JsonObject): SegmentBlur = SegmentBlur(
    BlurMode.fromWire(value.text("mode")) ?: throw AssertionError("mode ${value.text("mode")}"),
    value.number("intensity"),
    BlurTarget.fromWire(value.get("target")?.asString ?: "clip") ?: throw AssertionError("target")
  )

  private fun blurOf(id: String): SegmentBlur? {
    val row = entry("valid", id)
    return layersOf(PlanParser.parse(row.text("plan")))[row.integer("layer")][row.integer("segment")].blur
  }

  /** null when the plan failed with the code, otherwise the reason. */
  private fun rejectionProblem(id: String, plan: String, code: String): String? {
    val thrown = runCatching { PlanParser.parse(plan) }.exceptionOrNull()
    return when {
      thrown == null -> "$id: expected $code but the plan parsed"
      thrown !is ExportFailure -> "$id: expected $code but got $thrown"
      thrown.code != code -> "$id: expected $code but got ${thrown.code} (${thrown.message})"
      else -> null
    }
  }

  private fun assertAllRejected(entries: List<JsonObject>) {
    val failures = entries.mapNotNull { rejectionProblem(it.text("id"), it.text("plan"), "E_PLAN_INVALID") }
    assertTrue("rejection failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  private fun assertRejected(vararg ids: String) = assertAllRejected(ids.map { entry("invalid", it) })

  /** SPEC 7: premultiplied RGBA bytes, row 0 on top. */
  private fun patternBytes(name: String, width: Int, height: Int): IntArray {
    val data = IntArray(width * height * 4)
    for (y in 0 until height) {
      for (x in 0 until width) {
        val rgba = if (name == "P_FLAT") intArrayOf(200, 100, 50, 255) else {
          val alpha = if (name == "P_ALPHA") intArrayOf(255, 128, 0)[(x / 8 + y / 8) % 3] else 255
          val rgb = intArrayOf((37 * x + 11 * y) % 256, (5 * x + 59 * y) % 256, (x * y + 3 * x + 7 * y) % 256)
          intArrayOf(
            Math.floor(rgb[0] * alpha / 255.0 + 0.5).toInt(), Math.floor(rgb[1] * alpha / 255.0 + 0.5).toInt(),
            Math.floor(rgb[2] * alpha / 255.0 + 0.5).toInt(), alpha
          )
        }
        rgba.copyInto(data, (y * width + x) * 4)
      }
    }
    return data
  }

  /** SPEC 5.2 bilinearSampler. */
  private fun bilinear(bytes: IntArray, width: Int, height: Int): (Double, Double) -> DoubleArray = { x, y ->
    val fx = x - 0.5
    val fy = y - 0.5
    val x0 = Math.floor(fx).toInt()
    val y0 = Math.floor(fy).toInt()
    val tx = fx - x0
    val ty = fy - y0
    fun texel(px: Int, py: Int, channel: Int): Double =
      bytes[(py.coerceIn(0, height - 1) * width + px.coerceIn(0, width - 1)) * 4 + channel] / 255.0
    fun lerp(a: Double, b: Double, t: Double) = a + (b - a) * t
    DoubleArray(4) { c ->
      lerp(lerp(texel(x0, y0, c), texel(x0 + 1, y0, c), tx), lerp(texel(x0, y0 + 1, c), texel(x0 + 1, y0 + 1, c), tx), ty)
    }
  }

  private val nineteenCapabilities = listOf(
    "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
    "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade",
    "trans.motion"
  )

  private val requiredValid = listOf(
    "v_gauss_clip", "v_explicit_clip", "v_mosaic", "v_mask_rect", "v_mask_ellipse", "v_mask_poly", "v_mask_keyframed",
    "v_intensity_100", "v_intensity_tiny", "v_exponent", "v_overlay_layer", "v_with_chroma_look_blend", "v_duplicate_last_wins",
    "v_member_order"
  )

  private val requiredInvalid = listOf(
    "i_v1_video", "i_v1_audio", "i_v2_audio", "i_requires_missing", "i_requires_extra", "i_null", "i_array", "i_string", "i_number",
    "i_mode_missing", "i_mode_unknown", "i_mode_number", "i_intensity_missing", "i_intensity_zero", "i_intensity_negative_zero",
    "i_intensity_negative", "i_intensity_over", "i_intensity_overflow", "i_intensity_string", "i_target_unknown", "i_target_null",
    "i_target_number", "i_target_mask_no_masks", "i_extra_member"
  )

  @Test fun `BL-01 export and preview capabilities both include fx blur`() {
    val vectorCapabilities = root.getAsJsonArray("capabilities").map { it.asString }
    assertEquals(nineteenCapabilities, vectorCapabilities)
    assertEquals((vectorCapabilities + "audio.pan").sorted(), PlanParser.capabilities)
    assertEquals(20, PlanParser.capabilities.size)
    assertEquals(PlanParser.capabilities.sorted(), PlanParser.capabilities)
    assertEquals(4, PlanParser.capabilities.indexOf("fx.blend"))
    assertEquals(5, PlanParser.capabilities.indexOf("fx.blur"))
    assertEquals(6, PlanParser.capabilities.indexOf("fx.chroma"))
    val previewCapabilities = PreviewSessionMath.PREVIEW_CAPABILITIES
    val excluded = setOf("preview.speed", "time.freeze", "audio.fade", "overlay.sticker", "trans.fade", "fx.blend", "layer.multi", "audio.pan")
    assertEquals(14, previewCapabilities.size)
    assertEquals(((vectorCapabilities - excluded) + "preview.base").sorted(), previewCapabilities)
    for (name in excluded) {
      assertFalse("$name must not be in PREVIEW_CAPABILITIES", name in previewCapabilities)
    }
    assertTrue("fx.blur" in previewCapabilities)
  }

  @Test fun `BL-02 feature name and constants`() {
    assertEquals("fx.blur", BlurMath.FEATURE)
    assertEquals(root.text("feature"), BlurMath.FEATURE)
    assertEquals(listOf(1.0, 6.0, 15.0, 20.0, 15.0, 6.0, 1.0), BlurMath.GAUSS_TAPS)
    val constants = root.getAsJsonObject("constants")
    assertEquals(constants.getAsJsonArray("gaussTaps").map { it.asDouble }, BlurMath.GAUSS_TAPS)
    assertEquals(4096, constants.integer("gaussDenominator"))
    assertEquals(10000, constants.integer("gaussStepDivisor"))
    assertEquals(1000, constants.integer("mosaicBlockDivisor"))
    assertEquals(2, constants.integer("mosaicMinBlock"))
    assertEquals(1, BlurGlsl.UNIFORM_VECTORS)
    assertEquals(BlurMode.GAUSSIAN, BlurMode.fromWire("gaussian"))
    assertEquals(BlurMode.MOSAIC, BlurMode.fromWire("mosaic"))
    assertNull(BlurMode.fromWire("Gaussian"))
    assertEquals(BlurTarget.CLIP, BlurTarget.fromWire("clip"))
    assertEquals(BlurTarget.MASK, BlurTarget.fromWire("mask"))
    assertNull(BlurTarget.fromWire("region"))
    assertTrue(PlanParser.capabilities.contains(BlurMath.FEATURE))
  }

  @Test fun `BL-03 scalars match every vector`() {
    val entries = objects("scalars")
    assertTrue(entries.size >= 10)
    for (row in entries) {
      val got = if (row.text("mode") == "gaussian") {
        BlurMath.gaussianStep(row.number("intensity"), row.number("width"), row.number("height"))
      } else {
        BlurMath.mosaicBlock(row.number("intensity"), row.number("width"), row.number("height"))
      }
      assertTrue("${row.text("id")}: got $got, want exactly ${row.number("expected")}", got == row.number("expected"))
    }
  }

  @Test fun `BL-04 mosaic sample matches every vector`() {
    val entries = objects("points")
    assertTrue(entries.size >= 8)
    for (row in entries) {
      val (cx, cy) = BlurMath.mosaicSample(
        row.number("x"), row.number("y"), row.number("block"), row.number("width"), row.number("height")
      )
      val want = row.get("expected").doubles()
      assertTrue("${row.text("id")}: got ($cx, $cy), want ${want.toList()}", cx == want[0] && cy == want[1])
    }
  }

  @Test fun `BL-05 kernel math matches every vector`() {
    val entries = objects("kernel")
    assertTrue(entries.size >= 9)
    for (row in entries) {
      val id = row.text("id")
      val width = row.integer("width")
      val height = row.integer("height")
      val sample = bilinear(patternBytes(row.text("pattern"), width, height), width, height)
      val w = width.toDouble()
      val h = height.toDouble()
      val got = if (row.text("mode") == "gaussian") {
        val step = BlurMath.gaussianStep(row.number("intensity"), w, h)
        BlurMath.gaussian(row.number("x"), row.number("y"), step, w, h, sample)
      } else {
        val block = BlurMath.mosaicBlock(row.number("intensity"), w, h)
        BlurMath.mosaic(row.number("x"), row.number("y"), block, w, h, sample)
      }
      val want = row.get("expected").doubles()
      for (c in 0..3) assertEquals("$id[$c]", want[c], got[c], 1e-12)
    }
  }

  @Test fun `BL-06 mix matches every vector and keeps alpha`() {
    val entries = objects("mix")
    assertTrue(entries.size >= 6)
    for (row in entries) {
      val id = row.text("id")
      val original = row.get("original").doubles()
      val got = BlurMath.mix(original, row.get("fx").doubles(), row.number("m"))
      val want = row.get("expected").doubles()
      for (c in 0..3) assertEquals("$id[$c]", want[c], got[c], 1e-12)
      assertTrue("$id: alpha ${got[3]} != ${original[3]}", got[3] == original[3])
    }
  }

  @Test fun `BL-07 every valid plan parses with the expected blur`() {
    val entries = objects("valid")
    val ids = entries.map { it.text("id") }.toSet()
    assertTrue("missing valid ids: ${requiredValid - ids}", ids.containsAll(requiredValid))
    for (row in entries) {
      val id = row.text("id")
      assertEquals(id, expectedBlur(row.getAsJsonObject("expected")), blurOf(id))
    }
  }

  @Test fun `BL-08 every invalid plan fails with the vector code`() {
    val entries = objects("invalid")
    val ids = entries.map { it.text("id") }.toSet()
    assertTrue("missing invalid ids: ${requiredInvalid - ids}", ids.containsAll(requiredInvalid))
    for (row in entries) assertEquals("${row.text("id")}: code", "E_PLAN_INVALID", row.text("code"))
    assertAllRejected(entries)
  }

  @Test fun `BL-09 requires must match exactly`() {
    assertRejected("i_requires_missing", "i_requires_extra")
  }

  @Test fun `BL-10 v1 rejects blur and audio rejects blur`() {
    assertRejected("i_v1_video", "i_v1_video_null", "i_v1_audio", "i_v2_audio")
  }

  @Test fun `BL-11 the last duplicate wins and member order and exponents are free`() {
    assertEquals(SegmentBlur(BlurMode.GAUSSIAN, 50.0, BlurTarget.CLIP), blurOf("v_duplicate_last_wins"))
    assertEquals(SegmentBlur(BlurMode.MOSAIC, 30.0, BlurTarget.MASK), blurOf("v_member_order"))
    assertEquals(SegmentBlur(BlurMode.GAUSSIAN, 50.0, BlurTarget.CLIP), blurOf("v_exponent"))
    assertRejected("i_duplicate_last_invalid")
  }

  @Test fun `BL-12 clipAudio and limitToSource keep blur`() {
    val blur = SegmentBlur(BlurMode.MOSAIC, 40.0, BlurTarget.MASK)
    val bare = Segment(uri = "file:///a.mp4", start = 0.0, end = 4.0, sourceIn = 0.0, sourceOut = 4.0, speed = 1.0)
    assertNull("the default is null", bare.blur)
    val segment = bare.copy(blur = blur)
    val shortened = TimeMap.clipAudio(segment, 2.0) ?: throw AssertionError("clipAudio returned null")
    assertEquals(2.0, shortened.end, 0.0)
    assertEquals(blur, shortened.blur)
    assertEquals(blur, TimeMap.limitToSource(segment, 3.0)!!.blur)

    val parsed = PlanParser.parse(entry("valid", "v_mask_rect").text("plan")).video.first()
    assertNotNull(parsed.blur)
    val clipped = TimeMap.clipAudio(parsed, 2.0)!!
    assertEquals(parsed.blur, clipped.blur)
    assertEquals(parsed.masks, clipped.masks)
  }

  /** MaskGlsl.FUNCTIONS as of the baseline 14e069e. */
  private val baseFunctions = """
float maskCoverage(vec2 uv, vec4 box, vec3 opt) {
  float s = 0.0;
  if (box.z > 0.0 && box.w > 0.0) {
    vec2 q = abs(uv - box.xy) / box.zw;
    float d = opt.y > 0.5 ? sqrt(dot(q, q)) : max(q.x, q.y);
    if (opt.x > 0.0) {
      float t = clamp((1.0 - d) / opt.x, 0.0, 1.0);
      s = t * t * (3.0 - 2.0 * t);
    } else {
      s = d < 1.0 ? 1.0 : 0.0;
    }
  }
  return opt.z > 0.5 ? 1.0 - s : s;
}
"""

  /** MaskGlsl.ROTATED_FUNCTIONS as of the baseline 14e069e. */
  private val baseRotatedFunctions = """
float maskCoverageRotated(vec2 uv, vec4 box, vec3 opt, vec3 rot) {
  float s = 0.0;
  if (box.z > 0.0 && box.w > 0.0) {
    vec2 delta = uv - box.xy;
    vec2 local = vec2(delta.x * rot.x + delta.y * rot.y, delta.y * rot.x - delta.x * rot.z);
    vec2 q = abs(local) / box.zw;
    float d = opt.y > 0.5 ? sqrt(dot(q, q)) : max(q.x, q.y);
    if (opt.x > 0.0) {
      float t = clamp((1.0 - d) / opt.x, 0.0, 1.0);
      s = t * t * (3.0 - 2.0 * t);
    } else {
      s = d < 1.0 ? 1.0 : 0.0;
    }
  }
  return opt.z > 0.5 ? 1.0 - s : s;
}
"""

  /** MaskPolyGlsl.functions as of the baseline 14e069e, written out again. */
  private fun basePolyFunctions(counts: List<Int>): String = buildString {
    appendLine("""
      void polyEdge(highp vec2 p, highp vec2 a, highp vec2 b, inout bool inside, inout highp float d) {
        highp vec2 e = b - a;
        highp vec2 w = p - a;
        if ((a.y > p.y) != (b.y > p.y) && p.x < a.x + w.y / e.y * e.x) inside = !inside;
        highp float l = dot(e, e);
        highp float h = l > 0.0 ? clamp(dot(w, e) / l, 0.0, 1.0) : 0.0;
        d = min(d, length(w - e * h));
      }
    """)
    counts.forEachIndexed { i, n ->
      appendLine("uniform highp vec3 uPolyOpt$i;")
      repeat((n + 1) / 2) { appendLine("uniform highp vec4 uPoly${i}_$it;") }
      appendLine("highp float polyCoverage$i(highp vec2 uv) {")
      appendLine("  highp vec3 opt = uPolyOpt$i;")
      appendLine("  highp vec2 p = vec2(uv.x * opt.z, uv.y);")
      appendLine("  highp float d = opt.x;")
      appendLine("  bool inside = false;")
      fun point(j: Int) = "uPoly${i}_${j / 2}." + if (j % 2 == 0) "xy" else "zw"
      repeat(n) { j -> appendLine("  polyEdge(p, ${point(j)}, ${point((j + 1) % n)}, inside, d);") }
      appendLine("  highp float t = opt.x > 0.0 ? d / opt.x : 1.0;")
      appendLine("  highp float s = inside ? t * t * (3.0 - 2.0 * t) : 0.0;")
      appendLine("  return opt.y > 0.5 ? 1.0 - s : s;")
      appendLine("}")
    }
  }

  @Test fun `BL-13 the mask GLSL is unchanged and no blur means no shader change`() {
    assertEquals(baseFunctions, MaskGlsl.FUNCTIONS)
    assertEquals(baseRotatedFunctions, MaskGlsl.ROTATED_FUNCTIONS)
    for (counts in listOf(listOf(3), listOf(4), listOf(16, 16), listOf(3, 5, 7), List(8) { 4 })) {
      assertEquals("$counts", basePolyFunctions(counts), MaskPolyGlsl.functions(counts))
    }
    // Segments without a blur member carry null, so GeometryEffect has nothing to compose.
    var checked = 0
    for (name in listOf("mask-v2.json", "mask-keyframe-v1.json", "mask-poly-v1.json")) {
      for (row in vectorFile(name).getAsJsonObject("plans").getAsJsonArray("valid").map { it.asJsonObject }) {
        val plan = PlanParser.parse(row.text("json"))
        for (segment in layersOf(plan).flatten() + plan.audio.flatten()) {
          assertNull("$name ${row.text("id")}", segment.blur)
          checked += 1
        }
      }
    }
    assertTrue(checked > 0)
    for (id in listOf("v_overlay_layer", "v_second_segment")) {
      assertNull(id, PlanParser.parse(entry("valid", id).text("plan")).video.first().blur)
    }
  }

  /** GLSL without comments. */
  private fun code(source: String): String = source.replace(Regex("(?s)/\\*.*?\\*/"), " ").replace(Regex("//[^\n]*"), " ")

  private fun count(source: String, pattern: String): Int = Regex(pattern).findAll(source).count()

  private fun assertCommonFunctions(mode: BlurMode) {
    val text = BlurGlsl.functions(mode)
    assertEquals("$mode: deterministic", text, BlurGlsl.functions(mode))
    val glsl = code(text)
    assertEquals("$mode: one uniform", 1, count(glsl, "\\buniform\\b"))
    assertEquals("$mode: uBlur", 1, count(glsl, "\\buniform\\s+highp\\s+float\\s+uBlur\\s*;"))
    assertEquals("$mode: one texture fetch", 1, count(glsl, "\\btexture2D\\s*\\("))
    assertEquals("$mode: no loop", 0, count(glsl, "\\bfor\\s*\\("))
    assertEquals("$mode: no while", 0, count(glsl, "\\bwhile\\b"))
    assertTrue("$mode: blurSource", text.contains("vec4 blurSource(highp vec2 q)"))
    assertTrue("$mode: blurEffect", text.contains("vec4 blurEffect(highp vec2 q)"))
    assertTrue("$mode: blurMix", text.contains("vec4 blurMix(vec4 o, vec4 fx, highp float m)"))
    for (name in listOf("uDest.zw", "uFlip", "uCrop.xy", "uCrop.zw", "uInputSize")) {
      assertTrue("$mode: the sample map uses $name", glsl.contains(name))
    }
  }

  @Test fun `BL-14 the gaussian GLSL is the 49 unrolled binomial taps`() {
    assertCommonFunctions(BlurMode.GAUSSIAN)
    val text = BlurGlsl.functions(BlurMode.GAUSSIAN)
    val taps = intArrayOf(1, 6, 15, 20, 15, 6, 1)
    val want = mutableListOf<String>()
    var total = 0
    for (j in -3..3) {
      for (i in -3..3) {
        val weight = taps[i + 3] * taps[j + 3]
        total += weight
        want.add("  acc += $weight.0 * blurSource(q + uBlur * vec2($i.0, $j.0));")
      }
    }
    assertEquals(4096, total)
    val lines = text.lines().filter { it.trimStart().startsWith("acc +=") }
    assertEquals(49, lines.size)
    assertEquals(want, lines)
    assertEquals("49 calls and the definition", 50, count(code(text), "\\bblurSource\\s*\\("))
    assertTrue(text.contains("return acc / 4096.0;"))
  }

  /** The lines of GeometryEffect's fragment shader that the composition relies on. */
  private val plainBase = """
precision highp float;
uniform sampler2D uTexSampler;
uniform vec2 uInputSize;
uniform vec4 uCrop;
uniform vec4 uDest;
uniform vec2 uFlip;
void main() {
  highp vec2 pixel = gl_FragCoord.xy;
  highp vec2 uv = (pixel - uDest.xy) / uDest.zw;
  if (uFlip.x > 0.5) uv.x = 1.0 - uv.x;
  highp vec2 source = uCrop.xy + uv * uCrop.zw;
  vec4 picture = texture2D(uTexSampler, vec2(source.x / uInputSize.x, 1.0 - source.y / uInputSize.y));
  gl_FragColor = picture;
}
"""

  private val uvLine = "  highp vec2 uv = (pixel - uDest.xy) / uDest.zw;"
  private val sampleLine =
    "  vec4 picture = texture2D(uTexSampler, vec2(source.x / uInputSize.x, 1.0 - source.y / uInputSize.y));"
  private val blurQLine = "  highp vec2 blurQ = pixel - uDest.xy;"

  private fun expectedRegion(base: String, mode: BlurMode, product: String): String = base
    .replace("void main() {", BlurGlsl.functions(mode) + "void main() {")
    .replace(uvLine, "$uvLine\n$blurQLine")
    .replace("  picture *= $product;", "  picture = blurMix(picture, blurEffect(blurQ), $product);")

  private fun declarations(source: String): List<String> = source.lines().filter { it.startsWith("uniform ") }

  @Test fun `BL-15 the mosaic GLSL samples once and fragment composition follows the contract`() {
    assertCommonFunctions(BlurMode.MOSAIC)
    val mosaic = code(BlurGlsl.functions(BlurMode.MOSAIC))
    assertEquals("one call and the definition", 2, count(mosaic, "\\bblurSource\\s*\\("))
    assertEquals(1, count(mosaic, "\\bvec4\\s+blurSource\\s*\\("))

    // The bases as GeometryEffect builds them: plain, box masked, polygon masked, and both.
    val product = "maskCoverage(maskUv, uMaskBox0, uMaskOpt0)"
    val boxBase = plainBase
      .replace("void main() {", "uniform vec4 uMaskBox0;\nuniform vec3 uMaskOpt0;" + MaskGlsl.FUNCTIONS + "void main() {")
      .replace(uvLine, "$uvLine\n  highp vec2 maskUv = uv;")
      .replace(sampleLine, "$sampleLine\n  picture *= $product;")
    val polyBase = MaskPolyGlsl.fragment(plainBase, listOf(3), false)
    val bothBase = MaskPolyGlsl.fragment(boxBase, listOf(4), true)

    for (mode in BlurMode.values()) {
      for ((label, base) in listOf("plain" to plainBase, "box" to boxBase, "poly" to polyBase, "both" to bothBase)) {
        val clip = BlurGlsl.fragment(base, mode, false)
        val want = base
          .replace("void main() {", BlurGlsl.functions(mode) + "void main() {")
          .replace(uvLine, "$uvLine\n$blurQLine")
          .replace(sampleLine, "$sampleLine\n  picture = blurEffect(blurQ);")
        assertEquals("$mode $label clip: nothing else changes", want, clip)
        val lines = clip.lines()
        val sample = lines.indexOf(sampleLine)
        assertEquals("$mode $label clip: right after the sample", "  picture = blurEffect(blurQ);", lines[sample + 1])
        val cut = lines.indexOfFirst { it.startsWith("  picture *= ") }
        if (label != "plain") assertTrue("$mode $label clip: before the mask line", cut > sample + 1)
        assertTrue("$mode $label: base uniforms stay", lines.containsAll(declarations(base)))
      }

      for ((label, base, expression) in listOf(
        Triple("box", boxBase, product),
        Triple("poly", polyBase, "polyCoverage0(maskUv)"),
        Triple("both", bothBase, "polyCoverage0(maskUv) * $product")
      )) {
        val region = BlurGlsl.fragment(base, mode, true)
        assertEquals("$mode $label region: nothing else changes", expectedRegion(base, mode, expression), region)
        val lines = region.lines()
        assertEquals("$mode $label region: no alpha cut", 0, lines.count { it.startsWith("  picture *= ") })
        assertEquals(1, lines.count { it == "  picture = blurMix(picture, blurEffect(blurQ), $expression);" })
        assertTrue("$mode $label: base uniforms stay", lines.containsAll(declarations(base)))
      }

      val thrown = runCatching { BlurGlsl.fragment(plainBase, mode, true) }.exceptionOrNull()
      assertTrue("$mode: a region needs a mask line, got $thrown", thrown is IllegalArgumentException)
    }
  }

  /** Every non-decreasing list of 0..maxMasks point counts (each 3..16) whose total is at most 32. */
  private fun admissibleCounts(maxMasks: Int, from: Int = 3, total: Int = 32): List<List<Int>> {
    val result = mutableListOf<List<Int>>(emptyList())
    if (maxMasks == 0) return result
    for (n in from..minOf(16, total)) {
      for (rest in admissibleCounts(maxMasks - 1, n, total - n)) result.add(listOf(n) + rest)
    }
    return result
  }

  @Test fun `BL-16 the uniform budget holds for every admissible segment with blur`() {
    var maximum = 0
    for (boxes in 0..8) {
      for (counts in admissibleCounts(8 - boxes)) {
        val used = MaskPolyGlsl.BASE_UNIFORM_VECTORS + MaskPolyGlsl.BOX_UNIFORM_VECTORS * boxes +
          MaskPolyGlsl.uniformVectors(counts) + BlurGlsl.UNIFORM_VECTORS
        assertTrue("boxes=$boxes counts=$counts uses $used", used <= MaskPolyGlsl.FRAGMENT_UNIFORM_BUDGET)
        maximum = maxOf(maximum, used)
      }
    }
    assertEquals(64, MaskPolyGlsl.FRAGMENT_UNIFORM_BUDGET)
    assertEquals(49, maximum)
  }
}
