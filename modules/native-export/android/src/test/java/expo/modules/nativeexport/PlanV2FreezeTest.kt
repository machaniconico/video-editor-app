package expo.modules.nativeexport

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// RenderPlan v2 slice 3 (time.freeze): frozen RED suite, SPEC .omc/plans/render-plan-v2-freeze-spec.md sections 3, 4
// and 6.3, as amended by render-plan-v2-freeze-acceptance-amendment.md B.1.
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// The seam is fixed by SPEC 6.3:
//   Segment.freezeAt: Double?                                   defaulted; passed here by name
//   PlanParser.capabilities
//   FreezeMath.timing(segment, duration)                        -> holdStartUs, holdEndUs, sourceUs (Long), or null
//   FreezeMath.sourceRange(sourceUs, availableStartUs, availableEndUs)   Long in, -> (startUs, endUs), or null
// The (startUs, endUs) result is read by destructuring, which a Pair and a data class both satisfy.
// Expected baseline failure: compile errors on Segment.freezeAt and FreezeMath only.
// All vectors are in modules/native-export/test-vectors/freeze-v2.json, shared with the Swift and vitest suites. LUT
// placeholders are filled from look-v2.json.
class PlanV2FreezeTest {
  // Gradle runs unit tests with the Gradle project directory as working directory, so walk upwards.
  private fun load(name: String): JsonObject {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    while (dir != null) {
      for (path in listOf("test-vectors/$name", "modules/native-export/test-vectors/$name")) {
        val file = File(dir, path)
        if (file.isFile) return JsonParser.parseString(file.readText()).asJsonObject
      }
      dir = dir.parentFile
    }
    throw AssertionError("$name not found above ${System.getProperty("user.dir")}")
  }

  private val root: JsonObject by lazy { load("freeze-v2.json") }
  private val blobs: JsonObject by lazy { load("look-v2.json").getAsJsonObject("blobs") }

  private fun vectors(key: String): List<JsonObject> = root.getAsJsonArray(key).map { it.asJsonObject }

  private fun expand(template: String): String {
    var text = template
    for ((name, value) in blobs.entrySet()) {
      for (field in listOf("id", "data")) {
        val token = "{{$name.$field}}"
        if (token in text) text = text.replace(token, value.asJsonObject.get(field).asString)
      }
    }
    return text
  }

  // Each vector also prints one FREEZE-VECTOR line, the per-vector record of amendment B.4.
  @Test fun FV_parseVectors() {
    val all = vectors("parse")
    assertEquals("number of parse vectors", 40, all.size)
    val failures = mutableListOf<String>()

    for (vector in all) {
      val id = vector.get("id").asString
      val expect = vector.get("expect").asString
      val plan = expand(vector.get("plan").asString)
      val problems = mutableListOf<String>()
      if ("{{" in plan) problems += "unexpanded placeholder"

      val outcome = runCatching { PlanParser.parse(plan) }
      val thrown = outcome.exceptionOrNull()
      val actual = when (thrown) {
        null -> "ok"
        is ExportFailure -> thrown.code
        else -> thrown.toString()
      }
      if (actual != expect) {
        problems += "expected $expect but got $actual"
      } else if (expect == "ok") {
        val parsed = outcome.getOrThrow()
        val wanted = vector.getAsJsonArray("freezeAts").map { if (it.isJsonNull) null else it.asDouble }
        val got = parsed.video.map { it.freezeAt }
        if (got != wanted) problems += "freezeAt expected $wanted got $got"
        if (parsed.audio.flatten().any { it.freezeAt != null }) problems += "an audio segment has freezeAt"
        if (vector.has("looks")) {
          val looks = vector.getAsJsonArray("looks").map { expand(it.asString) }
          if (parsed.video.mapNotNull { it.look?.lutId } != looks) problems += "look was not preserved"
        }
      }
      println("FREEZE-VECTOR $id expect=$expect actual=$actual ${if (problems.isEmpty()) "AGREE" else "DISAGREE"}")
      failures += problems.map { "$id: $it" }
    }
    assertTrue("parse vector failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  @Test fun FT_timingVectors() {
    val all = vectors("timing")
    assertEquals("number of timing vectors", 8, all.size)
    val failures = mutableListOf<String>()

    for (vector in all) {
      val id = vector.get("id").asString
      fun value(key: String): Double = vector.get(key).asDouble
      val segment = Segment(
        "file:///a.mp4", value("start"), value("end"), value("sourceIn"), value("sourceOut"), value("speed"),
        freezeAt = value("at")
      )
      val got = FreezeMath.timing(segment, value("duration"))
      val expect = vector.get("expect")
      if (expect.isJsonNull) {
        if (got != null) failures += "$id: nothing is held, got $got"
        continue
      }
      if (got == null) {
        failures += "$id: expected a hold, got null"
        continue
      }
      val want = listOf("holdStartUs", "holdEndUs", "sourceUs").map { expect.asJsonObject.get(it).asLong }
      val actual = listOf(got.holdStartUs, got.holdEndUs, got.sourceUs)
      if (actual != want) failures += "$id: (holdStartUs, holdEndUs, sourceUs) expected $want got $actual"
    }
    assertTrue("timing vector failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  @Test fun FS_sourceRangeVectors() {
    val all = vectors("sourceRange")
    assertEquals("number of source-range vectors", 7, all.size)
    val failures = mutableListOf<String>()

    for (vector in all) {
      val id = vector.get("id").asString
      // Microseconds are strings in the file so that Long.MAX_VALUE survives every JSON reader.
      fun value(key: String): Long = vector.get(key).asString.toLong()
      val got = FreezeMath.sourceRange(value("sourceUs"), value("availableStartUs"), value("availableEndUs"))
      val expect = vector.get("expect")
      if (expect.isJsonNull) {
        if (got != null) failures += "$id: nothing was on screen, got $got"
        continue
      }
      if (got == null) {
        failures += "$id: expected a range, got null"
        continue
      }
      val (startUs, endUs) = got
      val want = listOf("startUs", "endUs").map { expect.asJsonObject.get(it).asString.toLong() }
      if (listOf(startUs, endUs) != want) failures += "$id: expected $want got [$startUs, $endUs]"
    }
    assertTrue("source-range vector failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  @Test fun capabilities_freeze() {
    val eight = listOf("audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion")
    assertEquals((eight + "audio.pan").sorted(), PlanParser.capabilities.sorted())
    assertEquals("no duplicates and nothing extra", 20, PlanParser.capabilities.size)
    assertEquals("vector file", eight, root.getAsJsonArray("capabilities").map { it.asString })
    assertEquals("the geometry list does not grow", 2, PlanParser.supportedFeatures.size)
  }

  @Test fun clip_preservesFreeze() {
    val segment = Segment("file:///a.mp4", 5.0, 6.5, 0.0, 3.0, 2.0, freezeAt = 5.5)

    val shorter = TimeMap.clipAudio(segment, 6.0)!!
    assertEquals(6.0, shorter.end, 0.0)
    assertEquals(2.0, shorter.sourceOut, 1e-12)
    assertEquals("clipped to 6 s: freeze was dropped", 5.5, shorter.freezeAt!!, 0.0)

    val unchanged = TimeMap.clipAudio(segment, 60.0)!!
    assertEquals(6.5, unchanged.end, 0.0)
    assertEquals("clipped to 60 s: freeze was dropped", 5.5, unchanged.freezeAt!!, 0.0)

    val plain = Segment("file:///a.mp4", 5.0, 6.5, 0.0, 3.0, 2.0)
    assertNull("freezeAt defaults to null", plain.freezeAt)
    assertNull("a segment without a freeze must stay without one", TimeMap.clipAudio(plain, 6.0)!!.freezeAt)
  }
}
