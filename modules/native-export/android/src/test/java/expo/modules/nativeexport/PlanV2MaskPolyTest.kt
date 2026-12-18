package expo.modules.nativeexport

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// fx.mask.poly (custom polygon clip masks): frozen RED suite,
// SPEC R3 / S6 `fx.mask.poly` sections 2, 3, 4, 6, 8 and 9.4. Test-author file written from the SPEC only.
// Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 6.3: MaskPoint(x, y), PolyMask(points, feather, inverted),
// MaskPolyMath { FEATURE, MIN_POINTS, MAX_POINTS, MAX_SEGMENT_POINTS, Uniforms(points, band, aspect, inverted),
// uniforms(mask, aspect), coverage(u, x, y), alpha(masks, x, y, aspect) },
// MaskPolyGlsl { FRAGMENT_UNIFORM_BUDGET, BASE_UNIFORM_VECTORS, BOX_UNIFORM_VECTORS, uniformVectors(counts), functions(counts) },
// Segment.polyMasks (last parameter, default null), PlanParser.capabilities (18 names).
// Expected baseline failure: compile errors on MaskPoint / PolyMask / MaskPolyMath / MaskPolyGlsl / Segment.polyMasks.
// Vectors: modules/native-export/test-vectors/mask-poly-v1.json (scripts/gen-mask-poly-vectors.mjs).
// The GLSL cannot run on the JVM; the on-device gate (SPEC 9.6) decides it.
class PlanV2MaskPolyTest {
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
    throw AssertionError("$name not found (node scripts/gen-mask-poly-vectors.mjs)")
  }

  private val root: JsonObject by lazy { vectorFile("mask-poly-v1.json") }

  private fun plans(section: String): List<JsonObject> =
    root.getAsJsonObject("plans").getAsJsonArray(section).map { it.asJsonObject }

  private fun objects(name: String): List<JsonObject> = root.getAsJsonArray(name).map { it.asJsonObject }

  private fun JsonObject.text(name: String): String = get(name).asString

  private fun JsonObject.number(name: String): Double = get(name).asDouble

  private fun polyOf(element: JsonElement, id: String): PolyMask {
    val o = element.asJsonObject
    assertEquals(id, "custom", o.text("shape"))
    val points = o.getAsJsonArray("points").map { MaskPoint(it.asJsonArray[0].asDouble, it.asJsonArray[1].asDouble) }
    return PolyMask(points, o.number("feather"), o.get("inverted").asBoolean)
  }

  private fun keyOf(element: JsonElement): MaskKeyframe {
    val o = element.asJsonObject
    return MaskKeyframe(o.number("t"), o.number("x"), o.number("y"), o.number("width"), o.number("height"), o.number("rotation"), o.text("ease"))
  }

  private fun boxOf(element: JsonElement, id: String): SegmentMask {
    val o = element.asJsonObject
    val shape = MaskShape.fromWire(o.text("shape")) ?: throw AssertionError("$id: ${o.text("shape")} is not a MaskShape")
    return SegmentMask(
      shape, o.number("x"), o.number("y"), o.number("width"), o.number("height"), o.number("feather"), o.get("inverted").asBoolean,
      rotation = o.get("rotation")?.asDouble,
      keyframes = o.getAsJsonArray("keyframes")?.map { keyOf(it) }
    )
  }

  private fun isCustom(element: JsonElement): Boolean = element.asJsonObject.text("shape") == "custom"

  private fun triangle(feather: Double = 0.0, inverted: Boolean = false) =
    PolyMask(listOf(MaskPoint(50.0, 10.0), MaskPoint(90.0, 85.0), MaskPoint(10.0, 85.0)), feather, inverted)

  /** Layer 0 is `video`, layers 1.. are `overlays`. */
  private fun layersOf(plan: RenderPlan): List<List<Segment>> = listOf(plan.video) + plan.overlays

  private fun valid(id: String): JsonObject =
    plans("valid").firstOrNull { it.text("id") == id } ?: throw AssertionError("valid plan $id is missing")

  private fun firstPolys(id: String): List<PolyMask> =
    PlanParser.parse(valid(id).text("json")).video.first().polyMasks ?: throw AssertionError("$id: no polyMasks on layer 0 segment 0")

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

  private fun assertAllRejected(entries: List<JsonObject>, code: (JsonObject) -> String) {
    val failures = entries.mapNotNull { rejectionProblem(it.text("id"), it.text("json"), code(it)) }
    assertTrue("rejection failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  private val eighteenCapabilities = listOf(
    "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask",
    "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
  )

  private val requiredValid = listOf(
    "poly_min3", "poly_max16", "poly_total32", "poly_bounds_0_100", "poly_neg_zero", "poly_exponent", "poly_key_order_any",
    "poly_duplicate_points", "poly_collinear", "poly_self_intersecting", "dup_points_last_wins", "mixed_box_and_poly",
    "poly_with_key_mask", "overlay_layer_poly", "poly_with_look_freeze", "poly_eight_masks"
  )

  private val requiredInvalid = mapOf(
    "keys" to listOf(
      "poly_extra_x", "poly_extra_width", "poly_extra_rotation", "poly_extra_keyframes", "poly_extra_id", "poly_missing_points",
      "poly_missing_feather", "rect_with_points"
    ),
    "points-shape" to listOf("points_null", "points_object", "points_string", "points_empty", "points_two", "points_17"),
    "point" to listOf(
      "point_null", "point_object", "point_len1", "point_len3", "point_string", "point_bool", "point_nested", "point_below",
      "point_above", "point_nonfinite"
    ),
    "total" to listOf("total_33"),
    "requires" to listOf("req_missing_poly", "req_extra_poly", "req_poly_without_fx_mask", "req_poly_no_masks"),
    "dup" to listOf("dup_points_last_invalid", "dup_shape_last_custom_with_box_keys"),
    "placement" to listOf("audio_segment_poly"),
    "version" to listOf("req_unknown_fx_mask_poly2", "req_unknown_fx_mask_custom")
  )

  /** MaskGlsl.FUNCTIONS as of the baseline aadb1f5. */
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

  /** MaskGlsl.ROTATED_FUNCTIONS as of the baseline aadb1f5. */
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

  @Test fun `MP-01 capabilities are eighteen ascending names with fx mask poly at index 6`() {
    val vectorCapabilities = root.getAsJsonArray("capabilities").map { it.asString }
    assertEquals(eighteenCapabilities, vectorCapabilities)
    assertEquals((vectorCapabilities + "audio.pan").sorted(), PlanParser.capabilities)
    assertEquals(20, PlanParser.capabilities.size)
    assertEquals(PlanParser.capabilities.sorted(), PlanParser.capabilities)
    assertEquals(7, PlanParser.capabilities.indexOf("fx.mask"))
    assertEquals(8, PlanParser.capabilities.indexOf("fx.mask.poly"))
    assertEquals(9, PlanParser.capabilities.indexOf("geom.crop"))
  }

  @Test fun `MP-02 feature name and limits`() {
    assertEquals("fx.mask.poly", MaskPolyMath.FEATURE)
    assertEquals(root.text("feature"), MaskPolyMath.FEATURE)
    assertEquals(3, MaskPolyMath.MIN_POINTS)
    assertEquals(16, MaskPolyMath.MAX_POINTS)
    assertEquals(32, MaskPolyMath.MAX_SEGMENT_POINTS)
    val limits = root.getAsJsonObject("limits")
    assertEquals(limits.get("minPoints").asInt, MaskPolyMath.MIN_POINTS)
    assertEquals(limits.get("maxPoints").asInt, MaskPolyMath.MAX_POINTS)
    assertEquals(limits.get("maxSegmentPoints").asInt, MaskPolyMath.MAX_SEGMENT_POINTS)
    assertEquals(limits.get("maxMasks").asInt, MaskMath.MAX_MASKS)
    assertTrue(PlanParser.capabilities.contains(MaskPolyMath.FEATURE))
  }

  @Test fun `MP-03 uniforms match every vector`() {
    val entries = objects("uniforms")
    assertTrue(entries.size >= 24)
    for (entry in entries) {
      val id = entry.text("id")
      val got = MaskPolyMath.uniforms(polyOf(entry.get("mask"), id), entry.number("aspect"))
      val want = entry.getAsJsonObject("uniforms")
      val points = want.getAsJsonArray("points").map { it.asJsonArray }
      assertEquals("$id: points", points.size, got.points.size)
      points.forEachIndexed { index, pair ->
        assertEquals("$id points[$index].x", pair[0].asDouble, got.points[index].x, 1e-12)
        assertEquals("$id points[$index].y", pair[1].asDouble, got.points[index].y, 1e-12)
      }
      assertEquals("$id band", want.number("band"), got.band, 1e-12)
      assertEquals("$id aspect", entry.number("aspect"), got.aspect, 1e-12)
      assertEquals("$id inverted", want.get("inverted").asBoolean, got.inverted)
    }
  }

  @Test fun `MP-04 coverage matches every vector`() {
    val entries = objects("coverage")
    assertTrue(entries.size >= 80)
    assertEquals(
      setOf("anchor", "grid", "ramp", "exact", "square-equal", "order", "evenodd", "degenerate"),
      entries.map { it.text("group") }.toSet()
    )
    for (entry in entries) {
      val id = entry.text("id")
      val uniforms = MaskPolyMath.uniforms(polyOf(entry.get("mask"), id), entry.number("aspect"))
      val got = MaskPolyMath.coverage(uniforms, entry.number("u"), entry.number("v"))
      val group = entry.text("group")
      if (group == "exact" || group == "degenerate") {
        assertTrue("$id: got $got, want exactly ${entry.number("out")}", got == entry.number("out"))
      } else {
        assertEquals(id, entry.number("out"), got, 1e-9)
      }
    }
  }

  @Test fun `MP-05 a pixel square polygon equals the rectangle mask`() {
    val entries = objects("coverage").filter { it.text("group") == "square-equal" }
    assertTrue(entries.size >= 24)
    assertEquals(3, entries.map { it.number("aspect") }.toSet().size)
    for (entry in entries) {
      val id = entry.text("id")
      val mask = polyOf(entry.get("mask"), id)
      val minX = mask.points.minOf { it.x }
      val minY = mask.points.minOf { it.y }
      val rectangle = SegmentMask(
        MaskShape.RECTANGLE, minX, minY, mask.points.maxOf { it.x } - minX, mask.points.maxOf { it.y } - minY,
        mask.feather, mask.inverted
      )
      val got = MaskPolyMath.coverage(MaskPolyMath.uniforms(mask, entry.number("aspect")), entry.number("u"), entry.number("v"))
      val want = MaskMath.coverage(MaskMath.uniforms(rectangle), entry.number("u"), entry.number("v"))
      assertEquals(id, want, got, 1e-9)
    }
  }

  @Test fun `MP-06 combined alpha matches every vector`() {
    val entries = objects("combined")
    assertTrue(entries.any { it.getAsJsonArray("masks").size() == 0 })
    assertTrue(entries.any { entry -> entry.getAsJsonArray("masks").count { isCustom(it) } == 8 })
    for (entry in entries) {
      val id = entry.text("id")
      val masks = entry.getAsJsonArray("masks").toList()
      val boxes = masks.filter { !isCustom(it) }.map { boxOf(it, id) }
      val polys = masks.filter { isCustom(it) }.map { polyOf(it, id) }
      val u = entry.number("u")
      val v = entry.number("v")
      val aspect = entry.number("aspect")
      val got = MaskMath.alpha(boxes, u, v, entry.number("t"), aspect) * MaskPolyMath.alpha(polys, u, v, aspect)
      assertEquals(id, entry.number("out"), got, 1e-9)
    }
    assertEquals(1.0, MaskPolyMath.alpha(emptyList(), 0.5, 0.5, 1.0), 0.0)
  }

  @Test fun `MP-07 every valid plan parses with the expected masks`() {
    val entries = plans("valid")
    val ids = entries.map { it.text("id") }.toSet()
    assertTrue("missing valid ids: ${requiredValid - ids}", ids.containsAll(requiredValid))
    for (entry in entries) {
      val id = entry.text("id")
      val layers = layersOf(PlanParser.parse(entry.text("json")))
      val expected = entry.getAsJsonArray("expected").map { layer -> layer.asJsonArray.map { it.asJsonObject } }
      assertEquals("$id: layers", expected.size, layers.size)
      expected.forEachIndexed { layerIndex, expectedLayer ->
        assertEquals("$id layer $layerIndex: segments", expectedLayer.size, layers[layerIndex].size)
        expectedLayer.forEachIndexed { index, segment ->
          val boxes = segment.get("masks").let { if (it.isJsonNull) null else it.asJsonArray.map { m -> boxOf(m, id) } }
          val polys = segment.get("polyMasks").let { if (it.isJsonNull) null else it.asJsonArray.map { m -> polyOf(m, id) } }
          assertEquals("$id layer $layerIndex segment $index: masks", boxes, layers[layerIndex][index].masks)
          assertEquals("$id layer $layerIndex segment $index: polyMasks", polys, layers[layerIndex][index].polyMasks)
        }
      }
    }
  }

  @Test fun `MP-08 every invalid plan fails with the vector code`() {
    val entries = plans("invalid")
    for ((group, ids) in requiredInvalid) {
      val present = entries.filter { it.text("group") == group }.map { it.text("id") }.toSet()
      assertTrue("$group: missing ${ids - present}", present.containsAll(ids))
    }
    for (entry in entries) {
      val want = if (entry.text("group") == "version") "E_PLAN_VERSION" else "E_PLAN_INVALID"
      assertEquals("${entry.text("id")}: code", want, entry.text("code"))
    }
    assertAllRejected(entries) { it.text("code") }
  }

  @Test fun `MP-09 requires must match exactly`() {
    val entries = plans("invalid").filter { it.text("group") == "requires" }
    assertTrue(entries.size >= 4)
    assertAllRejected(entries) { "E_PLAN_INVALID" }
  }

  @Test fun `MP-10 v1 rejects points and ignores the rest`() {
    val rejected = plans("v1Invalid")
    val ignored = plans("v1Ignored")
    assertTrue(rejected.size >= 4)
    assertTrue(ignored.size >= 3)
    assertAllRejected(rejected) { "E_PLAN_INVALID" }
    for (entry in ignored) {
      val id = entry.text("id")
      val plan = PlanParser.parse(entry.text("json"))
      assertTrue("$id: the plan has video segments", plan.video.isNotEmpty())
      for (segment in layersOf(plan).flatten() + plan.audio.flatten()) {
        assertNull("$id: masks", segment.masks)
        assertNull("$id: polyMasks", segment.polyMasks)
      }
    }
  }

  @Test fun `MP-11 the last duplicate wins and member order and exponents are free`() {
    assertEquals(listOf(triangle()), firstPolys("dup_points_last_wins"))
    assertEquals(listOf(triangle()), firstPolys("poly_key_order_any"))
    assertEquals(
      listOf(PolyMask(listOf(MaskPoint(25.0, 10.0), MaskPoint(90.0, 10.0), MaskPoint(50.0, 90.0)), 5.0, false)),
      firstPolys("poly_exponent")
    )
    val zero = firstPolys("poly_neg_zero").first()
    assertEquals(3, zero.points.size)
    for ((name, value) in listOf(
      "feather" to zero.feather, "x0" to zero.points[0].x, "y0" to zero.points[0].y, "y1" to zero.points[1].y
    )) assertEquals("poly_neg_zero $name: -0 reads as +0", 0L, java.lang.Double.doubleToRawLongBits(value))
    assertEquals(90.0, zero.points[1].x, 0.0)
  }

  @Test fun `MP-12 clipAudio and limitToSource keep poly masks`() {
    val polys = listOf(triangle(feather = 10.0), triangle(inverted = true))
    val segment = Segment(uri = "file:///a.mp4", start = 0.0, end = 4.0, sourceIn = 0.0, sourceOut = 4.0, speed = 1.0, polyMasks = polys)
    val shortened = TimeMap.clipAudio(segment, 2.0) ?: throw AssertionError("clipAudio returned null")
    assertEquals(2.0, shortened.end, 0.0)
    assertEquals(polys, shortened.polyMasks)
    assertNull(shortened.masks)
    assertEquals(polys, TimeMap.limitToSource(segment, 3.0)!!.polyMasks)

    val parsed = PlanParser.parse(valid("mixed_box_and_poly").text("json")).video.first()
    assertNotNull(parsed.polyMasks)
    assertNotNull(parsed.masks)
    val clipped = TimeMap.clipAudio(parsed, 2.0)!!
    assertEquals(parsed.polyMasks, clipped.polyMasks)
    assertEquals(parsed.masks, clipped.masks)
  }

  @Test fun `MP-13 the box mask types and GLSL are unchanged`() {
    assertEquals(2, MaskShape.values().size)
    assertNull(MaskShape.fromWire("custom"))
    assertEquals(baseFunctions, MaskGlsl.FUNCTIONS)
    assertEquals(baseRotatedFunctions, MaskGlsl.ROTATED_FUNCTIONS)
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

  @Test fun `MP-14 the uniform budget holds for every admissible segment`() {
    assertEquals(64, MaskPolyGlsl.FRAGMENT_UNIFORM_BUDGET)
    assertEquals(12, MaskPolyGlsl.BASE_UNIFORM_VECTORS)
    assertEquals(3, MaskPolyGlsl.BOX_UNIFORM_VECTORS)
    var maximum = 0
    for (boxes in 0..8) {
      for (counts in admissibleCounts(8 - boxes)) {
        val vectors = MaskPolyGlsl.uniformVectors(counts)
        assertEquals("$counts", counts.sumOf { (it + 1) / 2 + 1 }, vectors)
        val used = MaskPolyGlsl.BASE_UNIFORM_VECTORS + MaskPolyGlsl.BOX_UNIFORM_VECTORS * boxes + vectors
        assertTrue("boxes=$boxes counts=$counts uses $used", used <= MaskPolyGlsl.FRAGMENT_UNIFORM_BUDGET)
        maximum = maxOf(maximum, used)
      }
    }
    assertEquals(48, maximum)
  }

  /** Vectors taken by the uniform declarations: one per scalar or vector, an array by its length. */
  private fun declaredUniforms(source: String): Int {
    var total = 0
    val declarations = Regex("\\buniform\\s+(?:(?:lowp|mediump|highp)\\s+)?(?:float|int|bool|vec2|vec3|vec4)\\s+([^;]+);")
    for (match in declarations.findAll(source)) {
      for (declarator in match.groupValues[1].split(',')) {
        val parts = Regex("^\\s*\\w+\\s*(?:\\[\\s*(\\d+)\\s*\\])?\\s*$").find(declarator)
          ?: throw AssertionError("uniform array sizes must be integer literals: ${match.value}")
        total += parts.groupValues[1].ifEmpty { "1" }.toInt()
      }
    }
    assertEquals("every uniform declaration is counted", Regex("\\buniform\\b").findAll(source).count(), declarations.findAll(source).count())
    return total
  }

  @Test fun `MP-15 the poly GLSL declares exactly the budgeted uniforms and has only constant loops`() {
    val cases = listOf(
      listOf(3), listOf(4), listOf(5), listOf(16), listOf(16, 16), listOf(3, 5, 7), List(8) { 4 }, List(7) { 3 } + 11
    )
    val literalLoop = Regex("\\bfor\\s*\\(\\s*int\\s+(\\w+)\\s*=\\s*\\d+\\s*;\\s*\\1\\s*(?:<=|>=|<|>)\\s*\\d+\\s*;[^)]*\\)")
    for (counts in cases) {
      val text = MaskPolyGlsl.functions(counts)
      assertEquals("$counts: deterministic", text, MaskPolyGlsl.functions(counts))
      val code = text.replace(Regex("(?s)/\\*.*?\\*/"), " ").replace(Regex("//[^\n]*"), " ")
      assertEquals("$counts: uniform vectors", MaskPolyGlsl.uniformVectors(counts), declaredUniforms(code))
      assertTrue("$counts: no while", !Regex("\\bwhile\\b").containsMatchIn(code))
      assertEquals(
        "$counts: every for has integer literal bounds",
        Regex("\\bfor\\b").findAll(code).count(), literalLoop.findAll(code).count()
      )
    }
  }
}
