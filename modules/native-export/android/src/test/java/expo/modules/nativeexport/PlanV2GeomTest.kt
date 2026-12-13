package expo.modules.nativeexport

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.lang.reflect.Modifier
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// RenderPlan v2 slice 1 (geom.crop + geom.flip): frozen RED suite, SPEC .omc/plans/render-plan-v2-geom-spec.md section 5.
//
// SPEC fixes only: Segment.geom (defaulted), Geom(crop, flipH, flipV), CropInsets(t, r, b, l),
// PlanParser.supportedFeatures, GeomMath.layout(width, height, geom, outWidth, outHeight) returning
// .crop / .dest / .sourcePoint(x, y). Open details are confined to the adapters below.
// Assumed: layout takes Int sizes (like AspectFit.calculate) and Double crop fractions; sourcePoint takes Double x, y
// and returns null outside the destination; .crop/.dest/the point are read reflectively as numbers in declaration order
// (x, y, width, height) or as a Pair. Expected baseline failure: compile errors on Geom / CropInsets / GeomMath /
// supportedFeatures / Segment.geom only. The vector file is shared with the Swift test.
class PlanV2GeomTest {
  // --- seam adapters ---------------------------------------------------------------------------------

  private fun makeGeom(json: JsonObject): Geom {
    val crop = json.get("crop")?.takeIf { it.isJsonObject }?.asJsonObject?.let {
      CropInsets(it.get("t").asDouble, it.get("r").asDouble, it.get("b").asDouble, it.get("l").asDouble)
    }
    return Geom(crop, json.get("flipH")?.asBoolean ?: false, json.get("flipV")?.asBoolean ?: false)
  }

  private fun layoutOf(vector: JsonObject, geom: Geom) = GeomMath.layout(
    vector.get("width").asInt, vector.get("height").asInt, geom,
    vector.get("outWidth").asInt, vector.get("outHeight").asInt
  )

  /** Numbers of a rect or point in declaration order; null for a null value. */
  private fun nums(value: Any?): List<Double>? = when (value) {
    null -> null
    is Number -> listOf(value.toDouble())
    is Pair<*, *> -> (nums(value.first) ?: emptyList()) + (nums(value.second) ?: emptyList())
    is DoubleArray -> value.toList()
    is FloatArray -> value.map { it.toDouble() }
    is List<*> -> value.flatMap { nums(it) ?: emptyList() }
    else -> value.javaClass.declaredFields
      .filter { !Modifier.isStatic(it.modifiers) }
      .mapNotNull { field ->
        field.isAccessible = true
        (field.get(value) as? Number)?.toDouble()
      }
  }

  // --- vector file -----------------------------------------------------------------------------------

  // Gradle runs unit tests with the Gradle project directory (modules/native-export/android) as working
  // directory, not the module directory, so walk upwards instead of assuming a fixed depth.
  private fun vectorFile(): File {
    val names = listOf("test-vectors/geom-v2.json", "modules/native-export/test-vectors/geom-v2.json")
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
    throw AssertionError("geom-v2.json not found; tried:\n" + tried.joinToString("\n"))
  }

  private fun vectors(): JsonObject = JsonParser.parseString(vectorFile().readText()).asJsonObject

  private fun JsonArray.objects(): List<JsonObject> = map { it.asJsonObject }
  private fun JsonElement.doubles(): List<Double> = asJsonArray.map { it.asDouble }

  // --- tests -----------------------------------------------------------------------------------------

  @Test fun PV_parseVectors() {
    val vectors = vectors().getAsJsonArray("parse").objects()
    assertEquals("number of parse vectors", 49, vectors.size)
    val failures = mutableListOf<String>()

    for (vector in vectors) {
      val id = vector.get("id").asString
      val expect = vector.get("expect").asString
      val outcome = runCatching { PlanParser.parse(vector.get("plan").asString) }
      val thrown = outcome.exceptionOrNull()

      if (expect != "ok") {
        when {
          thrown == null -> failures += "$id: expected $expect but the plan parsed"
          thrown !is ExportFailure -> failures += "$id: expected $expect but got $thrown"
          thrown.code != expect -> failures += "$id: expected $expect but got ${thrown.code} (${thrown.message})"
        }
        continue
      }
      if (thrown != null) {
        failures += "$id: expected ok but got $thrown"
        continue
      }

      val wanted = vector.getAsJsonArray("geoms")
      val actual = outcome.getOrThrow().video.map { it.geom }
      if (actual.size != wanted.size()) {
        failures += "$id: expected ${wanted.size()} video segments, got ${actual.size}"
        continue
      }
      for ((index, element) in wanted.withIndex()) {
        val label = "$id segment $index"
        val got = actual[index]
        if (element.isJsonNull) {
          if (got != null) failures += "$label: geom must be null, got $got"
          continue
        }
        if (got == null) {
          failures += "$label: geom must be present"
          continue
        }
        val want = element.asJsonObject
        if (got.flipH != want.get("flipH").asBoolean) failures += "$label: flipH"
        if (got.flipV != want.get("flipV").asBoolean) failures += "$label: flipV"
        val wantCrop = want.get("crop")
        val gotCrop = got.crop
        when {
          wantCrop == null || wantCrop.isJsonNull -> if (gotCrop != null) failures += "$label: crop must be null"
          gotCrop == null -> failures += "$label: crop must be present"
          else -> {
            val crop = wantCrop.asJsonObject
            for ((side, value) in listOf("t" to gotCrop.t, "r" to gotCrop.r, "b" to gotCrop.b, "l" to gotCrop.l)) {
              if (Math.abs(value - crop.get(side).asDouble) > 1e-9) {
                failures += "$label: crop.$side expected ${crop.get(side).asDouble} got $value"
              }
            }
          }
        }
      }
    }
    assertTrue("parse vector failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  @Test fun GM_layoutVectors() {
    val root = vectors()
    val layouts = root.getAsJsonArray("layout").objects()
    assertEquals("number of layout vectors", 10, layouts.size)
    val tolerance = root.get("tolerance").asDouble
    val failures = mutableListOf<String>()

    fun close(label: String, got: List<Double>?, want: List<Double>) {
      if (got == null || got.size != want.size || got.indices.any { Math.abs(got[it] - want[it]) > tolerance }) {
        failures += "$label: expected $want got $got"
      }
    }

    for (vector in layouts) {
      val id = vector.get("id").asString
      vector.getAsJsonArray("cases").objects().forEachIndexed { caseIndex, entry ->
        val layout = layoutOf(vector, makeGeom(entry.getAsJsonObject("geom")))
        val label = "$id case $caseIndex"
        close("$label crop", nums(layout.crop), vector.get("crop").doubles())
        close("$label dest", nums(layout.dest), vector.get("dest").doubles())
        for (point in entry.getAsJsonArray("points").objects()) {
          val out = point.get("out").doubles()
          val got = nums(layout.sourcePoint(out[0], out[1]))
          val src = point.get("src")
          if (src.isJsonNull) {
            if (got != null) failures += "$label out $out: must be outside the destination (null), got $got"
          } else {
            close("$label out $out src", got, src.doubles())
          }
        }
      }
    }
    assertTrue("layout vector failures:\n" + failures.joinToString("\n"), failures.isEmpty())
  }

  @Test fun supportedFeatures_exact() {
    assertEquals(listOf("geom.crop", "geom.flip"), PlanParser.supportedFeatures.sorted())
    assertEquals("no duplicates and nothing extra", 2, PlanParser.supportedFeatures.size)
    val fromFile = vectors().getAsJsonArray("supportedFeatures").map { it.asString }
    assertEquals("vector file and parser agree", fromFile, PlanParser.supportedFeatures.sorted())
  }

  @Test fun clip_preservesGeom() {
    val geom = Geom(CropInsets(0.1, 0.2, 0.3, 0.35), true, false)
    val segment = Segment("file:///a.mp4", 5.0, 6.5, 0.0, 3.0, 2.0, geom = geom)

    fun assertSame(label: String, got: Geom?) {
      assertNotNull("$label: geom was dropped", got)
      assertEquals("$label: equal geom", geom, got)
      assertEquals("$label: flipH", true, got!!.flipH)
      assertEquals("$label: flipV", false, got.flipV)
      val crop = got.crop
      assertNotNull("$label: crop was dropped", crop)
      assertEquals("$label: t", 0.1, crop!!.t, 1e-12)
      assertEquals("$label: r", 0.2, crop.r, 1e-12)
      assertEquals("$label: b", 0.3, crop.b, 1e-12)
      assertEquals("$label: l", 0.35, crop.l, 1e-12)
    }

    val shorter = TimeMap.clipAudio(segment, 6.0)!!
    assertEquals(6.0, shorter.end, 0.0)
    assertEquals(2.0, shorter.sourceOut, 1e-12)
    assertSame("clipped to 6 s", shorter.geom)

    val unchanged = TimeMap.clipAudio(segment, 60.0)!!
    assertEquals(6.5, unchanged.end, 0.0)
    assertSame("clipped to 60 s", unchanged.geom)

    val plain = Segment("file:///a.mp4", 5.0, 6.5, 0.0, 3.0, 2.0)
    assertNull("a segment without geom must stay without geom", TimeMap.clipAudio(plain, 6.0)!!.geom)
  }
}
