import Foundation
import XCTest
@testable import NativeExportHelpers

// RenderPlan v2 slice 3 (time.freeze): frozen RED suite, SPEC .omc/plans/render-plan-v2-freeze-spec.md sections 3, 4
// and 6.3, as amended by render-plan-v2-freeze-acceptance-amendment.md B.1.
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// The seam is fixed by SPEC 6.3:
//   Segment.freezeAt: Double?                                   defaulted; passed here by label after `gain:`
//   PlanParser.capabilities
//   FreezeMath.timing(segment, duration)                        -> holdStartUs, holdEndUs, sourceUs (Int64), or nil
//   FreezeMath.sourceRange(sourceUs, availableStartUs, availableEndUs)   Int64 in, -> (startUs, endUs), or nil
// The SPEC writes the FreezeMath arguments positionally, so they are unlabeled here. Results are read by member name,
// which a struct and a labelled tuple both satisfy.
// Expected baseline failure: compile errors on Segment.freezeAt and FreezeMath only.
// All vectors are in modules/native-export/test-vectors/freeze-v2.json, shared with the Kotlin and vitest suites. LUT
// placeholders are filled from look-v2.json.

/// Tests/<this file> -> ios -> native-export. Independent of the working directory.
fileprivate func freezeVectorURL(_ name: String, file: String = #filePath) -> URL {
  URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("test-vectors/\(name)")
}

fileprivate func freezeExpand(_ template: String, _ blobs: [String: [String: Any]]) -> String {
  var text = template
  for (name, blob) in blobs {
    for field in ["id", "data"] {
      if let value = blob[field] as? String {
        text = text.replacingOccurrences(of: "{{\(name).\(field)}}", with: value)
      }
    }
  }
  return text
}

final class PlanV2FreezeTests: XCTestCase {
  private func load(_ name: String) throws -> [String: Any] {
    let data = try Data(contentsOf: freezeVectorURL(name))
    return try XCTUnwrap(try JSONSerialization.jsonObject(with: data) as? [String: Any], "\(name) root")
  }

  private func vectors(_ key: String) throws -> [[String: Any]] {
    let root = try load("freeze-v2.json")
    return try XCTUnwrap(root[key] as? [[String: Any]], key)
  }

  // Each vector also prints one FREEZE-VECTOR line, the per-vector record of amendment B.4.
  func test_FV_parseVectors() throws {
    let all = try vectors("parse")
    XCTAssertEqual(all.count, 40, "number of parse vectors")
    let blobs = try XCTUnwrap(try load("look-v2.json")["blobs"] as? [String: [String: Any]], "blobs")

    for vector in all {
      let id = try XCTUnwrap(vector["id"] as? String)
      let expected = try XCTUnwrap(vector["expect"] as? String, id)
      let plan = freezeExpand(try XCTUnwrap(vector["plan"] as? String, id), blobs)
      XCTAssertFalse(plan.contains("{{"), "\(id): unexpanded placeholder")

      var problems: [String] = []
      var actual = "ok"
      do {
        let parsed = try PlanParser.parse(plan)
        if expected != "ok" {
          problems.append("expected \(expected) but the plan parsed")
        } else if let raw = vector["freezeAts"] as? [Any] {
          let wanted: [Double?] = raw.map { ($0 as? NSNumber)?.doubleValue }
          let got: [Double?] = parsed.video.map { $0.freezeAt }
          if got != wanted { problems.append("freezeAt expected \(wanted) got \(got)") }
          if parsed.audio.joined().contains(where: { $0.freezeAt != nil }) {
            problems.append("an audio segment has freezeAt")
          }
          if let looks = vector["looks"] as? [String] {
            let want = looks.map { freezeExpand($0, blobs) }
            if parsed.video.compactMap({ $0.look?.lutId }) != want { problems.append("look was not preserved") }
          }
        } else {
          problems.append("vector has no freezeAts")
        }
      } catch let failure as ExportFailure {
        actual = failure.code
        if failure.code != expected { problems.append("expected \(expected) got \(failure.code) (\(failure.message))") }
      } catch {
        actual = "\(error)"
        problems.append("unexpected error \(error)")
      }
      print("FREEZE-VECTOR \(id) expect=\(expected) actual=\(actual) \(problems.isEmpty ? "AGREE" : "DISAGREE")")
      XCTAssertTrue(problems.isEmpty, "\(id): \(problems.joined(separator: "; "))")
    }
  }

  func test_FT_timingVectors() throws {
    let all = try vectors("timing")
    XCTAssertEqual(all.count, 8, "number of timing vectors")

    for vector in all {
      let id = try XCTUnwrap(vector["id"] as? String)
      func value(_ key: String) throws -> Double {
        try XCTUnwrap(vector[key] as? NSNumber, "\(id): \(key)").doubleValue
      }
      let start = try value("start")
      let end = try value("end")
      let sourceIn = try value("sourceIn")
      let sourceOut = try value("sourceOut")
      let speed = try value("speed")
      let at = try value("at")
      let duration = try value("duration")
      let segment = Segment(uri: "file:///a.mp4", start: start, end: end, sourceIn: sourceIn, sourceOut: sourceOut,
                            speed: speed, gain: 1, freezeAt: at)
      let got = FreezeMath.timing(segment, duration)

      if vector["expect"] is NSNull {
        XCTAssertNil(got, "\(id): nothing is held")
        continue
      }
      let want = try XCTUnwrap(vector["expect"] as? [String: NSNumber], "\(id): expect")
      let holdStartUs = try XCTUnwrap(want["holdStartUs"]).int64Value
      let holdEndUs = try XCTUnwrap(want["holdEndUs"]).int64Value
      let sourceUs = try XCTUnwrap(want["sourceUs"]).int64Value
      guard let timing = got else {
        XCTFail("\(id): expected a hold, got nil")
        continue
      }
      XCTAssertEqual(timing.holdStartUs, holdStartUs, "\(id): holdStartUs")
      XCTAssertEqual(timing.holdEndUs, holdEndUs, "\(id): holdEndUs")
      XCTAssertEqual(timing.sourceUs, sourceUs, "\(id): sourceUs")
    }
  }

  func test_FS_sourceRangeVectors() throws {
    let all = try vectors("sourceRange")
    XCTAssertEqual(all.count, 7, "number of source-range vectors")

    for vector in all {
      let id = try XCTUnwrap(vector["id"] as? String)
      // Microseconds are strings in the file so that Int64.max survives every JSON reader.
      func value(_ object: [String: Any], _ key: String) throws -> Int64 {
        try XCTUnwrap((object[key] as? String).flatMap { Int64($0) }, "\(id): \(key)")
      }
      let sourceUs = try value(vector, "sourceUs")
      let availableStartUs = try value(vector, "availableStartUs")
      let availableEndUs = try value(vector, "availableEndUs")
      let got = FreezeMath.sourceRange(sourceUs, availableStartUs, availableEndUs)

      if vector["expect"] is NSNull {
        XCTAssertNil(got, "\(id): nothing was on screen")
        continue
      }
      let want = try XCTUnwrap(vector["expect"] as? [String: Any], "\(id): expect")
      let startUs = try value(want, "startUs")
      let endUs = try value(want, "endUs")
      guard let range = got else {
        XCTFail("\(id): expected a range, got nil")
        continue
      }
      XCTAssertEqual(range.startUs, startUs, "\(id): startUs")
      XCTAssertEqual(range.endUs, endUs, "\(id): endUs")
    }
  }

  func test_capabilities_freeze() throws {
    let eight = ["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"]
    XCTAssertEqual(PlanParser.capabilities.sorted(), (eight + ["audio.pan"]).sorted())
    XCTAssertEqual(PlanParser.capabilities.count, 20, "no duplicates and nothing extra")
    XCTAssertEqual(try load("freeze-v2.json")["capabilities"] as? [String], eight, "vector file")
    XCTAssertEqual(PlanParser.supportedFeatures.count, 2, "the geometry list does not grow")
  }

  func test_clip_preservesFreeze() throws {
    let segment = Segment(uri: "file:///a.mp4", start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2, gain: 1,
                          freezeAt: 5.5)

    // Shorter duration: end and sourceOut shrink, the freeze is carried over.
    let shorter = try XCTUnwrap(TimeMap.clip(segment, to: 6))
    XCTAssertEqual(shorter.end, 6)
    XCTAssertEqual(shorter.sourceOut, 2, accuracy: 1e-12)
    XCTAssertEqual(shorter.freezeAt, 5.5, "clipped to 6 s: freeze was dropped")

    // Longer duration: nothing shrinks, the freeze is still carried over.
    let unchanged = try XCTUnwrap(TimeMap.clip(segment, to: 60))
    XCTAssertEqual(unchanged.end, 6.5)
    XCTAssertEqual(unchanged.freezeAt, 5.5, "clipped to 60 s: freeze was dropped")

    // A segment without a freeze must not acquire one.
    let plain = Segment(uri: "file:///a.mp4", start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2, gain: 1)
    XCTAssertNil(plain.freezeAt, "freezeAt defaults to nil")
    let plainClipped = try XCTUnwrap(TimeMap.clip(plain, to: 6))
    XCTAssertNil(plainClipped.freezeAt, "a segment without a freeze must stay without one")
  }
}
