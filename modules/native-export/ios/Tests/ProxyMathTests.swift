import Foundation
import XCTest
@testable import NativeExportHelpers

// Proxy transcode (transcodeProxy): frozen RED suite, SPEC proxy-transcode v1 sections 1 and 5 (/tmp/px-spec.md).
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 1 (Helpers/ProxyMath.swift): enum ProxyMath with
//   version / minEdge / maxSourceEdge / maxLongEdge / audioBitrate / keyframeIntervalSec,
//   struct Size: Equatable (width: Int, height: Int),
//   orientedSize(codedWidth:codedHeight:rotationDegrees:) -> Size?   (Double arguments),
//   computeProxyDimensions(srcWidth:srcHeight:maxResolution:) -> Size?,
//   computeProxyBitrate(maxResolution:quality:) -> Int?,
//   validateProxyParams(sourceUri:outputUri:maxResolution:quality:) -> String?.
// Expected baseline failure: compile errors on ProxyMath only.
// The vector file is shared with the TS and Kotlin tests: modules/native-export/test-vectors/proxy-v1.json.

// MARK: - Vector file

fileprivate struct SizeJSON: Decodable {
  let width: Int
  let height: Int
}

fileprivate struct DimensionCase: Decodable {
  let id: String
  let width: Double
  let height: Double
  let maxResolution: Double
  let expect: SizeJSON?
}

fileprivate struct OrientedCase: Decodable {
  let id: String
  let codedWidth: Double
  let codedHeight: Double
  let rotationDegrees: Double
  let expect: SizeJSON?
}

fileprivate struct BitrateCase: Decodable {
  let id: String
  let maxResolution: Double
  let quality: String
  let expect: Int?
}

fileprivate struct ValidateCase: Decodable {
  let id: String
  let sourceUri: String
  let outputUri: String
  let maxResolution: Double
  let quality: String
  let expect: String?
}

fileprivate struct ProxyVectors: Decodable {
  let version: Int
  let dimensions: [DimensionCase]
  let oriented: [OrientedCase]
  let bitrate: [BitrateCase]
  let validate: [ValidateCase]
}

/// Tests/<this file> -> ios -> native-export. Independent of the working directory.
fileprivate func proxyVectorURL(_ name: String, file: String = #filePath) -> URL {
  URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("test-vectors/\(name)")
}

fileprivate func size(_ width: Int, _ height: Int) -> ProxyMath.Size {
  ProxyMath.Size(width: width, height: height)
}

fileprivate func expected(_ json: SizeJSON?) -> ProxyMath.Size? {
  json.map { ProxyMath.Size(width: $0.width, height: $0.height) }
}

fileprivate let defaultSource = "file:///m/a.mp4"
fileprivate let defaultOutput = "file:///c/proxy_ab_720b.mp4"

fileprivate func validate(
  source: String = defaultSource,
  output: String = defaultOutput,
  maxResolution: Double = 720,
  quality: String = "balanced"
) -> String? {
  ProxyMath.validateProxyParams(sourceUri: source, outputUri: output, maxResolution: maxResolution, quality: quality)
}

fileprivate func dims(_ w: Int, _ h: Int, _ max: Int) -> ProxyMath.Size? {
  ProxyMath.computeProxyDimensions(srcWidth: Double(w), srcHeight: Double(h), maxResolution: Double(max))
}

// MARK: - Tests

final class ProxyMathTests: XCTestCase {
  private func loadVectors() throws -> ProxyVectors {
    let url = proxyVectorURL("proxy-v1.json")
    guard FileManager.default.fileExists(atPath: url.path) else {
      XCTFail("proxy-v1.json not found: \(url.path)")
      throw NSError(domain: "ProxyMathTests", code: 1)
    }
    return try JSONDecoder().decode(ProxyVectors.self, from: Data(contentsOf: url))
  }

  func testPM_IOS_01_vectorDimensionsMatch() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(vectors.version, 1)
    XCTAssertGreaterThanOrEqual(vectors.dimensions.count, 40)
    for entry in vectors.dimensions {
      let got = ProxyMath.computeProxyDimensions(srcWidth: entry.width, srcHeight: entry.height, maxResolution: entry.maxResolution)
      XCTAssertEqual(got, expected(entry.expect), entry.id)
    }
    // spot values from SPEC 1.2
    XCTAssertEqual(dims(1920, 1080, 720), size(1280, 720))
    XCTAssertEqual(dims(1920, 1080, 480), size(854, 480))
    XCTAssertEqual(dims(1080, 1920, 720), size(720, 1280))
    XCTAssertEqual(dims(2560, 1080, 720), size(1706, 720))
    XCTAssertEqual(dims(853, 480, 480), size(852, 480))
    XCTAssertEqual(dims(17, 17, 480), size(16, 16))
    XCTAssertEqual(dims(3840, 1080, 720), size(1920, 540))
    XCTAssertEqual(dims(4000, 400, 720), size(1920, 192))
    XCTAssertEqual(dims(1920, 721, 720), size(1918, 720))
    XCTAssertEqual(dims(16384, 16384, 480), size(480, 480))
    // exact odd results round up to the even number above (721 -> 722, 541 -> 542)
    XCTAssertEqual(dims(1442, 1440, 720), size(722, 720))
    XCTAssertEqual(dims(3840, 1082, 720), size(1920, 542))
    XCTAssertNil(dims(15, 100, 720))
    XCTAssertNil(dims(16384, 100, 480))
  }

  func testPM_IOS_02_orientedSizeMatchesSpec() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.oriented.count, 15)
    for entry in vectors.oriented {
      let got = ProxyMath.orientedSize(codedWidth: entry.codedWidth, codedHeight: entry.codedHeight, rotationDegrees: entry.rotationDegrees)
      XCTAssertEqual(got, expected(entry.expect), entry.id)
    }
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 90), size(1080, 1920))
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 180), size(1920, 1080))
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 270), size(1080, 1920))
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 0), size(1920, 1080))
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: -90), size(1080, 1920), "-90 is normalized")
    XCTAssertEqual(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 450), size(1080, 1920), "450 is normalized")
    XCTAssertNil(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 45), "45 is not a multiple of 90")
    XCTAssertNil(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: 90.5), "fractional rotation")
    XCTAssertNil(ProxyMath.orientedSize(codedWidth: 1920.5, codedHeight: 1080, rotationDegrees: 0), "fractional width")
  }

  func testPM_IOS_03_bitrateConstantsMatchSpec() throws {
    XCTAssertEqual(ProxyMath.computeProxyBitrate(maxResolution: 480, quality: "fast"), 1_000_000)
    XCTAssertEqual(ProxyMath.computeProxyBitrate(maxResolution: 480, quality: "balanced"), 1_800_000)
    XCTAssertEqual(ProxyMath.computeProxyBitrate(maxResolution: 720, quality: "fast"), 2_000_000)
    XCTAssertEqual(ProxyMath.computeProxyBitrate(maxResolution: 720, quality: "balanced"), 3_500_000)
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.bitrate.count, 10)
    XCTAssertTrue(vectors.bitrate.contains { $0.expect == nil })
    for entry in vectors.bitrate {
      XCTAssertEqual(ProxyMath.computeProxyBitrate(maxResolution: entry.maxResolution, quality: entry.quality), entry.expect, entry.id)
    }
    XCTAssertNil(ProxyMath.computeProxyBitrate(maxResolution: 1080, quality: "fast"))
    XCTAssertNil(ProxyMath.computeProxyBitrate(maxResolution: 720, quality: "best"))
    XCTAssertNil(ProxyMath.computeProxyBitrate(maxResolution: 720.5, quality: "fast"))
  }

  func testPM_IOS_04_vectorValidateMatch() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.validate.count, 70)
    for entry in vectors.validate {
      let got = ProxyMath.validateProxyParams(
        sourceUri: entry.sourceUri, outputUri: entry.outputUri, maxResolution: entry.maxResolution, quality: entry.quality
      )
      XCTAssertEqual(got, entry.expect, entry.id)
    }
    let reasons = Set(vectors.validate.compactMap { $0.expect })
    XCTAssertEqual(reasons, ["max-resolution", "quality", "source-uri", "output-uri", "same-path"])
    XCTAssertTrue(vectors.validate.contains { $0.expect == nil })
    // UTF-16 length counting (astral characters count twice; Swift String.count would count them once)
    XCTAssertNil(validate(source: "file:///" + String(repeating: "\u{1F600}", count: 2044)))
    XCTAssertEqual(validate(source: "file:///" + String(repeating: "\u{1F600}", count: 2045)), "source-uri")
    XCTAssertNil(validate(source: "file:///" + String(repeating: "a", count: 4096 - 8)))
    XCTAssertEqual(validate(source: "file:///" + String(repeating: "a", count: 4096 - 8 + 1)), "source-uri")
  }

  func testPM_IOS_05_constantsMatchSpec() throws {
    XCTAssertEqual(ProxyMath.version, 1)
    XCTAssertEqual(ProxyMath.minEdge, 16)
    XCTAssertEqual(ProxyMath.maxSourceEdge, 16384)
    XCTAssertEqual(ProxyMath.maxLongEdge, 1920)
    XCTAssertEqual(ProxyMath.audioBitrate, 128_000)
    XCTAssertEqual(ProxyMath.keyframeIntervalSec, 1)
    XCTAssertEqual(ProxyMath.version, try loadVectors().version, "vector file version")
  }

  func testPM_IOS_06_nonFiniteAndFractionalInputsReturnNil() throws {
    let bad: [Double] = [.nan, .infinity, -.infinity, 0, -1, -1920, 1920.5, 0.5, 16385, 1e18, .greatestFiniteMagnitude]
    for value in bad {
      XCTAssertNil(ProxyMath.computeProxyDimensions(srcWidth: value, srcHeight: 1080, maxResolution: 720), "width \(value)")
      XCTAssertNil(ProxyMath.computeProxyDimensions(srcWidth: 1920, srcHeight: value, maxResolution: 720), "height \(value)")
      XCTAssertNil(ProxyMath.computeProxyDimensions(srcWidth: 1920, srcHeight: value, maxResolution: 480), "height \(value) @480")
    }
    let badMax: [Double] = [.nan, .infinity, -.infinity, 0, -720, 479, 481, 719, 721, 720.5, 1080, 1e9]
    for value in badMax {
      XCTAssertNil(ProxyMath.computeProxyDimensions(srcWidth: 1920, srcHeight: 1080, maxResolution: value), "max \(value)")
      XCTAssertNil(ProxyMath.computeProxyBitrate(maxResolution: value, quality: "fast"), "bitrate max \(value)")
      XCTAssertEqual(validate(maxResolution: value), "max-resolution", "validate max \(value)")
    }
    for value: Double in [.nan, .infinity, -.infinity, 45, 91, -1, 89.9, 0.5] {
      XCTAssertNil(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: 1080, rotationDegrees: value), "rotation \(value)")
    }
    for value: Double in [.nan, .infinity, -.infinity, 1920.5, 0.1] {
      XCTAssertNil(ProxyMath.orientedSize(codedWidth: value, codedHeight: 1080, rotationDegrees: 0), "oriented width \(value)")
      XCTAssertNil(ProxyMath.orientedSize(codedWidth: 1920, codedHeight: value, rotationDegrees: 0), "oriented height \(value)")
    }
    // the largest allowed edge is 16384
    XCTAssertEqual(dims(16384, 16384, 480), size(480, 480))
    XCTAssertNil(dims(16384, 16385, 480))
  }

  func testPM_IOS_07_outputsAreEvenAndNeverUpscaled() throws {
    let edges = [
      16, 17, 18, 31, 32, 33, 99, 100, 101, 359, 360, 361, 479, 480, 481, 482, 639, 640, 641, 719, 720, 721, 722, 853, 854, 855,
      1000, 1079, 1080, 1081, 1279, 1280, 1281, 1439, 1440, 1441, 1442, 1919, 1920, 1921, 1922, 2159, 2160, 2161, 2560, 3000, 3840, 3841,
      4000, 7680, 8191, 8192, 12345, 16383, 16384
    ]
    var produced = 0
    for w in edges {
      for h in edges {
        for max in [480, 720] {
          let id = "\(w)x\(h)@\(max)"
          guard let out = dims(w, h, max) else { continue }
          produced += 1
          XCTAssertEqual(out.width % 2, 0, "\(id) width even")
          XCTAssertEqual(out.height % 2, 0, "\(id) height even")
          XCTAssertLessThanOrEqual(out.width, w, "\(id) width <= source")
          XCTAssertLessThanOrEqual(out.height, h, "\(id) height <= source")
          XCTAssertGreaterThanOrEqual(min(out.width, out.height), 16, "\(id) short edge >= 16")
          XCTAssertLessThanOrEqual(min(out.width, out.height), max, "\(id) short edge <= max")
          XCTAssertLessThanOrEqual(Swift.max(out.width, out.height), 1920, "\(id) long edge <= 1920")
          if w > h { XCTAssertGreaterThanOrEqual(out.width, out.height, "\(id) keeps landscape") }
          if w < h { XCTAssertLessThanOrEqual(out.width, out.height, "\(id) keeps portrait") }
          XCTAssertEqual(dims(out.width, out.height, max), out, "\(id) idempotent")
        }
      }
    }
    XCTAssertGreaterThan(produced, 4000)
  }

  func testPM_IOS_08_validateCheckOrder() throws {
    let badSource = "https://x/a.mp4"
    let badOutput = "file:///c/export_1.mp4"
    XCTAssertEqual(validate(source: badSource, output: badOutput, maxResolution: 1080, quality: "best"), "max-resolution")
    XCTAssertEqual(validate(source: badSource, output: badOutput, quality: "best"), "quality")
    XCTAssertEqual(validate(source: badSource, output: badOutput), "source-uri")
    XCTAssertEqual(validate(output: badOutput), "output-uri")
    XCTAssertEqual(validate(source: badOutput, output: badOutput), "output-uri", "output-uri is checked before same-path")
    XCTAssertEqual(validate(source: defaultOutput), "same-path")
    XCTAssertEqual(validate(output: "", maxResolution: 720.5), "max-resolution")
    XCTAssertEqual(validate(source: "", output: "", quality: ""), "quality")
    XCTAssertNil(validate())
    XCTAssertEqual(validate(source: "file:///C//proxy_ab_720b.mp4?v=1"), "same-path", "case, repeated slashes and query are ignored")
    XCTAssertNil(validate(source: "file:///d/proxy_ab_720b.mp4"), "different directory")
  }

  func testPM_IOS_09_hostileStringsNeverCrash() throws {
    let allowed: Set<String?> = [nil, "max-resolution", "quality", "source-uri", "output-uri", "same-path"]
    let hostile: [String] = [
      "",
      " ",
      "\u{0000}",
      String(repeating: "\u{0000}", count: 10),
      "\u{1F600}",
      "file:///" + String(repeating: "\u{1F600}", count: 3000),
      "%",
      "%%%",
      "%2",
      "%zz",
      "..",
      "....",
      "file:///" + String(repeating: "..", count: 1000),
      "file:///" + String(repeating: "%2e", count: 1000),
      "file:///m/a.mp4?" + String(repeating: "#", count: 100) + String(repeating: "?", count: 100),
      String(repeating: "a", count: 1_000_000),
      "file:///" + String(repeating: "a", count: 1_000_000),
      "\u{202E}file:///m/a.mp4",
      "file:///m/\u{0301}\u{0301}\u{0301}.mp4",
      "file:///m/\u{FFFF}.mp4",
      "e\u{0301}",
      "\n",
      "\r\n",
      "\\",
      "file:///m/a\\b.mp4",
      "?",
      "#",
      "/",
      "//",
      "file:///proxy_.mp4",
      "file:///c/proxy_" + String(repeating: "a", count: 100_000) + ".mp4"
    ]
    for value in hostile {
      let label = String(value.prefix(24)).replacingOccurrences(of: "\u{0000}", with: "\\0")
      XCTAssertTrue(allowed.contains(validate(source: value)), "source '\(label)'")
      XCTAssertTrue(allowed.contains(validate(output: value)), "output '\(label)'")
      XCTAssertTrue(allowed.contains(validate(source: value, output: value)), "both '\(label)'")
      XCTAssertEqual(validate(quality: value), "quality", "quality '\(label)'")
    }
    // clearly over-long strings are rejected rather than crashing
    XCTAssertEqual(validate(source: String(repeating: "a", count: 1_000_000)), "source-uri")
    XCTAssertEqual(validate(source: "file:///" + String(repeating: "a", count: 1_000_000)), "source-uri")
    XCTAssertEqual(validate(output: "file:///c/proxy_" + String(repeating: "a", count: 100_000) + ".mp4"), "output-uri")
    XCTAssertEqual(validate(source: "\u{0000}"), "source-uri")
    XCTAssertEqual(validate(source: ""), "source-uri")
    // Swift counts a grapheme cluster as one Character; the SPEC counts UTF-16 code units
    XCTAssertNil(validate(source: "file:///" + String(repeating: "e\u{0301}", count: 2044)), "2044 x 2 units + 8 = 4096")
    XCTAssertEqual(validate(source: "file:///" + String(repeating: "e\u{0301}", count: 2045)), "source-uri", "4098 UTF-16 units")
    // numeric extremes never trap either
    for value in [Double.greatestFiniteMagnitude, -Double.greatestFiniteMagnitude, Double.leastNonzeroMagnitude, -0.0, 1e300] {
      XCTAssertNil(ProxyMath.computeProxyDimensions(srcWidth: value, srcHeight: value, maxResolution: value))
      _ = ProxyMath.orientedSize(codedWidth: value, codedHeight: value, rotationDegrees: value)
      XCTAssertEqual(validate(maxResolution: value), "max-resolution")
      XCTAssertNil(ProxyMath.computeProxyBitrate(maxResolution: value, quality: "fast"))
    }
  }
}
