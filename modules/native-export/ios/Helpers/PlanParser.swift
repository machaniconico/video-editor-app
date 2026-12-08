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

struct Segment: Equatable {
  let uri: String
  let start: Double
  let end: Double
  let sourceIn: Double
  let sourceOut: Double
  let speed: Double
  let gain: Float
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

struct RenderPlan {
  let output: Output
  let video: [Segment]
  let audio: [[Segment]]
  let texts: [TextLayer]
}

enum PlanParser {
  static func parse(_ json: String) throws -> RenderPlan {
    guard hasStrictDelimiters(json),
          let root = (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? JSONObject else {
      throw invalid
    }
    guard (try? number(root["version"])) == 1 else {
      throw ExportFailure("E_PLAN_VERSION", "Unsupported render plan version")
    }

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
    guard layers.count == 1 else { throw invalid }
    let video = try segments(layers[0], audio: false)
    guard video.contains(where: {
      TimeMap.microseconds(min($0.end, duration)) > TimeMap.microseconds($0.start)
    }) else { throw invalid }
    return try RenderPlan(output: output, video: video,
                          audio: objects(root["audioLayers"]).map { try segments($0, audio: true) },
                          texts: objects(root["texts"]).map(text))
  }

  private typealias JSONObject = [String: Any]
  private static let invalid = ExportFailure("E_PLAN_INVALID", "Invalid render plan")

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

  private static func segments(_ layer: JSONObject, audio: Bool) throws -> [Segment] {
    var previousEnd = 0.0
    return try objects(layer["segments"]).map { segment in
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
      previousEnd = end
      return Segment(uri: uri, start: start, end: end, sourceIn: sourceIn, sourceOut: sourceOut,
                     speed: speed, gain: gain)
    }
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
