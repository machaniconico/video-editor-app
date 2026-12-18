import CoreFoundation
import Foundation

struct ExportFailure: Error {
  let code: String
  let message: String

  init(_ code: String, _ message: String) {
    self.code = code
    self.message = message
  }

  static let cancelled = ExportFailure("E_CANCELLED", "Export cancelled")
  static let interrupted = ExportFailure("E_INTERRUPTED", "Export interrupted")

  /// Finds an ExportFailure at any depth of an NSUnderlyingErrorKey chain (AVAssetReader wraps errors thrown by a custom compositor).
  static func find(in error: Error?) -> ExportFailure? {
    var current: Any? = error
    var visited = Set<ObjectIdentifier>()
    while let level = current {
      if let failure = level as? ExportFailure { return failure }
      guard let nsError = level as? NSError, visited.insert(ObjectIdentifier(nsError)).inserted else { return nil }
      current = nsError.userInfo[NSUnderlyingErrorKey]
    }
    return nil
  }
}

struct Output {
  let width: Int
  let height: Int
  let fps: Int
  let videoCodec: String
  let videoBitrate: Int
  let audioBitrate: Int
  let durationSec: Double
  let background: RGBA
}

struct TransitionIn: Equatable {
  let type: String
  let durationSec: Double
}

struct Segment: Equatable {
  let uri: String
  let start: Double
  let end: Double
  let sourceIn: Double
  let sourceOut: Double
  let speed: Double
  let gain: Float
  // Video segments of a v2 plan only. A var keeps it optional in the memberwise initializer.
  var geom: Geom? = nil
  var look: Look? = nil
  var opacity: [OpacityKey]? = nil
  // Plan time from which the picture holds. See FreezeMath.
  var freezeAt: Double? = nil
  var transform: [TransformKey]? = nil
  var transitionIn: TransitionIn? = nil
  // Audio segments of a v2 plan only. See AudioFxMath.
  var eq: AudioEq? = nil
  var fade: AudioFade? = nil
  // Video segments of a v2 plan only. See ChromaKeyMath.
  var chroma: ChromaKey? = nil
  // Audio segments of a v2 plan only. See AudioFxMath.duckGain.
  var duck: AudioDuck? = nil
  // Video segments of layers 1... of a v2 plan only. See BlendMath.
  var blend: LayerBlend? = nil
  var masks: [SegmentMask]? = nil
  var polyMasks: [PolyMask]? = nil
  var blur: SegmentBlur? = nil
  var pan: Double? = nil
}

// Three-band equalizer gains in dB, each in [-12, 12], not all zero.
struct AudioEq: Equatable {
  let lowDb: Double
  let midDb: Double
  let highDb: Double
}

// Linear fade on plan time. [start, end) is the clip's audible window, the same on every piece.
struct AudioFade: Equatable {
  let start: Double
  let end: Double
  let inSec: Double
  let outSec: Double
}

// One node of the duck envelope: plan time `t`, gain `g` in [0, 1].
struct DuckPoint: Equatable {
  let t: Double
  let g: Double
}

// Piecewise-linear gain over the segment, from `start` to `end`, strictly ascending and never all 1.
struct AudioDuck: Equatable {
  let points: [DuckPoint]
}

// The segment's picture pixels pass through the table `RenderPlan.luts[lutId]`.
struct Look: Equatable {
  let lutId: String
}

struct RGBA {
  let red: CGFloat
  let green: CGFloat
  let blue: CGFloat
  let alpha: CGFloat
}

struct TextLayer {
  struct Outline {
    let color: RGBA
    let width: CGFloat
  }

  struct Shadow {
    let color: RGBA
    let dx: CGFloat
    let dy: CGFloat
    let blur: CGFloat
  }

  struct Background {
    let color: RGBA
    let padH: CGFloat
    let padV: CGFloat
    let radius: CGFloat
  }

  let text: String
  let window: TextWindow
  let x: CGFloat
  let y: CGFloat
  let rotation: CGFloat
  let fontSize: CGFloat
  let family: String?
  let bold: Bool
  let italic: Bool
  let align: String
  let letterSpacing: CGFloat
  let lineHeight: CGFloat
  let color: RGBA
  let outline: Outline?
  let shadow: Shadow?
  let background: Background?
}

struct StickerLayer {
  let id: String
  let emoji: String
  let window: TextWindow
  let x: CGFloat
  let y: CGFloat
  let size: CGFloat
  let scale: CGFloat
  let rotation: CGFloat
}

struct RenderPlan {
  let output: Output
  let video: [Segment]
  let audio: [[Segment]]
  let texts: [TextLayer]
  // Decoded colour tables by id. Exactly the ones the video segments name.
  var luts: [String: Data] = [:]
  var stickers: [StickerLayer] = []
  // Video layers 1... above `video` (layer 0), bottom first. Empty for a single-layer plan (layer.multi).
  var overlays: [[Segment]] = []
}

enum PlanParser {
  // The geometry features.
  static let supportedFeatures = ["geom.crop", "geom.flip"]
  // Every plan feature this build renders. The module exposes this list as its `capabilities` constant.
  static let capabilities = [
    "audio.duck", "audio.eq", "audio.fade", AudioFxMath.panFeature, "fx.blend", BlurMath.feature, "fx.chroma", MaskMath.feature, MaskPolyMath.feature, "geom.crop", "geom.flip", MaskMath.keyFeature, "key.opacity",
    "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
  ]

  // Keys a later slice will own. A v2 plan that carries one is not understood yet.
  private static let reservedRootKeys = ["adjustments"]
  private static let reservedSegmentKeys = ["kind"]

  // Check order: JSON/root, version, requires shape, unknown feature, everything else, output.
  static func parse(_ json: String) throws -> RenderPlan {
    guard hasStrictDelimiters(json) else { throw invalid }
    let bytes = Array(json.utf8)
    let versionTokens = rootNumberTokens(bytes, key: "version")
    let (root, stickerBytes) = try rootWithStickerEscapes(bytes, versionTokens.all)
    // The effective token must be strict JSON number grammar even when Foundation was lenient about it.
    if let last = versionTokens.last, !isJSONNumber(bytes[last]) { throw invalid }
    let version = exactVersion(bytes, versionTokens.last, root["version"])
    guard version == 1 || version == 2 else { throw unsupportedVersion }
    let v2 = version == 2
    let requires = try requirements(root, v2: v2)
    if v2, reservedRootKeys.contains(where: { root.keys.contains($0) }) { throw invalid }

    let out = try object(root["output"])
    let width = try positiveInt(out["width"])
    let height = try positiveInt(out["height"])
    let fps = try positiveInt(out["fps"])
    let duration = try time(out["durationSec"])
    let codec = try string(out["videoCodec"])
    guard width.isMultiple(of: 2), height.isMultiple(of: 2), [24, 30, 60].contains(fps),
          duration > 0, TimeMap.microseconds(duration) > 0, ["h264", "hevc"].contains(codec),
          try positiveInt(out["audioSampleRate"]) == 48_000,
          try positiveInt(out["audioChannels"]) == 2 else { throw invalid }

    let output = try Output(
      width: width, height: height, fps: fps, videoCodec: codec,
      videoBitrate: positiveInt(out["videoBitrate"]), audioBitrate: positiveInt(out["audioBitrate"]),
      durationSec: duration, background: color(out["background"])
    )
    let layers = try objects(root["videoLayers"])
    // v1 carries exactly one layer; v2 one to four (layer.multi).
    guard v2 ? (1...LayerMath.maxLayers).contains(layers.count) : layers.count == 1 else { throw invalid }
    let members = v2 ? videoSegmentMembers(bytes) : []
    // Each layer is ordered on its own, from 0.
    let parsedLayers = try layers.enumerated().map { index, layer in
      try segments(layer, audio: false, v2: v2, bytes: bytes,
                   members: members.indices.contains(index) ? members[index] : [], overlay: index > 0)
    }
    let video = parsedLayers[0]
    let overlays = Array(parsedLayers.dropFirst())
    guard video.contains(where: {
      TimeMap.microseconds(min($0.end, duration)) > TimeMap.microseconds($0.start)
    }) else { throw invalid }
    // Layers above the first need a segment, and only layer 0 may carry `transitionIn` (key presence counts).
    for layer in layers.dropFirst() {
      guard let entries = layer["segments"] as? [JSONObject], !entries.isEmpty,
            !entries.contains(where: { $0.keys.contains("transitionIn") }) else { throw invalid }
    }
    let allVideo = parsedLayers.flatMap { $0 }
    let hasStickers = v2 && root.keys.contains("stickers")
    // Audio is parsed before the `requires` check so that its effects count as used features.
    let audio = try objects(root["audioLayers"]).map { try segments($0, audio: true, v2: v2) }
    // `requires` must name exactly the features the plan uses.
    var used = Set<String>()
    if audio.contains(where: { $0.contains { $0.pan != nil } }) { used.insert(AudioFxMath.panFeature) }
    if audio.contains(where: { $0.contains { $0.duck != nil } }) { used.insert(AudioFxMath.duckFeature) }
    if audio.contains(where: { $0.contains { $0.eq != nil } }) { used.insert("audio.eq") }
    if audio.contains(where: { $0.contains { $0.fade != nil } }) { used.insert("audio.fade") }
    if allVideo.contains(where: { $0.blend != nil }) { used.insert(BlendMath.feature) }
    if allVideo.contains(where: { $0.masks != nil || $0.polyMasks != nil }) { used.insert(MaskMath.feature) }
    if allVideo.contains(where: { $0.polyMasks != nil }) { used.insert(MaskPolyMath.feature) }
    if allVideo.contains(where: { $0.masks?.contains(where: MaskMath.usesKey) == true }) {
      used.insert(MaskMath.keyFeature)
    }
    if allVideo.contains(where: { $0.blur != nil }) { used.insert(BlurMath.feature) }
    if allVideo.contains(where: { $0.chroma != nil }) { used.insert(ChromaKeyMath.feature) }
    for geom in allVideo.compactMap(\.geom) {
      if geom.crop != nil { used.insert("geom.crop") }
      if geom.flipH || geom.flipV { used.insert("geom.flip") }
    }
    if allVideo.contains(where: { $0.opacity != nil }) { used.insert("key.opacity") }
    if allVideo.contains(where: { $0.transform != nil }) { used.insert("key.transform") }
    if layers.count >= 2 { used.insert(LayerMath.feature) }
    if allVideo.contains(where: { $0.look != nil }) { used.insert("look.lut33") }
    if hasStickers { used.insert("overlay.sticker") }
    if allVideo.contains(where: { $0.freezeAt != nil }) { used.insert("time.freeze") }
    if allVideo.contains(where: { $0.transitionIn?.type == "fade" }) { used.insert("trans.fade") }
    if allVideo.contains(where: { $0.transitionIn.map { TransitionMotionMath.isMotion($0.type) } ?? false }) {
      used.insert("trans.motion")
    }
    guard Set(requires) == used else { throw invalid }
    let texts = try objects(root["texts"]).map(text)
    let stickers = hasStickers ? try stickerLayers(stickerBytes, original: bytes) : []
    // v1 ignores `luts`. Decoding is the costliest check, so it comes after all the others.
    let luts = v2 ? try lookTables(bytes, root, video: allVideo) : [:]
    return RenderPlan(output: output, video: video, audio: audio, texts: texts, luts: luts, stickers: stickers,
                      overlays: overlays)
  }

  private typealias JSONObject = [String: Any]
  private static let invalid = ExportFailure("E_PLAN_INVALID", "Invalid render plan")
  private static let unsupportedVersion = ExportFailure("E_PLAN_VERSION", "Unsupported render plan version")
  private static let stickerKeys: Set<String> = ["id", "emoji", "start", "end", "x", "y", "sizePx", "scale", "rotationDeg"]

  // Foundation can reject a lone surrogate while parsing the root. Defer that check within stickers
  // so version checks, v1 ignoring the field, and last-wins semantics apply before sticker validation.
  private static func rootWithStickerEscapes(
    _ bytes: [UInt8], _ versionTokens: [Range<Int>]
  ) throws -> (JSONObject, [UInt8]) {
    let original = try? parseRoot(bytes, versionTokens)
    if let original, !original.keys.contains("stickers") { return (original, bytes) }
    let escapes = loneSurrogateEscapes(bytes[...])
    if escapes.isEmpty {
      guard let original else { throw invalid }
      return (original, bytes)
    }
    var patched = bytes
    for escape in escapes {
      // Keep offsets in both views identical and keep invalid member names outside the allowed set.
      patched.replaceSubrange((escape + 2)..<(escape + 6), with: "fffd".utf8)
    }
    let root = try parseRoot(patched, versionTokens)
    guard let rootStart = patched.firstIndex(of: 123), root.keys.contains("stickers") else { throw invalid }
    var ranges = [Range<Int>]()
    _ = memberValues(patched, from: rootStart, visit: { name, range in
      if name == "stickers" { ranges.append(range) }
    })
    var rangeIndex = 0
    for escape in escapes {
      while rangeIndex < ranges.count, ranges[rangeIndex].upperBound <= escape { rangeIndex += 1 }
      guard rangeIndex < ranges.count, ranges[rangeIndex].contains(escape) else { throw invalid }
    }
    return (root, patched)
  }

  private static func loneSurrogateEscapes(_ bytes: ArraySlice<UInt8>) -> [Int] {
    func codeUnit(at index: Int) -> UInt16? {
      guard index + 6 <= bytes.endIndex, bytes[index] == 92, bytes[index + 1] == 117,
            bytes[(index + 2)..<(index + 6)].allSatisfy({
              (48...57).contains($0) || (65...70).contains($0) || (97...102).contains($0)
            }) else { return nil }
      return UInt16(String(decoding: bytes[(index + 2)..<(index + 6)], as: UTF8.self), radix: 16)
    }

    var invalidEscapes = [Int]()
    var inString = false
    var index = bytes.startIndex
    while index < bytes.endIndex {
      if inString, bytes[index] == 92 {
        if let unit = codeUnit(at: index) {
          if (0xD800...0xDBFF).contains(unit),
             let low = codeUnit(at: index + 6), (0xDC00...0xDFFF).contains(low) {
            index += 12
            continue
          }
          if (0xD800...0xDFFF).contains(unit) { invalidEscapes.append(index) }
          index += 6
          continue
        }
        index += 2
        continue
      }
      if bytes[index] == 34 { inString.toggle() }
      index += 1
    }
    return invalidEscapes
  }

  private static func stickerLayers(_ bytes: [UInt8], original: [UInt8]) throws -> [StickerLayer] {
    guard let rootStart = bytes.firstIndex(of: 123),
          let array = memberValues(bytes, from: rootStart)["stickers"],
          let entries = try parseValue(bytes, array) as? [Any],
          (1...StickerMath.maxCount).contains(entries.count) else { throw invalid }
    let starts = objectStarts(bytes, from: array.lowerBound)
    guard starts.count == entries.count else { throw invalid }
    return try starts.map { start in
      let members = memberValues(bytes, from: start)
      guard Set(members.keys) == stickerKeys else { throw invalid }
      func value(_ name: String) throws -> Any? {
        try parseValue(bytes, members[name])
      }
      func stickerString(_ name: String, limit: Int) throws -> String {
        guard let range = members[name], loneSurrogateEscapes(original[range]).isEmpty else { throw invalid }
        let text = try string(value(name))
        guard (1...limit).contains(text.utf16.count) else { throw invalid }
        return text
      }
      let window = try TextWindow(start: time(value("start")), end: time(value("end")))
      let size = try number(value("sizePx"))
      let scale = try number(value("scale"))
      let rotation = try number(value("rotationDeg"))
      guard window.end > window.start, size > 0, size <= StickerMath.maxSizePx,
            (StickerMath.minScale...StickerMath.maxScale).contains(scale),
            (-360...360).contains(rotation) else { throw invalid }
      return try StickerLayer(id: stickerString("id", limit: StickerMath.maxIdUnits),
                              emoji: stickerString("emoji", limit: StickerMath.maxEmojiUnits), window: window,
                              x: scalar(value("x")), y: scalar(value("y")), size: CGFloat(size),
                              scale: CGFloat(scale), rotation: CGFloat(rotation))
    }
  }

  // v1 plans carry no `requires` (any value is invalid). v2 plans must carry a well-formed, ascending
  // list of known features. Key presence counts, so `null` is a malformed value and not an absent key.
  private static func requirements(_ root: JSONObject, v2: Bool) throws -> [String] {
    guard root.keys.contains("requires") else {
      if v2 { throw unsupportedVersion }
      return []
    }
    guard v2, let entries = root["requires"] as? [Any], (1...64).contains(entries.count) else { throw invalid }
    let names = try entries.map { entry -> String in
      guard let name = entry as? String, isFeatureName(name) else { throw invalid }
      return name
    }
    for (previous, next) in zip(names, names.dropFirst())
    where !Array(previous.utf8).lexicographicallyPrecedes(Array(next.utf8)) {
      throw invalid
    }
    guard names.allSatisfy({ capabilities.contains($0) }) else { throw unsupportedVersion }
    return names
  }

  // 1 to 64 printable ASCII characters, no whitespace.
  private static func isFeatureName(_ name: String) -> Bool {
    let bytes = Array(name.utf8)
    return (1...64).contains(bytes.count) && bytes.allSatisfy { (0x21...0x7E).contains($0) }
  }

  // The plan version is exactly 1 or exactly 2. JSONSerialization rounds `2.0000000000000001` to the
  // Double 2.0, so the parsed value cannot tell it from `2`. The root `version` token is read from the
  // raw text instead and classified as a decimal. `2.0`, `0.2e1` and `20e-1` are exactly 2 and pass.
  // The parsed value is still consulted first so that booleans, strings and the like stay rejected.
  private static func exactVersion(_ bytes: [UInt8], _ token: Range<Int>?, _ parsed: Any?) -> Int? {
    guard (try? number(parsed)) != nil, let token else { return nil }
    return exactSmallInteger(Array(bytes[token]))
  }

  // Foundation parses the plan first. It cannot represent a valid JSON number such as `1e999`, and one
  // such number anywhere (a field this parser never reads, say) fails the whole parse. That must not
  // hide the version and capability checks that come first. So only after that failure is the text
  // scanned for number lexemes outside strings, and a patched copy is parsed again. The copy is always
  // validated as a whole: a malformed token, trailing junk or a trailing comma keeps E_PLAN_INVALID.
  // - Every root `version` number becomes `0`, a plain integer, so its type and precedence among
  //   duplicates are unchanged. exactVersion still classifies the original raw token, never the patch.
  // - Any other valid number that Foundation rejects becomes its canonical finite Double text. When it
  //   is not finite it becomes `[false]`.
  // `[false]` and not `null` is the invariant: the optional readers (`optional`) treat NSNull as an
  // absent key, so `null` would let an overflowed fontFamily, outline, shadow or background pass. An
  // array keeps the key present, and number, scalar, time, bool, string, object, objects, color and
  // the `requires` entries all reject it, exactly as Android rejects an infinite Double. Where the
  // value is never read (an unknown key), it is accepted on both platforms.
  // A lexeme that starts like a number but breaks the strict grammar (`1e999x`, `01e999`, `1e`) is
  // never patched, so the retry fails and the plan is E_PLAN_INVALID.
  private static func parseRoot(_ bytes: [UInt8], _ versionTokens: [Range<Int>]) throws -> JSONObject {
    if let root = (try? JSONSerialization.jsonObject(with: Data(bytes))) as? JSONObject { return root }
    guard versionTokens.allSatisfy({ isJSONNumber(bytes[$0]) }) else { throw invalid }
    let versionStarts = Set(versionTokens.map(\.lowerBound))
    var patched = [UInt8]()
    patched.reserveCapacity(bytes.count)
    var cursor = 0
    for run in literalRuns(bytes) { // ascending and disjoint
      guard bytes[run.lowerBound] == 45 || (48...57).contains(bytes[run.lowerBound]) else { continue }
      guard isJSONNumber(bytes[run]) else { throw invalid }
      let replacement: [UInt8]
      if versionStarts.contains(run.lowerBound) {
        replacement = [48]
      } else if foundationAccepts(bytes[run]) {
        continue
      } else {
        replacement = canonicalFiniteDouble(bytes[run]) ?? Array("[false]".utf8)
      }
      patched += bytes[cursor..<run.lowerBound]
      patched += replacement
      cursor = run.upperBound
    }
    patched += bytes[cursor...]
    guard let root = (try? JSONSerialization.jsonObject(with: Data(patched))) as? JSONObject else { throw invalid }
    return root
  }

  private static let structural: Set<UInt8> = [9, 10, 13, 32, 44, 58, 91, 93, 123, 125] // ws , : [ ] { }

  // Every maximal run of bytes outside JSON strings that is not whitespace, structure or a quote.
  // Strings are skipped whole (escapes included). Numbers, true/false/null and junk all come out here;
  // the caller classifies them, so `1e999x` is one run and never a number followed by `x`.
  private static func literalRuns(_ bytes: [UInt8]) -> [Range<Int>] {
    var runs = [Range<Int>]()
    var index = 0
    while index < bytes.count {
      if bytes[index] == 34 {
        index += 1
        while index < bytes.count, bytes[index] != 34 { index += bytes[index] == 92 ? 2 : 1 }
        index += 1
      } else if structural.contains(bytes[index]) {
        index += 1
      } else {
        let start = index
        while index < bytes.count, bytes[index] != 34, !structural.contains(bytes[index]) { index += 1 }
        runs.append(start..<index)
      }
    }
    return runs
  }

  // Whether Foundation can represent this one number, probed as a fragment of its own.
  private static func foundationAccepts(_ token: ArraySlice<UInt8>) -> Bool {
    var wrapped: [UInt8] = [91] // [
    wrapped += token
    wrapped.append(93) // ]
    return (try? JSONSerialization.jsonObject(with: Data(wrapped))) != nil
  }

  // The finite Double nearest to a strict-grammar number, as JSON text Foundation accepts, else nil.
  // Magnitude is judged on the text first so no huge exponent depends on strtod: a zero mantissa or a
  // value far below the smallest Double is 0, and a value far above the largest is not finite. Android
  // reads the same token with Double.parseDouble, which gives 0.0 and Infinity there.
  private static func canonicalFiniteDouble(_ token: ArraySlice<UInt8>) -> [UInt8]? {
    guard let leading = leadingDecimalExponent(token) else { return [48] }
    guard (-400...400).contains(leading) else { return leading < 0 ? [48] : nil }
    guard let value = Double(String(decoding: token, as: UTF8.self)), value.isFinite else { return nil }
    let text = Array("\(value)".utf8)
    return foundationAccepts(text[...]) ? text : nil
  }

  // For a strict-grammar number, the decimal exponent of its first non-zero digit (the value is
  // d.ddd x 10^result), or nil when the mantissa is zero. The exponent saturates far beyond any
  // Double, so it cannot overflow Int.
  private static func leadingDecimalExponent(_ token: ArraySlice<UInt8>) -> Int? {
    var index = token.startIndex
    if token[index] == 45 { index += 1 }
    var digitIndex = 0
    var integerDigits = 0
    var firstNonZero: Int?
    var inFraction = false
    while index < token.endIndex, (48...57).contains(token[index]) || token[index] == 46 {
      if token[index] == 46 {
        inFraction = true
      } else {
        if token[index] != 48, firstNonZero == nil { firstNonZero = digitIndex }
        digitIndex += 1
        if !inFraction { integerDigits += 1 }
      }
      index += 1
    }
    guard let first = firstNonZero else { return nil }
    var exponent = 0
    if index < token.endIndex { // e or E, an optional sign, then digits: the grammar was checked
      index += 1
      let negative = token[index] == 45
      if token[index] == 43 || token[index] == 45 { index += 1 }
      var magnitude = 0
      while index < token.endIndex {
        magnitude = min(1 << 40, magnitude * 10 + Int(token[index] - 48))
        index += 1
      }
      exponent = negative ? -magnitude : magnitude
    }
    return integerDigits - 1 - first + exponent
  }

  // Strict JSON number grammar, anchored at both ends: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
  private static func isJSONNumber(_ token: ArraySlice<UInt8>) -> Bool {
    var index = token.startIndex
    let end = token.endIndex
    func isDigit(_ at: Int) -> Bool { at < end && (48...57).contains(token[at]) }
    func skipDigits() { while isDigit(index) { index += 1 } }
    if index < end, token[index] == 45 { index += 1 }
    guard isDigit(index) else { return false }
    if token[index] == 48 { index += 1 } else { skipDigits() }
    if index < end, token[index] == 46 {
      index += 1
      guard isDigit(index) else { return false }
      skipDigits()
    }
    if index < end, token[index] == 69 || token[index] == 101 {
      index += 1
      if index < end, token[index] == 43 || token[index] == 45 { index += 1 }
      guard isDigit(index) else { return false }
      skipDigits()
    }
    return index == end
  }

  // The raw number tokens (as byte ranges) of every root-level member named `key`, plus the last one,
  // which is the effective value (nil when it is not a number). Strings are skipped whole, so a quoted
  // lookalike or a key nested at depth 2 or deeper never matches. Keys are compared after JSON unescaping.
  private static func rootNumberTokens(
    _ bytes: [UInt8], key wanted: String
  ) -> (all: [Range<Int>], last: Range<Int>?) {
    var depth = 0
    var expectKey = false
    var found: Range<Int>?
    var all = [Range<Int>]()
    var index = 0
    func skipSpace() {
      while index < bytes.count, [9, 10, 13, 32].contains(bytes[index]) { index += 1 }
    }
    while index < bytes.count {
      switch bytes[index] {
      case 123, 91: // { [
        depth += 1
        expectKey = depth == 1 && bytes[index] == 123
        index += 1
      case 125, 93: // } ]
        depth -= 1
        index += 1
      case 44: // ,
        expectKey = depth == 1
        index += 1
      case 34: // "
        let start = index + 1
        index = start
        while index < bytes.count, bytes[index] != 34 {
          index += bytes[index] == 92 ? 2 : 1
        }
        guard index < bytes.count else { return (all, found) }
        let raw = Array(bytes[start..<index])
        index += 1
        guard depth == 1, expectKey else { continue }
        expectKey = false
        guard decodedKey(raw) == wanted else { continue }
        skipSpace()
        guard index < bytes.count, bytes[index] == 58 else { return (all, found) } // :
        index += 1
        skipSpace()
        let begin = index
        while index < bytes.count, [43, 45, 46, 69, 101].contains(bytes[index]) || (48...57).contains(bytes[index]) {
          index += 1
        }
        // A later duplicate replaces an earlier one, as in the parsed dictionary.
        found = index > begin ? begin..<index : nil
        if let found { all.append(found) }
      default:
        index += 1
      }
    }
    return (all, found)
  }

  private static func decodedKey(_ raw: [UInt8]) -> String? {
    guard raw.contains(92) else { return String(decoding: raw, as: UTF8.self) }
    let wrapped: [UInt8] = [91, 34] + raw + [34, 93] // ["<raw>"]
    let array = try? JSONSerialization.jsonObject(with: Data(wrapped)) as? [Any]
    return array?.first as? String
  }

  // 1 or 2 when the token is exactly that integer, else nil. The value is digits x 10^exponent. Strip
  // leading and trailing zeros from the digits (moving trailing ones into the exponent); what remains
  // must be the single digit 1 or 2 with exponent 0.
  private static func exactSmallInteger(_ token: [UInt8]) -> Int? {
    var index = 0
    guard index < token.count, token[index] != 45 else { return nil } // a minus sign is never 1 or 2
    // Mantissa digits (integer part then fraction) are located by index only, so nothing is copied or
    // shifted and the whole scan is linear.
    var digitCount = 0
    var fractionCount = 0
    var firstNonZero: Int?
    var lastNonZero = 0
    var firstDigit: UInt8 = 0
    var inFraction = false
    while index < token.count, (48...57).contains(token[index]) || token[index] == 46 {
      if token[index] == 46 {
        guard !inFraction else { return nil }
        inFraction = true
      } else {
        if token[index] != 48 {
          if firstNonZero == nil {
            firstNonZero = digitCount
            firstDigit = token[index]
          }
          lastNonZero = digitCount
        }
        digitCount += 1
        if inFraction { fractionCount += 1 }
      }
      index += 1
    }
    // The exponent magnitude saturates far above any possible digit count, so it can never overflow
    // and a saturated value can never cancel to zero below.
    let saturation = 1 << 40
    var exponent = 0
    if index < token.count {
      guard token[index] == 69 || token[index] == 101 else { return nil }
      index += 1
      var negative = false
      if index < token.count, token[index] == 43 || token[index] == 45 {
        negative = token[index] == 45
        index += 1
      }
      guard index < token.count else { return nil }
      var magnitude = 0
      while index < token.count {
        guard (48...57).contains(token[index]) else { return nil }
        magnitude = min(saturation, magnitude * 10 + Int(token[index] - 48))
        index += 1
      }
      exponent = negative ? -magnitude : magnitude
    }
    // Exactly one non-zero digit, 1 or 2, and its decimal place value must be 10^0:
    // exponent - fractionCount + (digits after it).
    guard let first = firstNonZero, first == lastNonZero,
          exponent - fractionCount + (digitCount - 1 - first) == 0 else { return nil }
    switch firstDigit {
    case 49: return 1
    case 50: return 2
    default: return nil
    }
  }

  // JSONSerialization accepts trailing commas. Ignore quoted delimiters while checking JSON syntax.
  private static func hasStrictDelimiters(_ json: String) -> Bool {
    var inString = false
    var escaped = false
    var last: UInt8 = 0
    for byte in json.utf8 {
      if inString {
        if byte < 32 { return false }
        if escaped {
          escaped = false
        } else if byte == 92 {
          escaped = true
        } else if byte == 34 {
          inString = false
          last = byte
        }
      } else {
        switch byte {
        case 9, 10, 13, 32: continue
        case 34: inString = true
        case 93, 125:
          if last == 44 { return false }
        default: break
        }
        last = byte
      }
    }
    return !inString
  }

  // `members` holds the raw values of each video segment, as ranges of `bytes`. `overlay` marks layers 1...
  private static func segments(
    _ layer: JSONObject, audio: Bool, v2: Bool, bytes: [UInt8] = [], members: [[String: Range<Int>]] = [],
    overlay: Bool = false
  ) throws -> [Segment] {
    var previousEnd = 0.0
    let items = try objects(layer["segments"])
    var pan: Double?
    if v2, audio, layer.keys.contains("pan") {
      let value = try number(layer["pan"])
      guard !items.isEmpty, value != 0, abs(value) <= 1 else { throw invalid }
      pan = value
    }
    return try items.enumerated().map { index, segment in
      // geom is for video segments of a v2 plan only. Key presence counts, even for null.
      var geom: Geom?
      if segment.keys.contains("geom") {
        guard v2, !audio else { throw invalid }
        geom = try parseGeom(segment["geom"])
      }
      // v1 ignores `look`. In v2 it is for video segments only, and key presence counts.
      var look: Look?
      if v2, segment.keys.contains("look") {
        guard !audio, members.indices.contains(index), let value = members[index]["look"] else { throw invalid }
        look = try parseLook(bytes, value)
      }
      var opacity: [OpacityKey]?
      var transform: [TransformKey]?
      if v2, let keys = segment["keyframes"] {
        guard !audio else { throw invalid }
        (opacity, transform) = try parseKeyframes(keys)
      }
      // `freeze` follows the same rules as `look`.
      var freezeAt: Double?
      if v2, segment.keys.contains("freeze") {
        guard !audio, members.indices.contains(index), let value = members[index]["freeze"] else { throw invalid }
        freezeAt = try parseFreeze(bytes, value)
      }
      // Masks and chroma follow the same rules as `look`.
      if !v2, !audio, let entries = segment["masks"] as? [Any] {
        for case let entry as [String: Any] in entries {
          if entry["rotation"] != nil || entry["keyframes"] != nil || entry["points"] != nil { throw invalid }
        }
      }
      var masks: [SegmentMask]?
      var polyMasks: [PolyMask]?
      if v2, segment.keys.contains("masks") {
        guard !audio, members.indices.contains(index), let value = members[index]["masks"] else { throw invalid }
        (masks, polyMasks) = try parseMasks(bytes, value)
      }
      var blur: SegmentBlur?
      if segment.keys.contains("blur") {
        guard v2, !audio, members.indices.contains(index), let value = members[index]["blur"] else { throw invalid }
        blur = try parseBlur(bytes, value)
        if blur?.target == .mask, masks == nil, polyMasks == nil { throw invalid }
      }
      var chroma: ChromaKey?
      if v2, segment.keys.contains("chroma") {
        guard !audio, members.indices.contains(index), let value = members[index]["chroma"] else { throw invalid }
        chroma = try parseChroma(bytes, value)
      }
      // `blend` follows the same rules as `look`, on the segments of layers 1... only. The value is one of
      // the eleven wire names exactly; "normal" is the absence of the key.
      var blend: LayerBlend?
      if v2, segment.keys.contains("blend") {
        guard !audio, overlay, members.indices.contains(index), let value = members[index]["blend"],
              let mode = try LayerBlend(rawValue: string(parseValue(bytes, value))) else { throw invalid }
        blend = mode
      }
      if v2, reservedSegmentKeys.contains(where: { segment.keys.contains($0) }) { throw invalid }
      let start = try time(segment["start"])
      let end = try time(segment["end"])
      let sourceIn = try time(segment["sourceIn"])
      let sourceOut = try time(segment["sourceOut"])
      let speed = try number(segment["speed"])
      let uri = try string(segment["uri"])
      let gain = audio ? Float(try number(segment["gain"])) : 1
      guard start >= previousEnd, end > start, sourceIn >= 0, sourceOut > sourceIn,
            Float(speed).isFinite, Float(speed) > 0, (0...2).contains(gain),
            !uri.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid }
      if let at = freezeAt {
        // The bound on the source time also keeps its conversion to microseconds inside Int64.
        let sourceTime = sourceIn + (at - start) * speed
        guard at >= 0, at < end, (0...86_400).contains(sourceTime) else { throw invalid }
      }
      var transition: TransitionIn?
      if v2, let raw = segment["transitionIn"] {
        guard !audio, let value = raw as? JSONObject, Set(value.keys) == ["type", "durationSec"],
              let type = value["type"] as? String,
              type == "fade" || TransitionMotionMath.isMotion(type) else { throw invalid }
        let duration = try number(value["durationSec"])
        guard duration > 0, duration <= end - start else { throw invalid }
        transition = TransitionIn(type: type, durationSec: duration)
      }
      // v1 ignores `eq` and `fade`. In v2 they are for audio segments only, and key presence counts.
      var eq: AudioEq?
      var fade: AudioFade?
      if v2, segment.keys.contains("eq") {
        guard audio else { throw invalid }
        eq = try parseEq(segment["eq"])
      }
      if v2, segment.keys.contains("fade") {
        guard audio else { throw invalid }
        fade = try parseFade(segment["fade"], start: start, end: end)
      }
      // `duck` follows the same rules as `eq`.
      var duck: AudioDuck?
      if v2, segment.keys.contains("duck") {
        guard audio else { throw invalid }
        duck = try parseDuck(segment["duck"], start: start, end: end)
      }
      previousEnd = end
      return Segment(uri: uri, start: start, end: end, sourceIn: sourceIn, sourceOut: sourceOut,
                     speed: speed, gain: gain, geom: geom, look: look, opacity: opacity, freezeAt: freezeAt,
                     transform: transform, transitionIn: transition, eq: eq, fade: fade, chroma: chroma,
                     duck: duck, blend: blend, masks: masks, polyMasks: polyMasks, blur: blur, pan: pan)
    }
  }

  // SPEC audio-duck 3.3: 2...maxDuckPoints pairs [t, g], from `start` to `end`, strictly ascending, not all 1.
  private static func parseDuck(_ value: Any?, start: Double, end: Double) throws -> AudioDuck {
    guard let members = value as? JSONObject, Set(members.keys) == ["points"],
          let raw = members["points"] as? [Any], (2...AudioFxMath.maxDuckPoints).contains(raw.count) else {
      throw invalid
    }
    // `+ 0` turns -0 into +0.
    let points = try raw.map { item -> DuckPoint in
      guard let pair = item as? [Any], pair.count == 2 else { throw invalid }
      let t = try number(pair[0])
      let g = try number(pair[1])
      guard (0...1).contains(g) else { throw invalid }
      return DuckPoint(t: t + 0, g: g + 0)
    }
    guard points[0].t == start, points[points.count - 1].t == end,
          zip(points, points.dropFirst()).allSatisfy({ $0.t < $1.t }),
          points.contains(where: { $0.g != 1 }) else { throw invalid }
    return AudioDuck(points: points)
  }

  private static func parseEq(_ value: Any?) throws -> AudioEq {
    guard let members = value as? JSONObject, Set(members.keys) == ["lowDb", "midDb", "highDb"] else { throw invalid }
    // `+ 0` turns -0 into +0.
    let bands = try ["lowDb", "midDb", "highDb"].map { name -> Double in
      let db = try number(members[name])
      guard (-12...12).contains(db) else { throw invalid }
      return db + 0
    }
    guard bands.contains(where: { $0 != 0 }) else { throw invalid }
    return AudioEq(lowDb: bands[0], midDb: bands[1], highDb: bands[2])
  }

  // The window covers the segment, and both fades fit inside it together.
  private static func parseFade(_ value: Any?, start: Double, end: Double) throws -> AudioFade {
    guard let members = value as? JSONObject, Set(members.keys) == ["start", "end", "inSec", "outSec"] else {
      throw invalid
    }
    let windowStart = try number(members["start"])
    let windowEnd = try number(members["end"])
    let inSec = try number(members["inSec"])
    let outSec = try number(members["outSec"])
    let length = windowEnd - windowStart
    guard windowStart >= 0, windowStart < windowEnd, windowEnd <= 86_400,
          windowStart <= start, end <= windowEnd,
          inSec >= 0, outSec >= 0, inSec > 0 || outSec > 0,
          inSec <= length, outSec <= length, inSec + outSec <= length + 1e-9 else { throw invalid }
    return AudioFade(start: windowStart + 0, end: windowEnd, inSec: inSec + 0, outSec: outSec + 0)
  }

  // Position in this table defines the canonical property order.
  private static let keyProperties: [(name: String, range: ClosedRange<Double>)] = [
    ("opacity", 0...1), ("x", -1...1), ("y", -1...1), ("scale", 0...3), ("rotation", -360...360)
  ]

  private static func parseKeyframes(_ value: Any) throws -> ([OpacityKey]?, [TransformKey]?) {
    guard let entries = value as? [JSONObject], (1...(keyProperties.count * 256)).contains(entries.count) else {
      throw invalid
    }
    var opacity: [OpacityKey] = []
    var transform: [TransformKey] = []
    var previousRank = -1
    var previousTime = -Double.infinity
    var count = 0
    for entry in entries {
      guard Set(entry.keys) == ["prop", "t", "v", "ease"] else { throw invalid }
      let prop = try string(entry["prop"])
      guard let rank = keyProperties.firstIndex(where: { $0.name == prop }) else { throw invalid }
      let t = try time(entry["t"])
      let v = try number(entry["v"])
      let ease = try string(entry["ease"])
      guard rank > previousRank || (rank == previousRank && t > previousTime),
            keyProperties[rank].range.contains(v),
            ["linear", "ease-in", "ease-out", "ease-in-out"].contains(ease) else { throw invalid }
      count = rank == previousRank ? count + 1 : 1
      guard count <= 256 else { throw invalid }
      previousRank = rank
      previousTime = t
      if prop == "opacity" {
        opacity.append(OpacityKey(t: t, v: v, ease: ease))
      } else {
        transform.append(TransformKey(prop: prop, t: t, v: v, ease: ease))
      }
    }
    return (opacity.isEmpty ? nil : opacity, transform.isEmpty ? nil : transform)
  }

  // The effective (last) member values of each video segment, per layer. `videoLayers` and `segments`
  // are not LUT keys, so the first occurrence of each is followed, which is the one Foundation read.
  // That keeps these ranges in step with the parsed segments of every layer.
  private static func videoSegmentMembers(_ bytes: [UInt8]) -> [[[String: Range<Int>]]] {
    guard let rootStart = bytes.firstIndex(of: 123), // {
          let layers = memberValues(bytes, from: rootStart, keepFirst: true)["videoLayers"],
          bytes[layers.lowerBound] == 91 // [
    else { return [] }
    return objectStarts(bytes, from: layers.lowerBound).map { layer in
      guard let segments = memberValues(bytes, from: layer, keepFirst: true)["segments"],
            bytes[segments.lowerBound] == 91 else { return [] }
      return objectStarts(bytes, from: segments.lowerBound).map { memberValues(bytes, from: $0) }
    }
  }

  private static func parseFreeze(_ bytes: [UInt8], _ value: Range<Int>) throws -> Double {
    let members = try lastMembers(bytes, value)
    guard Set(members.keys) == ["at"] else { throw invalid }
    return try number(parseValue(bytes, members["at"]))
  }

  private static let maskKeys: Set<String> = ["shape", "x", "y", "width", "height", "feather", "inverted"]

  private static func maskRotation(_ bytes: [UInt8], _ range: Range<Int>) throws -> Double {
    let value = try number(parseValue(bytes, range))
    guard (-360...360).contains(value) else { throw invalid }
    return value + 0
  }

  private static func parseMaskKeys(_ bytes: [UInt8], _ range: Range<Int>) throws -> [MaskKeyframe] {
    guard let entries = try parseValue(bytes, range) as? [Any],
          (1...MaskMath.maxKeyframes).contains(entries.count) else { throw invalid }
    let starts = objectStarts(bytes, from: range.lowerBound)
    guard starts.count == entries.count else { throw invalid }
    var previous = -1.0
    return try starts.map { start in
      let key = memberValues(bytes, from: start)
      guard Set(key.keys) == ["t", "x", "y", "width", "height", "rotation", "ease"],
            let rotation = key["rotation"] else { throw invalid }
      let t = try time(parseValue(bytes, key["t"])) + 0
      let ease = try string(parseValue(bytes, key["ease"]))
      guard t > previous, ["linear", "ease-in", "ease-out", "ease-in-out"].contains(ease) else { throw invalid }
      previous = t
      func percent(_ name: String) throws -> Double {
        let value = try number(parseValue(bytes, key[name]))
        guard (0...100).contains(value) else { throw invalid }
        return value + 0
      }
      return try MaskKeyframe(t: t, x: percent("x"), y: percent("y"), width: percent("width"),
                              height: percent("height"), rotation: maskRotation(bytes, rotation), ease: ease)
    }
  }

  private static func parseMasks(_ bytes: [UInt8], _ range: Range<Int>) throws -> ([SegmentMask]?, [PolyMask]?) {
    guard let entries = try parseValue(bytes, range) as? [Any],
          (1...MaskMath.maxMasks).contains(entries.count) else { throw invalid }
    let starts = objectStarts(bytes, from: range.lowerBound)
    guard starts.count == entries.count else { throw invalid }
    var boxes: [SegmentMask] = [], polygons: [PolyMask] = []
    var total = 0
    for start in starts {
      let members = memberValues(bytes, from: start)
      let name = try string(parseValue(bytes, members["shape"]))
      func percent(_ name: String, limit: Double = 100) throws -> Double {
        let value = try number(parseValue(bytes, members[name]))
        guard (0...limit).contains(value) else { throw invalid }
        return value + 0
      }
      if name == "custom" {
        guard Set(members.keys) == ["shape", "feather", "inverted", "points"],
              let pairs = try parseValue(bytes, members["points"]) as? [Any],
              (MaskPolyMath.minPoints...MaskPolyMath.maxPoints).contains(pairs.count) else { throw invalid }
        total += pairs.count
        guard total <= MaskPolyMath.maxSegmentPoints else { throw invalid }
        let points = try pairs.map { pair -> MaskPoint in
          guard let xy = pair as? [Any], xy.count == 2 else { throw invalid }
          let x = try number(xy[0]), y = try number(xy[1])
          guard (0...100).contains(x), (0...100).contains(y) else { throw invalid }
          return MaskPoint(x: x + 0, y: y + 0)
        }
        polygons.append(try PolyMask(points: points, feather: percent("feather", limit: 50),
                                     inverted: bool(parseValue(bytes, members["inverted"]))))
        continue
      }
      guard Set(members.keys).subtracting(["rotation", "keyframes"]) == maskKeys,
            let shape = MaskShape(rawValue: name) else { throw invalid }
      boxes.append(try SegmentMask(shape: shape, x: percent("x"), y: percent("y"),
                             width: percent("width"), height: percent("height"),
                             feather: percent("feather", limit: 50),
                             inverted: bool(parseValue(bytes, members["inverted"])),
                             rotation: members["rotation"].map { try maskRotation(bytes, $0) },
                             keyframes: members["keyframes"].map { try parseMaskKeys(bytes, $0) }))
    }
    return (boxes.isEmpty ? nil : boxes, polygons.isEmpty ? nil : polygons)
  }

  private static func parseBlur(_ bytes: [UInt8], _ value: Range<Int>) throws -> SegmentBlur {
    let members = try lastMembers(bytes, value)
    guard Set(members.keys).isSubset(of: ["mode", "intensity", "target"]),
          let mode = BlurMode(rawValue: try string(parseValue(bytes, members["mode"]))) else { throw invalid }
    let intensity = try number(parseValue(bytes, members["intensity"]))
    let targetName = try members["target"].map { try string(parseValue(bytes, $0)) } ?? "clip"
    guard intensity > 0, intensity <= 100, let target = BlurTarget(rawValue: targetName) else { throw invalid }
    return SegmentBlur(mode: mode, intensity: intensity, target: target)
  }

  private static let chromaKeys: Set<String> = ["color", "similarity", "smoothness", "spill"]

  // Exactly the four members. `color` is three integer bytes; the others are percents. -0 reads as +0.
  private static func parseChroma(_ bytes: [UInt8], _ value: Range<Int>) throws -> ChromaKey {
    let members = try lastMembers(bytes, value)
    guard Set(members.keys) == chromaKeys,
          let color = try parseValue(bytes, members["color"]) as? [Any], color.count == 3 else { throw invalid }
    let channels = try color.map { element -> Int in
      let channel = try number(element)
      guard channel.rounded() == channel, (0...255).contains(channel) else { throw invalid }
      return Int(channel)
    }
    func percent(_ name: String) throws -> Double {
      let percent = try number(parseValue(bytes, members[name]))
      guard (0...100).contains(percent) else { throw invalid }
      return percent + 0
    }
    return ChromaKey(red: channels[0], green: channels[1], blue: channels[2],
                     similarity: try percent("similarity"), smoothness: try percent("smoothness"),
                     spill: try percent("spill"))
  }

  private static func parseLook(_ bytes: [UInt8], _ value: Range<Int>) throws -> Look {
    let members = try lastMembers(bytes, value)
    guard Set(members.keys) == ["lutId"] else { throw invalid }
    let lutId = try string(parseValue(bytes, members["lutId"]))
    guard LutCodec.isId(lutId) else { throw invalid }
    return Look(lutId: lutId)
  }

  private static let maxLuts = 8
  private static let lutKeys: Set<String> = ["size", "format", "data"]

  // `luts` holds exactly the tables the video segments name. The member count, keys, entry shapes,
  // data lengths and references are all checked before any table is decoded and hashed.
  private static func lookTables(_ bytes: [UInt8], _ root: JSONObject, video: [Segment]) throws -> [String: Data] {
    let referenced = Set(video.compactMap { $0.look?.lutId })
    guard root.keys.contains("luts") else {
      guard referenced.isEmpty else { throw invalid }
      return [:]
    }
    // When a name repeats, the last member is effective, as in Gson on Android. Foundation keeps the
    // first one, so `luts`, its members and their fields are located in the text, which has already
    // parsed. Only the effective values are parsed again and checked.
    guard let rootStart = bytes.firstIndex(of: 123), // {
          let luts = memberValues(bytes, from: rootStart)["luts"], bytes[luts.lowerBound] == 123
    else { throw invalid }
    let members = memberValues(bytes, from: luts.lowerBound)
    guard (1...maxLuts).contains(members.count), members.keys.allSatisfy(LutCodec.isId) else { throw invalid }
    let encoded = try members.mapValues { range -> String in
      let entry = try lastMembers(bytes, range)
      guard Set(entry.keys) == lutKeys else { throw invalid }
      let size = try number(parseValue(bytes, entry["size"]))
      let format = try string(parseValue(bytes, entry["format"]))
      let data = try string(parseValue(bytes, entry["data"]))
      guard size == Double(LutCodec.dimension), format == "u8rgb",
            data.utf8.count == LutCodec.characterCount else { throw invalid }
      return data
    }
    guard Set(encoded.keys) == referenced else { throw invalid }
    var tables: [String: Data] = [:]
    for (id, data) in encoded {
      tables[id] = try LutCodec.decode(id, data)
    }
    return tables
  }

  // The last-wins members of a value that must be an object.
  private static func lastMembers(_ bytes: [UInt8], _ value: Range<Int>) throws -> [String: Range<Int>] {
    guard bytes[value.lowerBound] == 123 else { throw invalid } // {
    return memberValues(bytes, from: value.lowerBound)
  }

  // One value of the text, parsed on its own with the same number handling as the whole plan.
  private static func parseValue(_ bytes: [UInt8], _ value: Range<Int>?) throws -> Any? {
    guard let value else { throw invalid }
    var wrapped = Array("{\"value\":".utf8)
    wrapped += bytes[value]
    wrapped.append(125) // }
    return try parseRoot(wrapped, [])["value"]
  }

  // Where each object directly inside the array that opens at `start` begins. Only for valid JSON.
  private static func objectStarts(_ bytes: [UInt8], from start: Int) -> [Int] {
    var starts = [Int]()
    var depth = 0
    var index = start
    while index < bytes.count {
      switch bytes[index] {
      case 34: // "
        index += 1
        while index < bytes.count, bytes[index] != 34 { index += bytes[index] == 92 ? 2 : 1 }
      case 123, 91: // { [
        if depth == 1, bytes[index] == 123 { starts.append(index) }
        depth += 1
      case 125, 93: // } ]
        depth -= 1
        if depth == 0 { return starts }
      default:
        break
      }
      index += 1
    }
    return starts
  }

  // The value ranges of the object that opens at `start`, by unescaped member name. A later duplicate
  // replaces an earlier one unless `keepFirst`. Each range begins at the value's first byte. Only for
  // valid JSON.
  private static func memberValues(
    _ bytes: [UInt8], from start: Int, keepFirst: Bool = false, visit: ((String, Range<Int>) -> Void)? = nil
  ) -> [String: Range<Int>] {
    var members: [String: Range<Int>] = [:]
    var name: String?
    var valueStart: Int?
    var depth = 0
    var index = start
    func endMember() {
      if let name, let valueStart {
        let range = valueStart..<index
        visit?(name, range)
        if !keepFirst || members[name] == nil { members[name] = range }
      }
      name = nil
      valueStart = nil
    }
    while index < bytes.count {
      switch bytes[index] {
      case 34: // "
        let first = index + 1
        index = first
        while index < bytes.count, bytes[index] != 34 { index += bytes[index] == 92 ? 2 : 1 }
        if depth == 1, valueStart == nil { name = decodedKey(Array(bytes[first..<index])) }
      case 123, 91: // { [
        depth += 1
      case 125, 93: // } ]
        depth -= 1
        if depth == 0 {
          endMember()
          return members
        }
      case 58 where depth == 1: // :
        var next = index + 1
        while next < bytes.count, [9, 10, 13, 32].contains(bytes[next]) { next += 1 }
        valueStart = next
      case 44 where depth == 1: // ,
        endMember()
      default:
        break
      }
      index += 1
    }
    return members
  }

  private static let geomKeys: Set<String> = ["crop", "flipH", "flipV"]
  private static let cropKeys: Set<String> = ["t", "r", "b", "l"]

  private static func parseGeom(_ value: Any?) throws -> Geom {
    let data = try object(value)
    guard !data.isEmpty, Set(data.keys).isSubset(of: geomKeys) else { throw invalid }
    var crop: CropInsets?
    if data.keys.contains("crop") {
      let sides = try object(data["crop"])
      guard Set(sides.keys) == cropKeys else { throw invalid }
      let fractions = try ["t", "r", "b", "l"].map { key -> CGFloat in
        let side = try number(sides[key])
        guard (0...0.45).contains(side) else { throw invalid }
        return CGFloat(side)
      }
      guard fractions.contains(where: { $0 > 0 }) else { throw invalid }
      crop = CropInsets(t: fractions[0], r: fractions[1], b: fractions[2], l: fractions[3])
    }
    // A flip key exists only to say JSON true; false is never emitted.
    func flip(_ key: String) throws -> Bool {
      guard data.keys.contains(key) else { return false }
      guard try bool(data[key]) else { throw invalid }
      return true
    }
    return try Geom(crop: crop, flipH: flip("flipH"), flipV: flip("flipV"))
  }

  private static func text(_ value: JSONObject) throws -> TextLayer {
    let start = try time(value["start"])
    let end = try time(value["end"])
    let size = try scalar(value["fontSizePx"])
    let lineHeight = try scalar(value["lineHeight"])
    let align = try string(value["align"])
    guard start >= 0, end > start, size > 0, lineHeight > 0,
          ["left", "center", "right"].contains(align) else { throw invalid }
    return try TextLayer(
      text: string(value["text"]), window: TextWindow(start: start, end: end),
      x: scalar(value["x"]), y: scalar(value["y"]), rotation: scalar(value["rotationDeg"]),
      fontSize: size, family: optional(value["fontFamily"]).map { try string($0) },
      bold: bool(value["bold"]), italic: bool(value["italic"]), align: align,
      letterSpacing: scalar(value["letterSpacingPx"]), lineHeight: lineHeight, color: color(value["color"]),
      outline: optional(value["outline"]).map {
        let data = try object($0)
        return try TextLayer.Outline(color: color(data["color"]), width: max(0, scalar(data["widthPx"])))
      },
      shadow: optional(value["shadow"]).map {
        let data = try object($0)
        return try TextLayer.Shadow(color: color(data["color"]), dx: scalar(data["dx"]),
                                    dy: scalar(data["dy"]), blur: max(0, scalar(data["blurPx"])))
      },
      background: optional(value["background"]).map {
        let data = try object($0)
        return try TextLayer.Background(color: color(data["color"]), padH: max(0, scalar(data["padH"])),
                                         padV: max(0, scalar(data["padV"])), radius: max(0, scalar(data["radiusPx"])))
      }
    )
  }

  private static func optional(_ value: Any?) -> Any? {
    value is NSNull ? nil : value
  }

  private static func object(_ value: Any?) throws -> JSONObject {
    guard let value = value as? JSONObject else { throw invalid }
    return value
  }

  private static func objects(_ value: Any?) throws -> [JSONObject] {
    guard let value = value as? [JSONObject] else { throw invalid }
    return value
  }

  private static func string(_ value: Any?) throws -> String {
    guard let value = value as? String else { throw invalid }
    return value
  }

  private static func bool(_ value: Any?) throws -> Bool {
    guard let value = value as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { throw invalid }
    return value.boolValue
  }

  private static func number(_ value: Any?) throws -> Double {
    guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
          value.doubleValue.isFinite else { throw invalid }
    return value.doubleValue
  }

  private static func time(_ value: Any?) throws -> Double {
    let value = try number(value)
    guard (0...86_400).contains(value) else { throw invalid }
    return value
  }

  private static func scalar(_ value: Any?) throws -> CGFloat {
    let value = try number(value)
    guard Float(value).isFinite else { throw invalid }
    return CGFloat(value)
  }

  private static func positiveInt(_ value: Any?) throws -> Int {
    let value = try number(value)
    guard value > 0, value <= Double(Int32.max), value == value.rounded(.towardZero) else { throw invalid }
    return Int(value)
  }

  private static func color(_ value: Any?) throws -> RGBA {
    guard let values = value as? [Any], values.count == 4 else { throw invalid }
    let rgba = try values.map { CGFloat((min(1, max(0, try number($0))) * 255).rounded() / 255) }
    return RGBA(red: rgba[0], green: rgba[1], blue: rgba[2], alpha: rgba[3])
  }
}
