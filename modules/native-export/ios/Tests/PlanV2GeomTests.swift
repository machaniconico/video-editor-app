import CoreGraphics
import Foundation
import XCTest
@testable import NativeExportHelpers

// RenderPlan v2 slice 1 (geom.crop + geom.flip): frozen RED suite, SPEC .omc/plans/render-plan-v2-geom-spec.md section 5.
//
// SPEC fixes only these names: Segment.geom (defaulted), Geom(crop:flipH:flipV:), CropInsets(t:r:b:l:),
// PlanParser.supportedFeatures, GeomMath.layout(width:height:geom:outWidth:outHeight:) returning
// .crop / .dest / .sourcePoint(x, y). Everything the SPEC leaves open (numeric types, argument labels of
// sourcePoint, rect/point shapes) is confined to the adapters directly below, so a wrong guess is a one-place
// SPEC amendment and not a test rewrite. Assumed labels: layout(width:height:geom:outWidth:outHeight:),
// sourcePoint(x:y:); CropInsets(t:r:b:l:); Segment memberwise init gets `geom:` after `gain:`.
//
// Expected baseline failure: compile errors on Geom / CropInsets / GeomMath / supportedFeatures / Segment.geom only.
// The vector file is shared with the Kotlin test: modules/native-export/test-vectors/geom-v2.json.

// MARK: - Seam adapters

/// Lets one literal-free call site feed Int, Double, CGFloat or Float parameters.
fileprivate protocol SeamNumber { init(seam: Double) }
extension Double: SeamNumber { fileprivate init(seam value: Double) { self = value } }
extension CGFloat: SeamNumber { fileprivate init(seam value: Double) { self = CGFloat(value) } }
extension Float: SeamNumber { fileprivate init(seam value: Double) { self = Float(value) } }
extension Int: SeamNumber { fileprivate init(seam value: Double) { self = Int(value.rounded()) } }

fileprivate func n<T: SeamNumber>(_ value: Double) -> T { T(seam: value) }

/// Flattens numbers, CGRect, CGPoint, tuples and plain structs (declaration order) into [Double].
fileprivate func flatten(_ value: Any) -> [Double] {
  switch value {
  case let v as CGRect: return [v.origin.x, v.origin.y, v.size.width, v.size.height].map { Double($0) }
  case let v as CGPoint: return [Double(v.x), Double(v.y)]
  case let v as CGFloat: return [Double(v)]
  case let v as Double: return [v]
  case let v as Float: return [Double(v)]
  case let v as Int: return [Double(v)]
  default: return Mirror(reflecting: value).children.flatMap { flatten($0.value) }
  }
}

/// nil when the value is a nil optional, e.g. a point outside the destination.
fileprivate func numbers<T>(_ value: T?) -> [Double]? {
  guard let value = value else { return nil }
  return flatten(value)
}

fileprivate func number(_ value: Any?) -> Double { (value as? NSNumber)?.doubleValue ?? .nan }

fileprivate func makeGeom(_ json: [String: Any]) -> Geom {
  let crop: CropInsets? = (json["crop"] as? [String: Any]).map {
    CropInsets(t: n(number($0["t"])), r: n(number($0["r"])), b: n(number($0["b"])), l: n(number($0["l"])))
  }
  return Geom(crop: crop, flipH: (json["flipH"] as? Bool) ?? false, flipV: (json["flipV"] as? Bool) ?? false)
}

fileprivate func locateVectors(named name: String, file: String = #filePath) -> (url: URL?, tried: [String]) {
  var candidates: [URL] = []
  // Tests/<this file> -> ios -> native-export. Independent of the working directory.
  let module = URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent()
  candidates.append(module.appendingPathComponent("test-vectors/\(name)"))
  // Fallback: walk up from the working directory (swift test --package-path keeps the caller's cwd).
  var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
  for _ in 0..<8 {
    candidates.append(dir.appendingPathComponent("test-vectors/\(name)"))
    candidates.append(dir.appendingPathComponent("modules/native-export/test-vectors/\(name)"))
    dir.deleteLastPathComponent()
  }
  return (candidates.first { FileManager.default.fileExists(atPath: $0.path) }, candidates.map { $0.path })
}

// MARK: - Tests

final class PlanV2GeomTests: XCTestCase {
  private func loadVectors() throws -> [String: Any] {
    let found = locateVectors(named: "geom-v2.json")
    guard let url = found.url else {
      XCTFail("geom-v2.json not found; tried:\n" + found.tried.joined(separator: "\n"))
      throw NSError(domain: "PlanV2GeomTests", code: 1)
    }
    let data = try Data(contentsOf: url)
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any], "vector file root")
  }

  func test_PV_parseVectors() throws {
    let root = try loadVectors()
    let vectors = try XCTUnwrap(root["parse"] as? [[String: Any]])
    XCTAssertEqual(vectors.count, 49, "number of parse vectors")

    for vector in vectors {
      let id = vector["id"] as? String ?? "?"
      guard let plan = vector["plan"] as? String, let expect = vector["expect"] as? String else {
        XCTFail("\(id): vector is missing plan or expect")
        continue
      }
      do {
        let parsed = try PlanParser.parse(plan)
        guard expect == "ok" else {
          XCTFail("\(id): expected \(expect) but the plan parsed")
          continue
        }
        let wanted = vector["geoms"] as? [Any] ?? []
        let actual = parsed.video.map { $0.geom }
        XCTAssertEqual(actual.count, wanted.count, "\(id): number of video segments")
        for (index, (want, got)) in zip(wanted, actual).enumerated() {
          let label = "\(id) segment \(index)"
          guard let want = want as? [String: Any] else {
            XCTAssertNil(got, "\(label): geom must be nil")
            continue
          }
          guard let got = got else {
            XCTFail("\(label): geom must be present")
            continue
          }
          XCTAssertEqual(got.flipH, want["flipH"] as? Bool ?? false, "\(label): flipH")
          XCTAssertEqual(got.flipV, want["flipV"] as? Bool ?? false, "\(label): flipV")
          if let crop = want["crop"] as? [String: Any] {
            guard let gotCrop = got.crop else {
              XCTFail("\(label): crop must be present")
              continue
            }
            XCTAssertEqual(Double(gotCrop.t), number(crop["t"]), accuracy: 1e-9, "\(label): crop.t")
            XCTAssertEqual(Double(gotCrop.r), number(crop["r"]), accuracy: 1e-9, "\(label): crop.r")
            XCTAssertEqual(Double(gotCrop.b), number(crop["b"]), accuracy: 1e-9, "\(label): crop.b")
            XCTAssertEqual(Double(gotCrop.l), number(crop["l"]), accuracy: 1e-9, "\(label): crop.l")
          } else {
            XCTAssertNil(got.crop, "\(label): crop must be nil")
          }
        }
      } catch let failure as ExportFailure {
        XCTAssertEqual(failure.code, expect, "\(id): error code (\(failure.message))")
      } catch {
        XCTFail("\(id): unexpected error \(error)")
      }
    }
  }

  func test_GM_layoutVectors() throws {
    let root = try loadVectors()
    let vectors = try XCTUnwrap(root["layout"] as? [[String: Any]])
    XCTAssertEqual(vectors.count, 10, "number of layout vectors")
    let tolerance = (root["tolerance"] as? NSNumber)?.doubleValue ?? 1e-6

    func assertClose(_ got: [Double]?, _ want: [Double], _ label: String) {
      guard let got = got, got.count == want.count else {
        XCTFail("\(label): expected \(want) but got \(String(describing: got))")
        return
      }
      for (index, (g, w)) in zip(got, want).enumerated() {
        XCTAssertEqual(g, w, accuracy: tolerance, "\(label)[\(index)]: expected \(want) got \(got)")
      }
    }

    for vector in vectors {
      let id = vector["id"] as? String ?? "?"
      let cases = vector["cases"] as? [[String: Any]] ?? []
      XCTAssertFalse(cases.isEmpty, "\(id): no cases")
      for (caseIndex, entry) in cases.enumerated() {
        let layout = GeomMath.layout(
          width: n(number(vector["width"])), height: n(number(vector["height"])),
          geom: makeGeom(entry["geom"] as? [String: Any] ?? [:]),
          outWidth: n(number(vector["outWidth"])), outHeight: n(number(vector["outHeight"]))
        )
        let label = "\(id) case \(caseIndex)"
        assertClose(numbers(layout.crop), (vector["crop"] as? [NSNumber] ?? []).map { $0.doubleValue }, "\(label) crop")
        assertClose(numbers(layout.dest), (vector["dest"] as? [NSNumber] ?? []).map { $0.doubleValue }, "\(label) dest")
        for point in entry["points"] as? [[String: Any]] ?? [] {
          let out = (point["out"] as? [NSNumber] ?? []).map { $0.doubleValue }
          guard out.count == 2 else {
            XCTFail("\(label): malformed out point")
            continue
          }
          let pointLabel = "\(label) out \(out)"
          let got = numbers(layout.sourcePoint(x: n(out[0]), y: n(out[1])))
          if let src = point["src"] as? [NSNumber] {
            assertClose(got, src.map { $0.doubleValue }, "\(pointLabel) src")
          } else {
            XCTAssertNil(got, "\(pointLabel): must be outside the destination (nil), got \(String(describing: got))")
          }
        }
      }
    }
  }

  func test_supportedFeatures_exact() throws {
    XCTAssertEqual(PlanParser.supportedFeatures.sorted(), ["geom.crop", "geom.flip"])
    XCTAssertEqual(PlanParser.supportedFeatures.count, 2, "no duplicates and nothing extra")
    let root = try loadVectors()
    XCTAssertEqual((root["supportedFeatures"] as? [String]) ?? [], PlanParser.supportedFeatures.sorted(),
                   "vector file and parser agree")
  }

  func test_clip_preservesGeom() throws {
    let geom = Geom(crop: CropInsets(t: n(0.1), r: n(0.2), b: n(0.3), l: n(0.35)), flipH: true, flipV: false)
    let segment = Segment(uri: "file:///a.mp4", start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2, gain: 1,
                          geom: geom)

    func assertSame(_ got: Geom?, _ label: String) throws {
      let got = try XCTUnwrap(got, "\(label): geom was dropped")
      XCTAssertEqual(got.flipH, true, "\(label): flipH")
      XCTAssertEqual(got.flipV, false, "\(label): flipV")
      let crop = try XCTUnwrap(got.crop, "\(label): crop was dropped")
      XCTAssertEqual(Double(crop.t), 0.1, accuracy: 1e-12, "\(label): t")
      XCTAssertEqual(Double(crop.r), 0.2, accuracy: 1e-12, "\(label): r")
      XCTAssertEqual(Double(crop.b), 0.3, accuracy: 1e-12, "\(label): b")
      XCTAssertEqual(Double(crop.l), 0.35, accuracy: 1e-12, "\(label): l")
    }

    // Shorter duration: end and sourceOut shrink, geom is carried over.
    let shorter = try XCTUnwrap(TimeMap.clip(segment, to: 6))
    XCTAssertEqual(shorter.end, 6)
    XCTAssertEqual(shorter.sourceOut, 2, accuracy: 1e-12)
    try assertSame(shorter.geom, "clipped to 6 s")

    // Longer duration: nothing shrinks, geom is still carried over.
    let unchanged = try XCTUnwrap(TimeMap.clip(segment, to: 60))
    XCTAssertEqual(unchanged.end, 6.5)
    try assertSame(unchanged.geom, "clipped to 60 s")

    // A segment without geom must not acquire one.
    let plain = Segment(uri: "file:///a.mp4", start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2, gain: 1)
    let plainClipped = try XCTUnwrap(TimeMap.clip(plain, to: 6))
    XCTAssertNil(plainClipped.geom, "a segment without geom must stay without geom")
  }
}
