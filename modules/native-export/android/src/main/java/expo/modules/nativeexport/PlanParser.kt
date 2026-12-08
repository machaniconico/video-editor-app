package expo.modules.nativeexport

import com.google.gson.GsonBuilder
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.Strictness
import java.math.BigDecimal

internal class ExportFailure(val code: String, message: String, cause: Throwable? = null) :
  Exception(message, cause)

internal data class Output(
  val width: Int, val height: Int, val fps: Int, val videoCodec: String,
  val videoBitrate: Int, val audioBitrate: Int, val duration: Double, val background: Int
)

internal data class Segment(
  val uri: String, val start: Double, val end: Double,
  val sourceIn: Double, val sourceOut: Double, val speed: Double, val gain: Float = 1f
)

internal data class Outline(val color: Int, val width: Float)
internal data class Shadow(val color: Int, val dx: Float, val dy: Float, val blur: Float)
internal data class Background(val color: Int, val padH: Float, val padV: Float, val radius: Float)

internal data class TextLayer(
  val text: String, val window: TextWindow, val x: Float, val y: Float,
  val rotation: Float, val fontSize: Float, val family: String?, val bold: Boolean, val italic: Boolean,
  val align: String, val letterSpacing: Float, val lineHeight: Float, val color: Int,
  val outline: Outline?, val shadow: Shadow?, val background: Background?
)

internal data class RenderPlan(
  val output: Output, val video: List<Segment>, val audio: List<List<Segment>>, val texts: List<TextLayer>
)

internal object PlanParser {
  private val gson = GsonBuilder().setStrictness(Strictness.STRICT).create()

  fun parse(json: String): RenderPlan {
    try {
      val root = gson.fromJson(json, JsonObject::class.java) ?: error("Empty JSON")
      val version = root.get("version")
      if (version?.isJsonPrimitive != true || !version.asJsonPrimitive.isNumber ||
        version.asBigDecimal.compareTo(BigDecimal.ONE) != 0
      ) {
        throw ExportFailure("E_PLAN_VERSION", "Unsupported render plan version")
      }
      val out = root.getAsJsonObject("output")
      val width = out.int("width")
      val height = out.int("height")
      val fps = out.int("fps")
      val duration = out.time("durationSec")
      val codec = out.string("videoCodec")
      require(width % 2 == 0 && height % 2 == 0 && fps in setOf(24, 30, 60))
      require(duration > 0 && TimeMap.us(duration) > 0 && codec in setOf("h264", "hevc"))
      require(out.int("audioSampleRate") == 48000 && out.int("audioChannels") == 2)
      val output = Output(width, height, fps, codec, out.int("videoBitrate"), out.int("audioBitrate"),
        duration, out.color("background"))
      val video = root.objects("videoLayers").single().segments()
      require(video.any { TimeMap.us(minOf(it.end, duration)) > TimeMap.us(it.start) })
      val audio = root.objects("audioLayers").map { it.segments(audio = true) }
      return RenderPlan(output, video, audio, root.objects("texts").map(::text))
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: RuntimeException) {
      throw ExportFailure("E_PLAN_INVALID", "Invalid render plan", failure)
    }
  }

  private fun JsonObject.segments(audio: Boolean = false): List<Segment> {
    var previousEnd = 0.0
    return objects("segments").map { segment ->
      val start = segment.time("start")
      val end = segment.time("end")
      val sourceIn = segment.time("sourceIn")
      val sourceOut = segment.time("sourceOut")
      val speed = segment.number("speed")
      val uri = segment.string("uri")
      val gain = if (audio) segment.float("gain") else 1f
      require(start >= previousEnd && end > start && sourceIn >= 0 && sourceOut > sourceIn)
      require(speed > 0 && speed.toFloat().let { it.isFinite() && it > 0 } && gain in 0f..2f)
      require(uri.isNotBlank())
      previousEnd = end
      Segment(uri, start, end, sourceIn, sourceOut, speed, gain)
    }
  }

  private fun text(value: JsonObject): TextLayer = with(value) {
    val start = time("start")
    val end = time("end")
    val size = float("fontSizePx")
    val lineHeight = float("lineHeight")
    val align = string("align")
    require(start >= 0 && end > start && size > 0 && lineHeight > 0)
    require(align in setOf("left", "center", "right"))
    TextLayer(
      string("text"), TextWindow(start, end), float("x"), float("y"),
      float("rotationDeg"), size, optional("fontFamily")?.let { string("fontFamily") },
      bool("bold"), bool("italic"), align, float("letterSpacingPx"), lineHeight, color("color"),
      optional("outline")?.asJsonObject?.let { Outline(it.color("color"), it.float("widthPx").coerceAtLeast(0f)) },
      optional("shadow")?.asJsonObject?.let {
        Shadow(it.color("color"), it.float("dx"), it.float("dy"), it.float("blurPx").coerceAtLeast(0f))
      },
      optional("background")?.asJsonObject?.let {
        Background(it.color("color"), it.float("padH").coerceAtLeast(0f),
          it.float("padV").coerceAtLeast(0f), it.float("radiusPx").coerceAtLeast(0f))
      }
    )
  }

  private fun JsonObject.optional(key: String): JsonElement? = get(key)?.takeUnless { it.isJsonNull }
  private fun JsonObject.objects(key: String) = getAsJsonArray(key).map { it.asJsonObject }
  private fun JsonObject.string(key: String): String =
    getAsJsonPrimitive(key).also { require(it.isString) }.asString
  private fun JsonObject.bool(key: String): Boolean =
    getAsJsonPrimitive(key).also { require(it.isBoolean) }.asBoolean
  private fun JsonObject.number(key: String): Double = number(get(key))
  private fun JsonObject.time(key: String): Double = number(key).also { require(it in 0.0..86_400.0) }
  private fun JsonObject.float(key: String): Float =
    number(key).toFloat().also { require(it.isFinite()) }
  private fun JsonObject.int(key: String): Int {
    val number = number(key)
    require(number in 1.0..Int.MAX_VALUE.toDouble() && number == number.toInt().toDouble())
    return number.toInt()
  }
  private fun number(value: JsonElement): Double =
    value.asJsonPrimitive.also { require(it.isNumber) }.asDouble.also { require(it.isFinite()) }

  private fun JsonObject.color(key: String): Int {
    val rgba = getAsJsonArray(key).map { (number(it).coerceIn(0.0, 1.0) * 255 + 0.5).toInt() }
    require(rgba.size == 4)
    return (rgba[3] shl 24) or (rgba[0] shl 16) or (rgba[1] shl 8) or rgba[2]
  }
}
