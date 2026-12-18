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

// key.mask (keyframed position / size / rotation of clip masks): frozen RED suite,
// SPEC R3 / S6 `key.mask` sections 3, 4, 6, 7, 8 and 10.4. Test-author file written from the SPEC only.
// Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 7: MaskKeyframe(t, x, y, width, height, rotation, ease: String),
// SegmentMask(..., rotation: Double? = null, keyframes: List<MaskKeyframe>? = null),
// MaskMath { KEY_FEATURE, MAX_KEYFRAMES, usesKey(mask), state(mask, time), uniforms(mask, time, aspect),
// coverage(RotatedUniforms, x, y), alpha(masks, x, y, time, aspect) }, MaskGlsl { FUNCTIONS, ROTATED_FUNCTIONS },
// PlanParser.capabilities (17 names), TimeMap.clipAudio(segment, duration).
// Expected baseline failure: compile errors on MaskKeyframe / SegmentMask.rotation / the new MaskMath and MaskGlsl members.
// Vectors: modules/native-export/test-vectors/mask-keyframe-v1.json (scripts/gen-mask-keyframe-vectors.mjs).
class PlanV2MaskKeyframeTest {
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
    throw AssertionError("$name not found (node scripts/gen-mask-keyframe-vectors.mjs)")
  }

  private val root: JsonObject by lazy { vectorFile("mask-keyframe-v1.json") }

  private fun plans(section: String): List<JsonObject> =
    root.getAsJsonObject("plans").getAsJsonArray(section).map { it.asJsonObject }

  private fun objects(name: String): List<JsonObject> = root.getAsJsonArray(name).map { it.asJsonObject }

  private fun JsonObject.text(name: String): String = get(name).asString

  private fun JsonObject.number(name: String): Double = get(name).asDouble

  private fun keyOf(element: JsonElement): MaskKeyframe {
    val o = element.asJsonObject
    return MaskKeyframe(o.number("t"), o.number("x"), o.number("y"), o.number("width"), o.number("height"), o.number("rotation"), o.text("ease"))
  }

  private fun maskOf(element: JsonElement, id: String): SegmentMask {
    val o = element.asJsonObject
    val shape = MaskShape.fromWire(o.text("shape")) ?: throw AssertionError("$id: ${o.text("shape")} is not a MaskShape")
    return SegmentMask(
      shape, o.number("x"), o.number("y"), o.number("width"), o.number("height"), o.number("feather"), o.get("inverted").asBoolean,
      rotation = o.get("rotation")?.asDouble,
      keyframes = o.getAsJsonArray("keyframes")?.map { keyOf(it) }
    )
  }

  private fun masksOf(element: JsonElement, id: String): List<SegmentMask> = element.asJsonArray.map { maskOf(it, id) }

  private fun key(
    t: Double, x: Double, y: Double, width: Double, height: Double, rotation: Double = 0.0, ease: String = "linear"
  ) = MaskKeyframe(t, x, y, width, height, rotation, ease)

  /** The base mask of the plan vectors: rectangle 10/20/30/40, feather 0. */
  private fun baseMask(rotation: Double? = null, keyframes: List<MaskKeyframe>? = null) =
    SegmentMask(MaskShape.RECTANGLE, 10.0, 20.0, 30.0, 40.0, 0.0, false, rotation = rotation, keyframes = keyframes)

  /** Layer 0 is `video`, layers 1.. are `overlays`. */
  private fun layersOf(plan: RenderPlan): List<List<Segment>> = listOf(plan.video) + plan.overlays

  private fun valid(id: String): JsonObject =
    plans("valid").firstOrNull { it.text("id") == id } ?: throw AssertionError("valid plan $id is missing")

  private fun firstMasks(id: String): List<SegmentMask> =
    PlanParser.parse(valid(id).text("json")).video.first().masks ?: throw AssertionError("$id: no masks on layer 0 segment 0")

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

  private val seventeenCapabilities = listOf(
    "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity",
    "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
  )

  private val requiredValid = listOf(
    "rot_only", "rot_zero", "rot_neg_zero", "rot_bounds", "kf_single", "kf_four_eases", "kf_256", "kf_with_base_rotation", "kf_exponent",
    "kf_neg_zero", "kf_key_order_any", "dup_keyframes_last_wins", "dup_inner_last_wins", "mixed_static_and_animated",
    "kf_outside_segment", "kf_with_freeze", "overlay_layer_kf"
  )

  private val requiredInvalid = mapOf(
    "rotation" to listOf("rot_null", "rot_string", "rot_bool", "rot_array", "rot_above", "rot_below", "rot_nonfinite"),
    "keyframes-shape" to listOf("kf_null", "kf_object", "kf_empty", "kf_257", "kf_entry_null", "kf_entry_array", "kf_entry_number"),
    "keyframe-keys" to listOf("kf_missing_t", "kf_missing_x", "kf_missing_rotation", "kf_missing_ease", "kf_extra_id", "kf_segment_key_shape"),
    "keyframe-values" to listOf(
      "kf_t_negative", "kf_t_above", "kf_t_string", "kf_t_bool", "kf_t_nonfinite", "kf_x_below", "kf_x_above", "kf_y_string",
      "kf_width_above", "kf_height_bool", "kf_rot_above", "kf_rot_below", "kf_ease_bezier", "kf_ease_case", "kf_ease_number",
      "kf_ease_empty"
    ),
    "order" to listOf("kf_t_equal", "kf_t_descending"),
    "keys" to listOf("mask_extra_angle"),
    "requires" to listOf(
      "req_missing_for_rotation", "req_missing_for_keyframes", "req_extra_key_mask", "req_key_mask_without_fx_mask", "req_key_mask_no_masks"
    ),
    "dup" to listOf("dup_keyframes_last_invalid", "dup_rotation_last_invalid"),
    "version" to listOf("req_unknown_feature")
  )

  /** MaskGlsl.FUNCTIONS as of the baseline (N1). */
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

  @Test fun `KM-01 capabilities are seventeen ascending names with key mask at index 8`() {
    val vectorCapabilities = root.getAsJsonArray("capabilities").map { it.asString }
    assertEquals(seventeenCapabilities, vectorCapabilities)
    assertEquals((vectorCapabilities + "audio.pan").sorted(), PlanParser.capabilities)
    assertEquals(20, PlanParser.capabilities.size)
    assertEquals(PlanParser.capabilities.sorted(), PlanParser.capabilities)
    assertEquals(11, PlanParser.capabilities.indexOf("key.mask"))
    assertEquals(12, PlanParser.capabilities.indexOf("key.opacity"))
  }

  @Test fun `KM-02 feature name and keyframe limit`() {
    assertEquals("key.mask", MaskMath.KEY_FEATURE)
    assertEquals(256, MaskMath.MAX_KEYFRAMES)
    assertEquals(root.getAsJsonObject("limits").get("maxKeyframes").asInt, MaskMath.MAX_KEYFRAMES)
    assertTrue(PlanParser.capabilities.contains(MaskMath.KEY_FEATURE))
  }

  @Test fun `KM-03 states match every vector`() {
    val entries = objects("states")
    assertTrue(entries.size >= 16)
    assertTrue(entries.any { it.get("exact").asBoolean } && entries.any { !it.get("exact").asBoolean })
    for (entry in entries) {
      val id = entry.text("id")
      val got = MaskMath.state(maskOf(entry.get("mask"), id), entry.number("t"))
      val want = entry.getAsJsonObject("out")
      val exact = entry.get("exact").asBoolean
      for ((name, value) in listOf("x" to got.x, "y" to got.y, "width" to got.width, "height" to got.height, "rotation" to got.rotation)) {
        if (exact) assertTrue("$id $name: got $value, want exactly ${want.number(name)}", value == want.number(name))
        else assertEquals("$id $name", want.number(name), value, 1e-12)
      }
    }
  }

  @Test fun `KM-04 uniforms match every vector`() {
    val entries = objects("uniforms")
    assertTrue(entries.isNotEmpty())
    for (entry in entries) {
      val id = entry.text("id")
      val got = MaskMath.uniforms(maskOf(entry.get("mask"), id), entry.number("t"), entry.number("aspect"))
      val want = entry.getAsJsonObject("uniforms")
      for ((name, value) in listOf(
        "cx" to got.cx, "cy" to got.cy, "hw" to got.hw, "hh" to got.hh, "feather" to got.feather,
        "rc" to got.rc, "rx" to got.rx, "ry" to got.ry
      )) assertEquals("$id $name", want.number(name), value, 1e-12)
      assertEquals("$id ellipse", want.get("ellipse").asBoolean, got.ellipse)
      assertEquals("$id inverted", want.get("inverted").asBoolean, got.inverted)
    }
  }

  @Test fun `KM-05 coverage matches every vector`() {
    val entries = objects("coverage")
    assertTrue(entries.size >= 60)
    assertEquals(setOf("anchor", "grid", "ramp", "exact", "static-equal"), entries.map { it.text("group") }.toSet())
    for (entry in entries) {
      val id = entry.text("id")
      val uniforms = MaskMath.uniforms(maskOf(entry.get("mask"), id), entry.number("t"), entry.number("aspect"))
      val got = MaskMath.coverage(uniforms, entry.number("u"), entry.number("v"))
      if (entry.text("group") == "exact") assertTrue("$id: got $got, want exactly ${entry.number("out")}", got == entry.number("out"))
      else assertEquals(id, entry.number("out"), got, 1e-9)
    }
  }

  @Test fun `KM-06 static masks are bit equal to the existing coverage`() {
    val entries = objects("coverage").filter { it.text("group") == "static-equal" }
    assertTrue(entries.isNotEmpty())
    for (entry in entries) {
      val id = entry.text("id")
      val mask = maskOf(entry.get("mask"), id)
      assertNull(id, mask.rotation)
      assertNull(id, mask.keyframes)
      assertFalse(id, MaskMath.usesKey(mask))
      val u = entry.number("u")
      val v = entry.number("v")
      val rotated = MaskMath.coverage(MaskMath.uniforms(mask, entry.number("t"), entry.number("aspect")), u, v)
      val existing = MaskMath.coverage(MaskMath.uniforms(mask), u, v)
      assertTrue("$id: $rotated != $existing", rotated == existing)
    }
    assertTrue("rotation 0 is still a member", MaskMath.usesKey(baseMask(rotation = 0.0)))
    assertTrue(MaskMath.usesKey(baseMask(keyframes = listOf(key(1.0, 0.0, 0.0, 20.0, 20.0)))))
  }

  @Test fun `KM-07 combined alpha matches every vector`() {
    val entries = objects("combined")
    assertTrue(entries.any { it.getAsJsonArray("masks").size() == 0 })
    for (entry in entries) {
      val id = entry.text("id")
      val got = MaskMath.alpha(
        masksOf(entry.get("masks"), id), entry.number("u"), entry.number("v"), entry.number("t"), entry.number("aspect")
      )
      assertEquals(id, entry.number("out"), got, 1e-9)
    }
    assertEquals(1.0, MaskMath.alpha(emptyList(), 0.5, 0.5, 0.0, 1.0), 0.0)
  }

  @Test fun `KM-08 every valid plan parses with the expected masks`() {
    val entries = plans("valid")
    val ids = entries.map { it.text("id") }.toSet()
    assertTrue("missing valid ids: ${requiredValid - ids}", ids.containsAll(requiredValid))
    for (entry in entries) {
      val id = entry.text("id")
      val layers = layersOf(PlanParser.parse(entry.text("json")))
      val expected = entry.getAsJsonArray("expected").map { layer ->
        layer.asJsonArray.map { if (it.isJsonNull) null else masksOf(it, id) }
      }
      assertEquals("$id: layers", expected.size, layers.size)
      expected.forEachIndexed { layerIndex, expectedLayer ->
        assertEquals("$id layer $layerIndex: segments", expectedLayer.size, layers[layerIndex].size)
        expectedLayer.forEachIndexed { index, masks ->
          assertEquals("$id layer $layerIndex segment $index: masks", masks, layers[layerIndex][index].masks)
        }
      }
    }
    val zero = firstMasks("rot_zero").first().rotation
    assertNotNull("rot_zero keeps rotation 0, not null", zero)
    assertEquals(0.0, zero!!, 0.0)
    val negativeZero = firstMasks("rot_neg_zero").first().rotation
    assertNotNull("rot_neg_zero", negativeZero)
    assertEquals("-0 reads as +0", 0L, java.lang.Double.doubleToRawLongBits(negativeZero!!))
    val first = firstMasks("kf_neg_zero").first().keyframes?.first() ?: throw AssertionError("kf_neg_zero has a keyframe")
    for ((name, value) in listOf(
      "t" to first.t, "x" to first.x, "y" to first.y, "width" to first.width, "height" to first.height, "rotation" to first.rotation
    )) assertEquals("kf_neg_zero $name: -0 reads as +0", 0L, java.lang.Double.doubleToRawLongBits(value))
    assertEquals(256, firstMasks("kf_256").first().keyframes?.size)
  }

  @Test fun `KM-09 every invalid plan fails with the vector code`() {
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

  @Test fun `KM-10 requires must match exactly`() {
    val entries = plans("invalid").filter { it.text("group") == "requires" }
    assertTrue(entries.size >= 5)
    assertAllRejected(entries) { "E_PLAN_INVALID" }
  }

  @Test fun `KM-11 v1 rejects mask motion and ignores the rest`() {
    val rejected = plans("v1Invalid")
    val ignored = plans("v1Ignored")
    assertTrue(rejected.size >= 4)
    assertTrue(ignored.size >= 4)
    assertAllRejected(rejected) { "E_PLAN_INVALID" }
    for (entry in ignored) {
      val id = entry.text("id")
      val plan = PlanParser.parse(entry.text("json"))
      assertTrue("$id: the plan has video segments", plan.video.isNotEmpty())
      for (segment in layersOf(plan).flatten()) assertNull("$id: video", segment.masks)
      for (segment in plan.audio.flatten()) assertNull("$id: audio", segment.masks)
    }
  }

  @Test fun `KM-12 the last duplicate wins and member order and exponents are free`() {
    val first = key(1.0, 0.0, 0.0, 20.0, 20.0)
    val second = key(3.0, 80.0, 40.0, 40.0, 60.0, 90.0, "ease-in")
    assertEquals(listOf(baseMask(keyframes = listOf(first, second))), firstMasks("dup_keyframes_last_wins"))
    assertEquals(listOf(baseMask(rotation = 15.0)), firstMasks("dup_rotation_last_wins"))
    assertEquals(
      listOf(baseMask(keyframes = listOf(key(2.0, 11.0, 12.0, 13.0, 14.0, 16.0, "ease-out")))),
      firstMasks("dup_inner_last_wins")
    )
    assertEquals(listOf(baseMask(rotation = 15.0, keyframes = listOf(first, second))), firstMasks("kf_key_order_any"))
    assertEquals(listOf(baseMask(keyframes = listOf(key(1.0, 25.0, 10.0, 50.0, 50.0, 5.0)))), firstMasks("kf_exponent"))
    val lastInvalid = plans("invalid").filter { it.text("group") == "dup" }
    assertTrue(lastInvalid.map { it.text("id") }.containsAll(listOf("dup_keyframes_last_invalid", "dup_rotation_last_invalid")))
    assertAllRejected(lastInvalid) { "E_PLAN_INVALID" }
  }

  @Test fun `KM-13 clipAudio and limitToSource keep rotation and keyframes`() {
    val masks = listOf(
      baseMask(rotation = -30.0),
      baseMask(keyframes = listOf(key(1.0, 0.0, 0.0, 20.0, 20.0), key(3.0, 80.0, 40.0, 40.0, 60.0, 90.0, "ease-in")))
    )
    val segment = Segment(uri = "file:///a.mp4", start = 0.0, end = 4.0, sourceIn = 0.0, sourceOut = 4.0, speed = 1.0, masks = masks)
    val shortened = TimeMap.clipAudio(segment, 2.0) ?: throw AssertionError("clipAudio returned null")
    assertEquals(2.0, shortened.end, 0.0)
    assertEquals(masks, shortened.masks)
    assertEquals(-30.0, shortened.masks!!.first().rotation!!, 0.0)
    assertEquals("keys after the new end stay", listOf(1.0, 3.0), shortened.masks!!.last().keyframes!!.map { it.t })
    assertEquals(masks, TimeMap.limitToSource(segment, 3.0)!!.masks)

    val parsed = PlanParser.parse(valid("mixed_static_and_animated").text("json")).video.first()
    assertNotNull(parsed.masks)
    assertEquals(parsed.masks, TimeMap.clipAudio(parsed, 2.0)!!.masks)
  }

  @Test fun `KM-14 the existing GLSL is unchanged and the rotated function is separate`() {
    assertEquals(baseFunctions, MaskGlsl.FUNCTIONS)
    assertTrue(MaskGlsl.ROTATED_FUNCTIONS.contains("maskCoverageRotated("))
  }
}
