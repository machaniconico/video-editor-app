package expo.modules.nativeexport

import com.google.gson.GsonBuilder
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParseException
import com.google.gson.Strictness
import java.math.BigDecimal

internal class ExportFailure(val code: String, message: String, cause: Throwable? = null) :
  Exception(message, cause)

internal data class Output(
  val width: Int, val height: Int, val fps: Int, val videoCodec: String,
  val videoBitrate: Int, val audioBitrate: Int, val duration: Double, val background: Int
)

// RenderPlan v2 geometry. Crop sides are fractions of the oriented frame, top-left origin.
internal data class CropInsets(val t: Double, val r: Double, val b: Double, val l: Double)
internal data class Geom(val crop: CropInsets?, val flipH: Boolean = false, val flipV: Boolean = false)

// The segment's picture pixels pass through the table `RenderPlan.luts[lutId]`.
internal data class Look(val lutId: String)

internal data class TransitionIn(val type: String, val durationSec: Double)

// Audio segments of a v2 plan only (audio.eq / audio.fade). The fade window is in plan time.
internal data class AudioEq(val lowDb: Double, val midDb: Double, val highDb: Double)
internal data class AudioFade(val start: Double, val end: Double, val inSec: Double, val outSec: Double)
// audio.duck: a piecewise-linear gain over the segment, [plan seconds, gain]. Never all 1.
internal data class DuckPoint(val t: Double, val g: Double)
internal data class AudioDuck(val points: List<DuckPoint>)

internal data class Segment(
  val uri: String, val start: Double, val end: Double,
  val sourceIn: Double, val sourceOut: Double, val speed: Double, val gain: Float = 1f,
  // Video segments of a v2 plan only.
  val geom: Geom? = null,
  val look: Look? = null,
  val opacity: List<OpacityKey>? = null,
  // Plan time from which the picture holds. See FreezeMath.
  val freezeAt: Double? = null,
  val transform: List<TransformKey>? = null,
  val transitionIn: TransitionIn? = null,
  val eq: AudioEq? = null,
  val fade: AudioFade? = null,
  // Video segments of a v2 plan only (fx.chroma).
  val chroma: ChromaKey? = null,
  // Audio segments of a v2 plan only (audio.duck).
  val duck: AudioDuck? = null,
  // Video segments of layers 1.. of a v2 plan only (fx.blend). Null is normal (source-over).
  val blend: LayerBlend? = null,
  val masks: List<SegmentMask>? = null,
  val polyMasks: List<PolyMask>? = null,
  val blur: SegmentBlur? = null,
  val pan: Double? = null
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

internal data class StickerLayer(
  val id: String, val emoji: String, val window: TextWindow,
  val x: Float, val y: Float, val size: Float, val scale: Float, val rotation: Float
)

internal data class RenderPlan(
  val output: Output, val video: List<Segment>, val audio: List<List<Segment>>, val texts: List<TextLayer>,
  // Decoded color tables by id. Exactly the ones the video segments name.
  val luts: Map<String, ByteArray> = emptyMap(),
  val stickers: List<StickerLayer> = emptyList(),
  // Video layers 1..k of a layer.multi plan, bottom first. `video` stays layer 0.
  val overlays: List<List<Segment>> = emptyList()
)

internal object PlanParser {
  private val gson = GsonBuilder().setStrictness(Strictness.STRICT).create()

  // The geometry features.
  val supportedFeatures: List<String> = listOf("geom.crop", "geom.flip")
  // Every plan feature this build renders. The module exposes this list as its `capabilities` constant.
  val capabilities: List<String> = listOf(
    "audio.duck", "audio.eq", "audio.fade", AudioFxMath.PAN_FEATURE, BlendMath.FEATURE, BlurMath.FEATURE, "fx.chroma", MaskMath.FEATURE, MaskPolyMath.FEATURE, "geom.crop", "geom.flip", MaskMath.KEY_FEATURE, "key.opacity", "key.transform", LayerMath.FEATURE,
    "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
  )

  // Keys a later slice will own. A v2 plan that carries one is not understood yet.
  private val reservedRootKeys = listOf("adjustments")
  private val reservedSegmentKeys = listOf("kind")
  private val featureName = Regex("[\\x21-\\x7E]{1,64}")
  private const val MAX_LUTS = 8
  private val lutKeys = setOf("size", "format", "data")
  private val stickerKeys = setOf("id", "emoji", "start", "end", "x", "y", "sizePx", "scale", "rotationDeg")

  private fun invalid() = ExportFailure("E_PLAN_INVALID", "Invalid render plan")
  private fun unsupportedVersion() = ExportFailure("E_PLAN_VERSION", "Unsupported render plan version")

  // Check order: JSON/root, version, requires shape, unknown feature, everything else, output.
  fun parse(json: String): RenderPlan {
    try {
      val root = readRoot(json)
      val version = root.get("version")
      // Strict Gson has already accepted the syntax. A well-formed number whose exponent BigDecimal
      // cannot hold (for example 2e9999999999) is simply not 1 or 2.
      val versionNumber = try {
        version?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asBigDecimal
      } catch (ignored: NumberFormatException) {
        throw unsupportedVersion()
      }
      val v2 = when {
        versionNumber == null -> throw unsupportedVersion()
        versionNumber.compareTo(BigDecimal.ONE) == 0 -> false
        versionNumber.compareTo(BigDecimal.valueOf(2)) == 0 -> true
        else -> throw unsupportedVersion()
      }
      val requires = requirements(root, v2)
      if (v2 && reservedRootKeys.any(root::has)) throw invalid()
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
      // v1 has exactly one video layer, v2 one to LayerMath.MAX_LAYERS (bottom first).
      val layers = root.objects("videoLayers")
      require(if (v2) layers.size in 1..LayerMath.MAX_LAYERS else layers.size == 1)
      val video = layers[0].segments(v2 = v2)
      require(video.any { TimeMap.us(minOf(it.end, duration)) > TimeMap.us(it.start) })
      // Layers above layer 0 need a segment but may lie past the duration. They never carry `transitionIn`
      // (key presence counts, even for null). Ordering is checked within each layer.
      val overlays = layers.drop(1).map { layer ->
        require(layer.objects("segments").none { it.has("transitionIn") })
        layer.segments(v2 = v2, overlay = true).also { require(it.isNotEmpty()) }
      }
      val allVideo = video + overlays.flatten()
      val hasStickers = v2 && root.has("stickers")
      // Audio is parsed before the check below, because its segments add audio features to `used`.
      val audio = root.objects("audioLayers").map { it.segments(audio = true, v2 = v2) }
      // `requires` must name exactly the features the plan uses.
      val used = buildSet {
        allVideo.mapNotNull { it.geom }.forEach {
          if (it.crop != null) add("geom.crop")
          if (it.flipH || it.flipV) add("geom.flip")
        }
        if (overlays.any { layer -> layer.any { it.blend != null } }) add(BlendMath.FEATURE)
        if (allVideo.any { it.blur != null }) add(BlurMath.FEATURE)
        if (allVideo.any { it.chroma != null }) add(ChromaKeyMath.FEATURE)
        if (allVideo.any { it.masks != null || it.polyMasks != null }) add(MaskMath.FEATURE)
        if (allVideo.any { it.polyMasks != null }) add(MaskPolyMath.FEATURE)
        if (allVideo.any { it.masks?.any(MaskMath::usesKey) == true }) add(MaskMath.KEY_FEATURE)
        if (allVideo.any { it.opacity != null }) add("key.opacity")
        if (allVideo.any { it.transform != null }) add("key.transform")
        if (allVideo.any { it.look != null }) add("look.lut33")
        if (overlays.isNotEmpty()) add(LayerMath.FEATURE)
        if (hasStickers) add("overlay.sticker")
        if (allVideo.any { it.freezeAt != null }) add("time.freeze")
        if (allVideo.any { it.transitionIn?.type == "fade" }) add("trans.fade")
        if (video.any { segment -> segment.transitionIn?.let { TransitionMotionMath.isMotion(it.type) } == true }) add("trans.motion")
        if (audio.any { layer -> layer.any { it.eq != null } }) add("audio.eq")
        if (audio.any { layer -> layer.any { it.fade != null } }) add("audio.fade")
        if (audio.any { layer -> layer.any { it.pan != null } }) add(AudioFxMath.PAN_FEATURE)
        if (audio.any { layer -> layer.any { it.duck != null } }) add(AudioFxMath.DUCK_FEATURE)
      }
      if (requires != used) throw invalid()
      val texts = root.objects("texts").map(::text)
      val stickers = if (hasStickers) {
        val array = root.getAsJsonArray("stickers")
        require(array.size() in 1..StickerMath.MAX_COUNT)
        array.map { sticker(it.asJsonObject) }
      } else emptyList()
      // v1 ignores `luts`. Decoding is the costliest check, so it comes after all the others.
      val luts = if (v2) lookTables(root, allVideo) else emptyMap()
      return RenderPlan(output, video, audio, texts, luts, stickers, overlays)
    } catch (failure: ExportFailure) {
      throw failure
    } catch (failure: RuntimeException) {
      throw ExportFailure("E_PLAN_INVALID", "Invalid render plan", failure)
    }
  }

  // Strict Gson cannot lex a number longer than its 1024-char read buffer, however valid, and one such
  // number anywhere fails the whole parse before the version and capability checks can run. Only after
  // that failure is the text scanned (string and escape aware) and a patched copy parsed again by the
  // same strict Gson, so a malformed document stays an error. The normal path never takes this route.
  private fun readRoot(json: String): JsonObject {
    try {
      return gson.fromJson(json, JsonObject::class.java) ?: error("Empty JSON")
    } catch (failure: JsonParseException) {
      val patched = patchLongNumbers(json)
      if (patched == json) throw failure
      return gson.fromJson(patched, JsonObject::class.java) ?: error("Empty JSON")
    }
  }

  // Any number this long is replaced even if Gson could still lex it: 1024 is the limit, and the
  // margin keeps this scan from depending on the buffer arithmetic.
  private const val LONG_NUMBER = 512
  private const val STRUCTURE = " \t\r\n,:[]{}\""

  // - A root `version` number becomes 1 or 2 when it is exactly that decimal, else 0. Duplicates are all
  //   patched, so the last one still decides, and no Double conversion is involved.
  // - Any other valid number longer than LONG_NUMBER becomes its finite Double text, or `[false]` when
  //   Double.parseDouble gives Infinity. That is what number() would have read from the short form.
  //   `[false]` and not null is the invariant: optional() treats JsonNull as an absent key, so null
  //   would let an overflowed fontFamily, outline, shadow or background pass. An array keeps the key
  //   present and every reader (number, string, bool, object, color, requires) rejects it.
  // - Quoted text, keys and every token that is not strict JSON number grammar (`1e999x`, `01e999`,
  //   `1e`) are left untouched, so the second parse fails on them.
  private fun patchLongNumbers(json: String): String {
    val out = StringBuilder(json.length)
    var depth = 0
    var expectKey = false // the next string at depth 1 is a member name
    var versionValue = false // the value about to be read belongs to the root `version` member
    var cursor = 0
    var i = 0
    while (i < json.length) {
      when (val c = json[i]) {
        '"' -> {
          val start = ++i
          while (i < json.length && json[i] != '"') i += if (json[i] == '\\') 2 else 1
          val raw = json.substring(start, minOf(i, json.length))
          i++
          versionValue = depth == 1 && expectKey && decodeKey(raw) == "version"
          expectKey = false
        }
        '{', '[' -> {
          depth++
          expectKey = depth == 1 && c == '{'
          versionValue = false
          i++
        }
        '}', ']' -> {
          depth--
          versionValue = false
          i++
        }
        ',' -> {
          expectKey = depth == 1
          versionValue = false
          i++
        }
        ' ', '\t', '\r', '\n', ':' -> i++
        else -> {
          val start = i
          while (i < json.length && json[i] !in STRUCTURE) i++
          val token = json.substring(start, i)
          val replacement = when {
            !isJsonNumber(token) -> null
            versionValue -> exactVersionText(token)
            token.length > LONG_NUMBER -> finiteNumberText(token)
            else -> null
          }
          versionValue = false
          if (replacement != null) {
            out.append(json, cursor, start).append(replacement)
            cursor = i
          }
        }
      }
    }
    return out.append(json, minOf(cursor, json.length), json.length).toString()
  }

  private fun decodeKey(raw: String): String? =
    if ('\\' !in raw) raw else try {
      gson.fromJson("\"$raw\"", String::class.java)
    } catch (ignored: RuntimeException) {
      null
    }

  // "1" or "2" when the token is exactly that decimal (`2.0`, `0.2e1`, 1,100 trailing zeros), else "0".
  private fun exactVersionText(token: String): String = try {
    val value = BigDecimal(token)
    when {
      value.compareTo(BigDecimal.ONE) == 0 -> "1"
      value.compareTo(BigDecimal.valueOf(2)) == 0 -> "2"
      else -> "0"
    }
  } catch (ignored: NumberFormatException) { // an exponent BigDecimal cannot hold is not 1 or 2
    "0"
  }

  private fun finiteNumberText(token: String): String =
    token.toDouble().let { if (it.isFinite()) it.toString() else "[false]" }

  // Strict JSON number grammar, anchored at both ends: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
  private fun isJsonNumber(token: String): Boolean {
    var i = 0
    fun digitAt(at: Int) = at < token.length && token[at] in '0'..'9'
    fun skipDigits() { while (digitAt(i)) i++ }
    if (i < token.length && token[i] == '-') i++
    if (!digitAt(i)) return false
    if (token[i] == '0') i++ else skipDigits()
    if (i < token.length && token[i] == '.') {
      i++
      if (!digitAt(i)) return false
      skipDigits()
    }
    if (i < token.length && (token[i] == 'e' || token[i] == 'E')) {
      i++
      if (i < token.length && (token[i] == '+' || token[i] == '-')) i++
      if (!digitAt(i)) return false
      skipDigits()
    }
    return i == token.length
  }

  // v1 plans carry no `requires` (any value is invalid). v2 plans must carry a well-formed, ascending
  // list of known features. Key presence counts, so `null` is a malformed value and not an absent key.
  private fun requirements(root: JsonObject, v2: Boolean): Set<String> {
    if (!root.has("requires")) {
      if (v2) throw unsupportedVersion()
      return emptySet()
    }
    if (!v2) throw invalid()
    val array = root.get("requires").takeIf { it.isJsonArray }?.asJsonArray ?: throw invalid()
    val names = array.map { entry ->
      entry.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
        ?.takeIf { featureName.matches(it) } ?: throw invalid()
    }
    // Every name is printable ASCII, so string order equals byte order.
    if (names.size !in 1..64 || names.zipWithNext().any { (a, b) -> a >= b }) throw invalid()
    if (names.any { it !in capabilities }) throw unsupportedVersion()
    return names.toSet()
  }

  // One of the 11 wire names exactly (SPEC 3.2). "normal", other spellings and non-strings are invalid.
  private fun parseBlend(value: JsonElement): LayerBlend {
    if (!value.isJsonPrimitive || !value.asJsonPrimitive.isString) throw invalid()
    return LayerBlend.fromWire(value.asString) ?: throw invalid()
  }

  private fun JsonObject.segments(audio: Boolean = false, v2: Boolean = false, overlay: Boolean = false): List<Segment> {
    var previousEnd = 0.0
    val items = objects("segments")
    val pan = if (v2 && audio && has("pan")) {
      number("pan").also { require(items.isNotEmpty() && it in -1.0..1.0 && it != 0.0) }
    } else null
    return items.map { segment ->
      // geom is for video segments of a v2 plan only. Key presence counts, even for null.
      val geom = if (segment.has("geom")) {
        if (!v2 || audio) throw invalid()
        parseGeom(segment.get("geom"))
      } else null
      // v1 ignores `look`. In v2 it is for video segments only, and key presence counts.
      val look = if (v2 && segment.has("look")) {
        if (audio) throw invalid()
        parseLook(segment.get("look"))
      } else null
      val (opacity, transform) = if (v2 && segment.has("keyframes")) {
        if (audio) throw invalid()
        parseKeyframes(segment.get("keyframes"))
      } else ParsedKeys(null, null)
      // `freeze` follows the same rules as `look`.
      val freezeAt = if (v2 && segment.has("freeze")) {
        if (audio) throw invalid()
        parseFreeze(segment.get("freeze"))
      } else null
      // Masks and chroma follow the same rules as `look`.
      if (!v2 && !audio) {
        val entries = segment.get("masks")
        if (entries != null && entries.isJsonArray && entries.asJsonArray.any {
            it.isJsonObject && (it.asJsonObject.has("rotation") || it.asJsonObject.has("keyframes") || it.asJsonObject.has("points"))
          }) throw invalid()
      }
      val masks = if (v2 && segment.has("masks")) {
        if (audio) throw invalid()
        parseMasks(segment.get("masks"))
      } else null
      val blur = if (segment.has("blur")) {
        if (!v2 || audio) throw invalid()
        parseBlur(segment.get("blur")).also {
          if (it.target == BlurTarget.MASK && masks == null) throw invalid()
        }
      } else null
      val chroma = if (v2 && segment.has("chroma")) {
        if (audio) throw invalid()
        parseChroma(segment.get("chroma"))
      } else null
      // v1 ignores `blend`. In v2 it is for video segments of layers 1.. only, and key presence counts.
      val blend = if (v2 && segment.has("blend")) {
        if (audio || !overlay) throw invalid()
        parseBlend(segment.get("blend"))
      } else null
      if (v2 && reservedSegmentKeys.any(segment::has)) throw invalid()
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
      if (freezeAt != null) {
        // The bound on the source time also keeps its conversion to microseconds in range.
        val sourceTime = sourceIn + (freezeAt - start) * speed
        require(freezeAt >= 0 && freezeAt < end && sourceTime >= 0 && sourceTime <= 86_400)
      }
      val transition = if (v2 && segment.has("transitionIn")) {
        require(!audio)
        val value = segment.get("transitionIn").asJsonObject
        require(value.keySet() == setOf("type", "durationSec"))
        val type = value.string("type")
        require(type == "fade" || TransitionMotionMath.isMotion(type))
        val duration = value.number("durationSec")
        require(duration > 0 && duration <= end - start)
        TransitionIn(type, duration)
      } else null
      // v1 ignores `eq`, `fade` and `duck`. In v2 they are for audio segments only, and key presence counts.
      val eq = if (v2 && segment.has("eq")) {
        if (!audio) throw invalid()
        parseEq(segment.get("eq"))
      } else null
      val fade = if (v2 && segment.has("fade")) {
        if (!audio) throw invalid()
        parseFade(segment.get("fade"), start, end)
      } else null
      val duck = if (v2 && segment.has("duck")) {
        if (!audio) throw invalid()
        parseDuck(segment.get("duck"), start, end)
      } else null
      previousEnd = end
      Segment(uri, start, end, sourceIn, sourceOut, speed, gain, geom, look, opacity, freezeAt, transform, transition, eq, fade, chroma, duck, blend, masks?.first, masks?.second, blur, pan)
    }
  }

  private data class ParsedKeys(val opacity: List<OpacityKey>?, val transform: List<TransformKey>?)

  // Position in this table defines the canonical property order.
  private val keyProperties = listOf(
    "opacity" to 0.0..1.0, "x" to -1.0..1.0, "y" to -1.0..1.0, "scale" to 0.0..3.0, "rotation" to -360.0..360.0
  )
  private val keyMembers = setOf("prop", "t", "v", "ease")
  private val keyEases = setOf("linear", "ease-in", "ease-out", "ease-in-out")

  private fun parseKeyframes(value: JsonElement): ParsedKeys {
    if (!value.isJsonArray || value.asJsonArray.size() !in 1..(keyProperties.size * 256)) throw invalid()
    val opacity = mutableListOf<OpacityKey>()
    val transform = mutableListOf<TransformKey>()
    var previousRank = -1
    var previousTime = Double.NEGATIVE_INFINITY
    var count = 0
    for (entry in value.asJsonArray) {
      val key = entry.asJsonObject
      require(key.keySet() == keyMembers)
      val prop = key.string("prop")
      val rank = keyProperties.indexOfFirst { it.first == prop }
      require(rank >= 0)
      val t = key.time("t")
      val v = key.number("v")
      val ease = key.string("ease")
      require(rank > previousRank || (rank == previousRank && t > previousTime))
      require(v in keyProperties[rank].second && ease in keyEases)
      count = if (rank == previousRank) count + 1 else 1
      require(count <= 256)
      previousRank = rank
      previousTime = t
      if (prop == "opacity") opacity.add(OpacityKey(t, v, ease))
      else transform.add(TransformKey(prop, t, v, ease))
    }
    return ParsedKeys(opacity.ifEmpty { null }, transform.ifEmpty { null })
  }

  private fun parseFreeze(element: JsonElement): Double {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != setOf("at")) throw invalid()
    return number(data.get("at"))
  }

  private val maskKeys = setOf("shape", "x", "y", "width", "height", "feather", "inverted")

  private val maskKeyMembers = setOf("t", "x", "y", "width", "height", "rotation", "ease")

  private fun JsonObject.maskRotation() = (number("rotation") + 0.0).also { require(it in -360.0..360.0) }

  private fun parseMaskKeys(value: JsonElement): List<MaskKeyframe> {
    if (!value.isJsonArray || value.asJsonArray.size() !in 1..MaskMath.MAX_KEYFRAMES) throw invalid()
    var previous = -1.0
    return value.asJsonArray.map { entry ->
      if (!entry.isJsonObject || entry.asJsonObject.keySet() != maskKeyMembers) throw invalid()
      val key = entry.asJsonObject
      val t = key.time("t") + 0.0
      val ease = key.string("ease")
      require(t > previous && ease in keyEases)
      previous = t
      fun percent(name: String) = (key.number(name) + 0.0).also { require(it in 0.0..100.0) }
      MaskKeyframe(t, percent("x"), percent("y"), percent("width"), percent("height"), key.maskRotation(), ease)
    }
  }

  private fun parseMasks(value: JsonElement): Pair<List<SegmentMask>?, List<PolyMask>?> {
    if (!value.isJsonArray || value.asJsonArray.size() !in 1..MaskMath.MAX_MASKS) throw invalid()
    val boxes = mutableListOf<SegmentMask>()
    val polygons = mutableListOf<PolyMask>()
    var total = 0
    for (entry in value.asJsonArray) {
      if (!entry.isJsonObject) throw invalid()
      val data = entry.asJsonObject
      val name = data.string("shape")
      fun percent(key: String, limit: Double = 100.0): Double =
        (data.number(key) + 0.0).also { if (it !in 0.0..limit) throw invalid() }
      if (name == "custom") {
        if (data.keySet() != setOf("shape", "feather", "inverted", "points")) throw invalid()
        val pairs = data.get("points")
        if (!pairs.isJsonArray || pairs.asJsonArray.size() !in MaskPolyMath.MIN_POINTS..MaskPolyMath.MAX_POINTS) throw invalid()
        total += pairs.asJsonArray.size()
        if (total > MaskPolyMath.MAX_SEGMENT_POINTS) throw invalid()
        val points = pairs.asJsonArray.map { pair ->
          if (!pair.isJsonArray || pair.asJsonArray.size() != 2) throw invalid()
          val x = number(pair.asJsonArray[0]) + 0.0
          val y = number(pair.asJsonArray[1]) + 0.0
          if (x !in 0.0..100.0 || y !in 0.0..100.0) throw invalid()
          MaskPoint(x, y)
        }
        polygons += PolyMask(points, percent("feather", 50.0), data.bool("inverted"))
        continue
      }
      if (data.keySet() - "rotation" - "keyframes" != maskKeys) throw invalid()
      val shape = MaskShape.fromWire(name) ?: throw invalid()
      boxes += SegmentMask(shape, percent("x"), percent("y"), percent("width"), percent("height"),
        percent("feather", 50.0), data.bool("inverted"),
        if (data.has("rotation")) data.maskRotation() else null,
        if (data.has("keyframes")) parseMaskKeys(data.get("keyframes")) else null)
    }
    return boxes.takeIf { it.isNotEmpty() } to polygons.takeIf { it.isNotEmpty() }
  }

  private fun parseBlur(element: JsonElement): SegmentBlur {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (!data.has("mode") || !data.has("intensity") ||
        data.keySet().any { it != "mode" && it != "intensity" && it != "target" }) throw invalid()
    val mode = BlurMode.fromWire(data.string("mode")) ?: throw invalid()
    val intensity = data.number("intensity")
    if (intensity <= 0 || intensity > 100) throw invalid()
    val target = if (data.has("target")) BlurTarget.fromWire(data.string("target")) ?: throw invalid() else BlurTarget.CLIP
    return SegmentBlur(mode, intensity, target)
  }

  private val chromaKeys = setOf("color", "similarity", "smoothness", "spill")

  // Exactly the four members. Color channels are integer code values 0..255, the settings percent 0..100.
  // Adding 0.0 turns -0 into +0.
  private fun parseChroma(element: JsonElement): ChromaKey {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != chromaKeys) throw invalid()
    val color = data.get("color").takeIf { it.isJsonArray }?.asJsonArray ?: throw invalid()
    if (color.size() != 3) throw invalid()
    val (red, green, blue) = color.map { channel ->
      val value = number(channel) + 0.0
      if (value < 0.0 || value > 255.0 || value != Math.floor(value)) throw invalid()
      value.toInt()
    }
    val (similarity, smoothness, spill) = listOf("similarity", "smoothness", "spill").map { key ->
      (number(data.get(key)) + 0.0).also { if (it < 0.0 || it > 100.0) throw invalid() }
    }
    return ChromaKey(red, green, blue, similarity, smoothness, spill)
  }

  private val eqKeys = setOf("lowDb", "midDb", "highDb")
  private val fadeKeys = setOf("start", "end", "inSec", "outSec")

  private fun parseEq(element: JsonElement): AudioEq {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != eqKeys) throw invalid()
    val (low, mid, high) = listOf("lowDb", "midDb", "highDb").map { key ->
      number(data.get(key)).also { if (it < -12.0 || it > 12.0) throw invalid() } + 0.0
    }
    if (low == 0.0 && mid == 0.0 && high == 0.0) throw invalid()
    return AudioEq(low, mid, high)
  }

  private fun parseFade(element: JsonElement, segmentStart: Double, segmentEnd: Double): AudioFade {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != fadeKeys) throw invalid()
    val (start, end, inSec, outSec) = listOf("start", "end", "inSec", "outSec").map { number(data.get(it)) + 0.0 }
    val length = end - start
    if (!(start >= 0 && start < end && end <= 86_400.0)) throw invalid()
    if (!(start <= segmentStart && segmentEnd <= end)) throw invalid()
    if (!(inSec >= 0 && outSec >= 0) || (inSec == 0.0 && outSec == 0.0)) throw invalid()
    if (!(inSec <= length && outSec <= length && inSec + outSec <= length + 1e-9)) throw invalid()
    return AudioFade(start, end, inSec, outSec)
  }

  // Exactly `points`: 2..MAX_DUCK_POINTS pairs of two finite numbers [t, g]. The first t is the segment start, the
  // last the segment end, the times strictly ascend, 0 <= g <= 1, and not every g is 1. Adding 0.0 turns -0 into +0.
  private fun parseDuck(element: JsonElement, segmentStart: Double, segmentEnd: Double): AudioDuck {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != setOf("points")) throw invalid()
    val array = data.get("points").takeIf { it.isJsonArray }?.asJsonArray ?: throw invalid()
    if (array.size() !in 2..AudioFxMath.MAX_DUCK_POINTS) throw invalid()
    val points = array.map { entry ->
      val pair = entry.takeIf { it.isJsonArray }?.asJsonArray ?: throw invalid()
      if (pair.size() != 2) throw invalid()
      DuckPoint(number(pair[0]) + 0.0, number(pair[1]) + 0.0)
    }
    if (points.first().t != segmentStart || points.last().t != segmentEnd) throw invalid()
    if (points.zipWithNext().any { (a, b) -> !(a.t < b.t) }) throw invalid()
    if (points.any { !(it.g >= 0.0 && it.g <= 1.0) }) throw invalid()
    if (points.all { it.g == 1.0 }) throw invalid()
    return AudioDuck(points)
  }

  private fun parseLook(element: JsonElement): Look {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.keySet() != setOf("lutId")) throw invalid()
    val lutId = data.string("lutId")
    if (!LutCodec.isId(lutId)) throw invalid()
    return Look(lutId)
  }

  // `luts` holds exactly the tables the video segments of all layers name. The member count, keys, entry shapes,
  // data lengths and references are all checked before any table is decoded and hashed.
  private fun lookTables(root: JsonObject, video: List<Segment>): Map<String, ByteArray> {
    val referenced = video.mapNotNull { it.look?.lutId }.toSet()
    if (!root.has("luts")) {
      if (referenced.isNotEmpty()) throw invalid()
      return emptyMap()
    }
    val members = root.getAsJsonObject("luts")
    if (members.size() !in 1..MAX_LUTS || !members.keySet().all(LutCodec::isId)) throw invalid()
    val encoded = members.entrySet().associate { (id, value) ->
      val entry = value.asJsonObject
      if (entry.keySet() != lutKeys) throw invalid()
      val size = number(entry.get("size"))
      val format = entry.string("format")
      val data = entry.string("data")
      if (size != LutCodec.DIMENSION.toDouble() || format != "u8rgb" || data.length != LutCodec.CHARACTERS) {
        throw invalid()
      }
      id to data
    }
    if (encoded.keys != referenced) throw invalid()
    return encoded.mapValues { (id, data) -> LutCodec.decode(id, data) }
  }

  private fun parseGeom(element: JsonElement): Geom {
    if (!element.isJsonObject) throw invalid()
    val data = element.asJsonObject
    if (data.size() == 0 || !data.keySet().all { it == "crop" || it == "flipH" || it == "flipV" }) throw invalid()
    val crop = if (data.has("crop")) parseCrop(data.get("crop")) else null
    // A flip key exists only to say JSON true; false is never emitted.
    fun flip(key: String): Boolean {
      if (!data.has(key)) return false
      val value = data.get(key)
      if (!value.isJsonPrimitive || !value.asJsonPrimitive.isBoolean || !value.asBoolean) throw invalid()
      return true
    }
    return Geom(crop, flip("flipH"), flip("flipV"))
  }

  private fun parseCrop(element: JsonElement): CropInsets {
    if (!element.isJsonObject) throw invalid()
    val sides = element.asJsonObject
    if (sides.keySet() != setOf("t", "r", "b", "l")) throw invalid()
    val (t, r, b, l) = listOf("t", "r", "b", "l").map { key ->
      number(sides.get(key)).also { if (it !in 0.0..0.45) throw invalid() }
    }
    if (t == 0.0 && r == 0.0 && b == 0.0 && l == 0.0) throw invalid()
    return CropInsets(t, r, b, l)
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

  private fun sticker(layer: JsonObject): StickerLayer = with(layer) {
    require(keySet() == stickerKeys)
    val id = string("id")
    val emoji = string("emoji")
    require(id.length in 1..StickerMath.MAX_ID_UNITS && id.hasPairedSurrogates())
    require(emoji.length in 1..StickerMath.MAX_EMOJI_UNITS && emoji.hasPairedSurrogates())
    val start = time("start")
    val end = time("end")
    val size = number("sizePx")
    val scale = number("scale")
    val rotation = number("rotationDeg")
    require(end > start && size > 0 && size <= StickerMath.MAX_SIZE_PX)
    require(scale in StickerMath.MIN_SCALE..StickerMath.MAX_SCALE && rotation in -360.0..360.0)
    StickerLayer(id, emoji, TextWindow(start, end), float("x"), float("y"),
      size.toFloat(), scale.toFloat(), rotation.toFloat())
  }

  private fun String.hasPairedSurrogates(): Boolean {
    var index = 0
    while (index < length) {
      val unit = this[index++]
      if (unit.isHighSurrogate()) {
        if (index == length || !this[index++].isLowSurrogate()) return false
      } else if (unit.isLowSurrogate()) {
        return false
      }
    }
    return true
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
