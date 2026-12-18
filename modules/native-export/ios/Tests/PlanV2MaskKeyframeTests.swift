import Foundation
import XCTest
@testable import NativeExportHelpers

// key.mask (keyframed position / size / rotation of clip masks): frozen RED suite,
// SPEC R3 / S6 `key.mask` sections 3, 4, 6, 7, 8 and 10.3. Test-author file written from the SPEC only.
// Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 7:
//   MaskKeyframe(t:x:y:width:height:rotation:ease:) (Equatable),
//   SegmentMask(shape:x:y:width:height:feather:inverted:rotation:keyframes:) (rotation / keyframes default nil),
//   MaskMath.keyFeature / .maxKeyframes / .usesKey(_:) / .state(_:at:) / .uniforms(_:at:aspect:) /
//   .coverage(_:x:y:) / .alpha(_:x:y:at:aspect:), PlanParser.capabilities (17 names), TimeMap.clip(_:to:).
// Expected baseline failure: compile errors on MaskKeyframe / SegmentMask.rotation / the new MaskMath members.
// Vectors: modules/native-export/test-vectors/mask-keyframe-v1.json (scripts/gen-mask-keyframe-vectors.mjs).

// MARK: - Vector file

fileprivate struct KMKey: Decodable {
  let t, x, y, width, height, rotation: Double
  let ease: String
}

fileprivate struct KMMask: Decodable {
  let shape: String
  let x, y, width, height, feather: Double
  let inverted: Bool
  let rotation: Double?
  let keyframes: [KMKey]?
}

fileprivate struct KMStateValues: Decodable {
  let x, y, width, height, rotation: Double
}

fileprivate struct KMState: Decodable {
  let id: String
  let mask: KMMask
  let t: Double
  let out: KMStateValues
  let exact: Bool
}

fileprivate struct KMUniformValues: Decodable {
  let cx, cy, hw, hh, feather, rc, rx, ry: Double
  let ellipse, inverted: Bool
}

fileprivate struct KMUniforms: Decodable {
  let id: String
  let mask: KMMask
  let t, aspect: Double
  let uniforms: KMUniformValues
}

fileprivate struct KMCoverage: Decodable {
  let id: String
  let group: String
  let mask: KMMask
  let t, aspect, u, v, out: Double
}

fileprivate struct KMCombined: Decodable {
  let id: String
  let masks: [KMMask]
  let t, aspect, u, v, out: Double
}

fileprivate struct KMValidPlan: Decodable {
  let id: String
  let json: String
  let expected: [[[KMMask]?]]
}

fileprivate struct KMPlanText: Decodable {
  let id: String
  let json: String
}

fileprivate struct KMInvalidPlan: Decodable {
  let id: String
  let group: String
  let code: String
  let json: String
}

fileprivate struct KMVectors: Decodable {
  struct Limits: Decodable {
    let maxKeyframes: Int
  }
  struct Plans: Decodable {
    let valid: [KMValidPlan]
    let invalid: [KMInvalidPlan]
    let v1Invalid: [KMPlanText]
    let v1Ignored: [KMPlanText]
  }
  let capabilities: [String]
  let limits: Limits
  let states: [KMState]
  let uniforms: [KMUniforms]
  let coverage: [KMCoverage]
  let combined: [KMCombined]
  let plans: Plans
}

/// mask-v2.json (frozen BASE vectors), only the uniforms of the 7-member masks.
fileprivate struct KMBaseFile: Decodable {
  struct Values: Decodable {
    let cx, cy, hw, hh, feather: Double
    let ellipse, inverted: Bool
  }
  struct Entry: Decodable {
    let id: String
    let mask: KMMask
    let uniforms: Values
  }
  let uniforms: [Entry]
}

/// Tests/<this file> -> ios -> native-export. Independent of the working directory.
fileprivate func keyframeVectorURL(_ name: String, file: String = #filePath) -> URL {
  URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("test-vectors/\(name)")
}

fileprivate let seventeenCapabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask", "key.opacity",
  "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
]

fileprivate let requiredValidKeyframePlans = [
  "rot_only", "rot_zero", "rot_neg_zero", "rot_bounds", "kf_single", "kf_four_eases", "kf_256", "kf_with_base_rotation", "kf_exponent",
  "kf_neg_zero", "kf_key_order_any", "dup_keyframes_last_wins", "dup_inner_last_wins", "mixed_static_and_animated",
  "kf_outside_segment", "kf_with_freeze", "overlay_layer_kf"
]

fileprivate let requiredInvalidKeyframePlans: [String: [String]] = [
  "rotation": ["rot_null", "rot_string", "rot_bool", "rot_array", "rot_above", "rot_below", "rot_nonfinite"],
  "keyframes-shape": ["kf_null", "kf_object", "kf_empty", "kf_257", "kf_entry_null", "kf_entry_array", "kf_entry_number"],
  "keyframe-keys": ["kf_missing_t", "kf_missing_x", "kf_missing_rotation", "kf_missing_ease", "kf_extra_id", "kf_segment_key_shape"],
  "keyframe-values": [
    "kf_t_negative", "kf_t_above", "kf_t_string", "kf_t_bool", "kf_t_nonfinite", "kf_x_below", "kf_x_above", "kf_y_string",
    "kf_width_above", "kf_height_bool", "kf_rot_above", "kf_rot_below", "kf_ease_bezier", "kf_ease_case", "kf_ease_number",
    "kf_ease_empty"
  ],
  "order": ["kf_t_equal", "kf_t_descending"],
  "keys": ["mask_extra_angle"],
  "requires": [
    "req_missing_for_rotation", "req_missing_for_keyframes", "req_extra_key_mask", "req_key_mask_without_fx_mask", "req_key_mask_no_masks"
  ],
  "dup": ["dup_keyframes_last_invalid", "dup_rotation_last_invalid"],
  "version": ["req_unknown_feature"]
]

// MARK: - Tests

final class PlanV2MaskKeyframeTests: XCTestCase {
  private func loadVectors() throws -> KMVectors {
    let url = keyframeVectorURL("mask-keyframe-v1.json")
    guard FileManager.default.fileExists(atPath: url.path) else {
      XCTFail("mask-keyframe-v1.json not found (node scripts/gen-mask-keyframe-vectors.mjs): \(url.path)")
      throw NSError(domain: "PlanV2MaskKeyframeTests", code: 1)
    }
    return try JSONDecoder().decode(KMVectors.self, from: Data(contentsOf: url))
  }

  private func segmentMask(_ mask: KMMask, _ id: String) throws -> SegmentMask {
    let shape = try XCTUnwrap(MaskShape(rawValue: mask.shape), "\(id): \(mask.shape) is not a MaskShape")
    let keys = mask.keyframes?.map {
      MaskKeyframe(t: $0.t, x: $0.x, y: $0.y, width: $0.width, height: $0.height, rotation: $0.rotation, ease: $0.ease)
    }
    return SegmentMask(shape: shape, x: mask.x, y: mask.y, width: mask.width, height: mask.height, feather: mask.feather,
                       inverted: mask.inverted, rotation: mask.rotation, keyframes: keys)
  }

  private func segmentMasks(_ masks: [KMMask], _ id: String) throws -> [SegmentMask] {
    try masks.map { try segmentMask($0, id) }
  }

  private func key(_ t: Double, _ x: Double, _ y: Double, _ width: Double, _ height: Double, _ rotation: Double = 0,
                   _ ease: String = "linear") -> MaskKeyframe {
    MaskKeyframe(t: t, x: x, y: y, width: width, height: height, rotation: rotation, ease: ease)
  }

  /// The base mask of the plan vectors: rectangle 10/20/30/40, feather 0.
  private func baseMask(rotation: Double? = nil, keyframes: [MaskKeyframe]? = nil) -> SegmentMask {
    SegmentMask(shape: .rectangle, x: 10, y: 20, width: 30, height: 40, feather: 0, inverted: false,
                rotation: rotation, keyframes: keyframes)
  }

  private func layers(of plan: RenderPlan) -> [[Segment]] { [plan.video] + plan.overlays }

  private func parseValid(_ vectors: KMVectors, _ id: String) throws -> RenderPlan {
    let entry = try XCTUnwrap(vectors.plans.valid.first { $0.id == id }, "valid plan \(id)")
    do {
      return try PlanParser.parse(entry.json)
    } catch let failure as ExportFailure {
      XCTFail("\(id): expected ok but got \(failure.code) (\(failure.message))")
      throw failure
    }
  }

  private func firstMasks(_ vectors: KMVectors, _ id: String) throws -> [SegmentMask] {
    try XCTUnwrap(try parseValid(vectors, id).video.first?.masks, "\(id): masks on layer 0 segment 0")
  }

  private func assertRejected(id: String, json: String, code: String) {
    do {
      _ = try PlanParser.parse(json)
      XCTFail("\(id): expected \(code) but the plan parsed")
    } catch let failure as ExportFailure {
      XCTAssertEqual(failure.code, code, "\(id): error code (\(failure.message))")
    } catch {
      XCTFail("\(id): unexpected error \(error)")
    }
  }

  func testKM01_capabilitiesAreSeventeenAscendingAndMatchTheVectors() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(vectors.capabilities, seventeenCapabilities)
    XCTAssertEqual(PlanParser.capabilities, (vectors.capabilities + ["audio.pan"]).sorted())
    XCTAssertEqual(PlanParser.capabilities.count, 20)
    XCTAssertEqual(PlanParser.capabilities, PlanParser.capabilities.sorted())
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "key.mask"), 11)
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "key.opacity"), 12)
  }

  func testKM02_featureNameAndLimit() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(MaskMath.keyFeature, "key.mask")
    XCTAssertEqual(MaskMath.maxKeyframes, 256)
    XCTAssertEqual(vectors.limits.maxKeyframes, MaskMath.maxKeyframes)
    XCTAssertTrue(PlanParser.capabilities.contains(MaskMath.keyFeature))
  }

  func testKM03_statesMatchEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.states.count, 16)
    XCTAssertTrue(vectors.states.contains { $0.exact } && vectors.states.contains { !$0.exact })
    for entry in vectors.states {
      let got = MaskMath.state(try segmentMask(entry.mask, entry.id), at: entry.t)
      for (name, value, want) in [("x", got.x, entry.out.x), ("y", got.y, entry.out.y), ("width", got.width, entry.out.width),
                                  ("height", got.height, entry.out.height), ("rotation", got.rotation, entry.out.rotation)] {
        if entry.exact {
          XCTAssertTrue(value == want, "\(entry.id) \(name): got \(value), want exactly \(want)")
        } else {
          XCTAssertEqual(value, want, accuracy: 1e-12, "\(entry.id) \(name)")
        }
      }
    }
  }

  func testKM04_uniformsMatchEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertFalse(vectors.uniforms.isEmpty)
    for entry in vectors.uniforms {
      let got = MaskMath.uniforms(try segmentMask(entry.mask, entry.id), at: entry.t, aspect: entry.aspect)
      let want = entry.uniforms
      for (name, value, expected) in [("cx", got.cx, want.cx), ("cy", got.cy, want.cy), ("hw", got.hw, want.hw), ("hh", got.hh, want.hh),
                                      ("feather", got.feather, want.feather), ("rc", got.rc, want.rc), ("rx", got.rx, want.rx),
                                      ("ry", got.ry, want.ry)] {
        XCTAssertEqual(value, expected, accuracy: 1e-12, "\(entry.id) \(name)")
      }
      XCTAssertEqual(got.ellipse, want.ellipse, "\(entry.id) ellipse")
      XCTAssertEqual(got.inverted, want.inverted, "\(entry.id) inverted")
    }
  }

  func testKM05_coverageMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.coverage.count, 60)
    XCTAssertEqual(Set(vectors.coverage.map(\.group)), ["anchor", "grid", "ramp", "exact", "static-equal"])
    for entry in vectors.coverage {
      let uniforms = MaskMath.uniforms(try segmentMask(entry.mask, entry.id), at: entry.t, aspect: entry.aspect)
      let got = MaskMath.coverage(uniforms, x: entry.u, y: entry.v)
      if entry.group == "exact" {
        XCTAssertTrue(got == entry.out, "\(entry.id): got \(got), want exactly \(entry.out)")
      } else {
        XCTAssertEqual(got, entry.out, accuracy: 1e-9, entry.id)
      }
    }
  }

  func testKM06_staticMasksAreBitEqualToTheExistingCoverage() throws {
    let vectors = try loadVectors()
    let entries = vectors.coverage.filter { $0.group == "static-equal" }
    XCTAssertFalse(entries.isEmpty)
    for entry in entries {
      let mask = try segmentMask(entry.mask, entry.id)
      XCTAssertNil(mask.rotation, entry.id)
      XCTAssertNil(mask.keyframes, entry.id)
      XCTAssertFalse(MaskMath.usesKey(mask), entry.id)
      let rotated = MaskMath.coverage(MaskMath.uniforms(mask, at: entry.t, aspect: entry.aspect), x: entry.u, y: entry.v)
      let existing = MaskMath.coverage(MaskMath.uniforms(mask), x: entry.u, y: entry.v)
      XCTAssertTrue(rotated == existing, "\(entry.id): \(rotated) != \(existing)")
    }
    XCTAssertTrue(MaskMath.usesKey(baseMask(rotation: 0)), "rotation 0 is still a member")
    XCTAssertTrue(MaskMath.usesKey(baseMask(keyframes: [key(1, 0, 0, 20, 20)])))
  }

  func testKM07_combinedAlphaMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertTrue(vectors.combined.contains { $0.masks.isEmpty })
    for entry in vectors.combined {
      let got = MaskMath.alpha(try segmentMasks(entry.masks, entry.id), x: entry.u, y: entry.v, at: entry.t, aspect: entry.aspect)
      XCTAssertEqual(got, entry.out, accuracy: 1e-9, entry.id)
    }
    XCTAssertEqual(MaskMath.alpha([], x: 0.5, y: 0.5, at: 0, aspect: 1), 1)
  }

  func testKM08_everyValidPlanParsesWithTheExpectedMasks() throws {
    let vectors = try loadVectors()
    let ids = Set(vectors.plans.valid.map(\.id))
    XCTAssertTrue(Set(requiredValidKeyframePlans).isSubset(of: ids), "missing: \(Set(requiredValidKeyframePlans).subtracting(ids))")
    for entry in vectors.plans.valid {
      do {
        let plan = try PlanParser.parse(entry.json)
        let video = layers(of: plan)
        XCTAssertEqual(video.count, entry.expected.count, "\(entry.id): layers")
        for (layer, expectedLayer) in zip(video, entry.expected) {
          XCTAssertEqual(layer.count, expectedLayer.count, "\(entry.id): segments")
          for (segment, expected) in zip(layer, expectedLayer) {
            XCTAssertEqual(segment.masks, try expected.map { try segmentMasks($0, entry.id) }, "\(entry.id): masks")
          }
        }
      } catch let failure as ExportFailure {
        XCTFail("\(entry.id): expected ok but got \(failure.code) (\(failure.message))")
      }
    }
    let zero = try XCTUnwrap(try firstMasks(vectors, "rot_zero").first?.rotation, "rot_zero keeps rotation 0, not nil")
    XCTAssertEqual(zero, 0)
    let negativeZero = try XCTUnwrap(try firstMasks(vectors, "rot_neg_zero").first?.rotation, "rot_neg_zero")
    XCTAssertTrue(negativeZero == 0 && negativeZero.sign == .plus, "-0 reads as +0")
    let key = try XCTUnwrap(try firstMasks(vectors, "kf_neg_zero").first?.keyframes?.first, "kf_neg_zero")
    for (name, value) in [("t", key.t), ("x", key.x), ("y", key.y), ("width", key.width), ("height", key.height), ("rotation", key.rotation)] {
      XCTAssertTrue(value == 0 && value.sign == .plus, "kf_neg_zero \(name): -0 reads as +0")
    }
    XCTAssertEqual(try firstMasks(vectors, "kf_256").first?.keyframes?.count, 256)
  }

  func testKM09_everyInvalidPlanFailsWithTheVectorCode() throws {
    let vectors = try loadVectors()
    for (group, ids) in requiredInvalidKeyframePlans {
      let present = Set(vectors.plans.invalid.filter { $0.group == group }.map(\.id))
      XCTAssertTrue(Set(ids).isSubset(of: present), "\(group): missing \(Set(ids).subtracting(present))")
    }
    for entry in vectors.plans.invalid {
      XCTAssertEqual(entry.code, entry.group == "version" ? "E_PLAN_VERSION" : "E_PLAN_INVALID", "\(entry.id): code")
      assertRejected(id: entry.id, json: entry.json, code: entry.code)
    }
  }

  func testKM10_requiresMustMatchExactly() throws {
    let vectors = try loadVectors()
    let entries = vectors.plans.invalid.filter { $0.group == "requires" }
    XCTAssertGreaterThanOrEqual(entries.count, 5)
    for entry in entries { assertRejected(id: entry.id, json: entry.json, code: "E_PLAN_INVALID") }
  }

  func testKM11_v1RejectsMaskMotionAndIgnoresTheRest() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.plans.v1Invalid.count, 4)
    XCTAssertGreaterThanOrEqual(vectors.plans.v1Ignored.count, 4)
    for entry in vectors.plans.v1Invalid { assertRejected(id: entry.id, json: entry.json, code: "E_PLAN_INVALID") }
    for entry in vectors.plans.v1Ignored {
      do {
        let plan = try PlanParser.parse(entry.json)
        XCTAssertFalse(plan.video.isEmpty, entry.id)
        for segment in layers(of: plan).flatMap({ $0 }) { XCTAssertNil(segment.masks, "\(entry.id): video") }
        for segment in plan.audio.flatMap({ $0 }) { XCTAssertNil(segment.masks, "\(entry.id): audio") }
      } catch let failure as ExportFailure {
        XCTFail("\(entry.id): expected ok but got \(failure.code) (\(failure.message))")
      }
    }
  }

  func testKM12_lastDuplicateWinsAndMemberOrderAndExponentsAreFree() throws {
    let vectors = try loadVectors()
    let first = key(1, 0, 0, 20, 20)
    let second = key(3, 80, 40, 40, 60, 90, "ease-in")
    XCTAssertEqual(try firstMasks(vectors, "dup_keyframes_last_wins"), [baseMask(keyframes: [first, second])])
    XCTAssertEqual(try firstMasks(vectors, "dup_rotation_last_wins"), [baseMask(rotation: 15)])
    XCTAssertEqual(try firstMasks(vectors, "dup_inner_last_wins"), [baseMask(keyframes: [key(2, 11, 12, 13, 14, 16, "ease-out")])])
    XCTAssertEqual(try firstMasks(vectors, "kf_key_order_any"), [baseMask(rotation: 15, keyframes: [first, second])])
    XCTAssertEqual(try firstMasks(vectors, "kf_exponent"), [baseMask(keyframes: [key(1, 25, 10, 50, 50, 5)])])
    for id in ["dup_keyframes_last_invalid", "dup_rotation_last_invalid"] {
      let entry = try XCTUnwrap(vectors.plans.invalid.first { $0.id == id }, id)
      assertRejected(id: id, json: entry.json, code: "E_PLAN_INVALID")
    }
  }

  func testKM13_timeMapClipKeepsRotationAndKeyframes() throws {
    let masks = [baseMask(rotation: -30), baseMask(keyframes: [key(1, 0, 0, 20, 20), key(3, 80, 40, 40, 60, 90, "ease-in")])]
    var segment = Segment(uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1)
    segment.masks = masks
    let shortened = try XCTUnwrap(TimeMap.clip(segment, to: 2))
    XCTAssertEqual(shortened.end, 2)
    XCTAssertEqual(shortened.masks, masks)
    XCTAssertEqual(shortened.masks?.first?.rotation, -30)
    XCTAssertEqual(shortened.masks?.last?.keyframes?.map(\.t), [1, 3], "keys after the new end stay")

    let parsed = try XCTUnwrap(try parseValid(try loadVectors(), "mixed_static_and_animated").video.first)
    let parsedMasks = try XCTUnwrap(parsed.masks)
    XCTAssertEqual(try XCTUnwrap(TimeMap.clip(parsed, to: 2)).masks, parsedMasks)
  }

  /// N1: the 7-member path is unchanged.
  func testKM14_sevenMemberMasksKeepTheBaseUniforms() throws {
    let url = keyframeVectorURL("mask-v2.json")
    let base = try JSONDecoder().decode(KMBaseFile.self, from: Data(contentsOf: url))
    XCTAssertGreaterThanOrEqual(base.uniforms.count, 12)
    for entry in base.uniforms {
      let mask = try segmentMask(entry.mask, entry.id)
      XCTAssertFalse(MaskMath.usesKey(mask), entry.id)
      let got = MaskMath.uniforms(mask)
      XCTAssertEqual(got.cx, entry.uniforms.cx, accuracy: 1e-12, "\(entry.id) cx")
      XCTAssertEqual(got.cy, entry.uniforms.cy, accuracy: 1e-12, "\(entry.id) cy")
      XCTAssertEqual(got.hw, entry.uniforms.hw, accuracy: 1e-12, "\(entry.id) hw")
      XCTAssertEqual(got.hh, entry.uniforms.hh, accuracy: 1e-12, "\(entry.id) hh")
      XCTAssertEqual(got.feather, entry.uniforms.feather, accuracy: 1e-12, "\(entry.id) feather")
      XCTAssertEqual(got.ellipse, entry.uniforms.ellipse, "\(entry.id) ellipse")
      XCTAssertEqual(got.inverted, entry.uniforms.inverted, "\(entry.id) inverted")
    }
    let a = SegmentMask(shape: .rectangle, x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false)
    let u = MaskMath.uniforms(a)
    XCTAssertEqual([u.cx, u.cy, u.hw, u.hh, u.feather], [0.5, 0.5, 0.25, 0.25, 0.2])
    XCTAssertFalse(MaskMath.usesKey(a))
  }
}
