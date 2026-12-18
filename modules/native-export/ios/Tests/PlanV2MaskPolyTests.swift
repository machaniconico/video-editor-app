import CoreImage
import Foundation
import XCTest
@testable import NativeExportHelpers

// fx.mask.poly (custom polygon clip masks): frozen RED suite, SPEC R3 / S6 `fx.mask.poly` sections 2, 3, 4, 6, 8 and 9.3.
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 6.2:
//   MaskPoint(x:y:) (Equatable), PolyMask(points:feather:inverted:) (Equatable),
//   MaskPolyMath.feature / .minPoints / .maxPoints / .maxSegmentPoints / .Uniforms(points, band, aspect, inverted) /
//   .uniforms(_:aspect:) / .coverage(_:x:y:) / .alpha(_:x:y:aspect:), MaskPolyKernel.masked(_:masks:rect:),
//   Segment.polyMasks, PlanParser.capabilities (18 names).
// Expected baseline failure: compile errors on MaskPoint / PolyMask / MaskPolyMath / MaskPolyKernel / Segment.polyMasks.
// Vectors: modules/native-export/test-vectors/mask-poly-v1.json (scripts/gen-mask-poly-vectors.mjs).

// MARK: - Vector file

fileprivate struct MPKey: Decodable {
  let t, x, y, width, height, rotation: Double
  let ease: String
}

/// Either a box mask (rectangle / ellipse) or a custom mask; the members of the other kind are absent.
fileprivate struct MPMask: Decodable {
  let shape: String
  let feather: Double
  let inverted: Bool
  let points: [[Double]]?
  let x, y, width, height, rotation: Double?
  let keyframes: [MPKey]?
}

fileprivate struct MPUniformValues: Decodable {
  let points: [[Double]]
  let band: Double
  let inverted: Bool
}

fileprivate struct MPUniforms: Decodable {
  let id: String
  let mask: MPMask
  let aspect: Double
  let uniforms: MPUniformValues
}

fileprivate struct MPCoverage: Decodable {
  let id: String
  let group: String
  let mask: MPMask
  let aspect, u, v, out: Double
}

fileprivate struct MPCombined: Decodable {
  let id: String
  let masks: [MPMask]
  let t, aspect, u, v, out: Double
}

fileprivate struct MPExpected: Decodable {
  let masks: [MPMask]?
  let polyMasks: [MPMask]?
}

fileprivate struct MPValidPlan: Decodable {
  let id: String
  let json: String
  let expected: [[MPExpected]]
}

fileprivate struct MPPlanText: Decodable {
  let id: String
  let json: String
}

fileprivate struct MPInvalidPlan: Decodable {
  let id: String
  let group: String
  let code: String
  let json: String
}

fileprivate struct MPRaster: Decodable {
  let id: String
  let group: String
  let canvas: [Int]
  let rect: [Int]
  let source: [Double]
  let masks: [MPMask]
  let alpha: [Double]
  let gpu: [Bool]
}

fileprivate struct MPVectors: Decodable {
  struct Limits: Decodable {
    let minPoints, maxPoints, maxSegmentPoints, maxMasks: Int
  }
  struct Plans: Decodable {
    let valid: [MPValidPlan]
    let invalid: [MPInvalidPlan]
    let v1Invalid: [MPPlanText]
    let v1Ignored: [MPPlanText]
  }
  let feature: String
  let capabilities: [String]
  let limits: Limits
  let uniforms: [MPUniforms]
  let coverage: [MPCoverage]
  let combined: [MPCombined]
  let plans: Plans
  let raster: [MPRaster]
}

/// Tests/<this file> -> ios -> native-export. Independent of the working directory.
fileprivate func polyVectorURL(_ name: String, file: String = #filePath) -> URL {
  URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("test-vectors/\(name)")
}

fileprivate let eighteenCapabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip", "key.mask",
  "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade", "trans.motion"
]

fileprivate let requiredValidPolyPlans = [
  "poly_min3", "poly_max16", "poly_total32", "poly_bounds_0_100", "poly_neg_zero", "poly_exponent", "poly_key_order_any",
  "poly_duplicate_points", "poly_collinear", "poly_self_intersecting", "dup_points_last_wins", "mixed_box_and_poly",
  "poly_with_key_mask", "overlay_layer_poly", "poly_with_look_freeze", "poly_eight_masks"
]

fileprivate let requiredInvalidPolyPlans: [String: [String]] = [
  "keys": [
    "poly_extra_x", "poly_extra_width", "poly_extra_rotation", "poly_extra_keyframes", "poly_extra_id", "poly_missing_points",
    "poly_missing_feather", "rect_with_points"
  ],
  "points-shape": ["points_null", "points_object", "points_string", "points_empty", "points_two", "points_17"],
  "point": [
    "point_null", "point_object", "point_len1", "point_len3", "point_string", "point_bool", "point_nested", "point_below",
    "point_above", "point_nonfinite"
  ],
  "total": ["total_33"],
  "requires": ["req_missing_poly", "req_extra_poly", "req_poly_without_fx_mask", "req_poly_no_masks"],
  "dup": ["dup_points_last_invalid", "dup_shape_last_custom_with_box_keys"],
  "placement": ["audio_segment_poly"],
  "version": ["req_unknown_fx_mask_poly2", "req_unknown_fx_mask_custom"]
]

// MARK: - Image helpers

fileprivate let polyContext = CIContext(options: [.workingColorSpace: NSNull()])

/// A single-colour RGBA8 image of `width` x `height` at `origin` (Core Image coordinates), colour space nil. The bytes are premultiplied.
fileprivate func polySolidImage(_ rgba: [Int], width: Int, height: Int, origin: CGPoint) -> CIImage {
  var data = [UInt8]()
  data.reserveCapacity(width * height * 4)
  for _ in 0..<(width * height) { data += rgba.map { UInt8($0) } }
  return CIImage(bitmapData: Data(data), bytesPerRow: width * 4, size: CGSize(width: width, height: height), format: .RGBA8, colorSpace: nil)
    .transformed(by: CGAffineTransform(translationX: origin.x, y: origin.y))
}

fileprivate func polyRenderRGBA(_ image: CIImage, _ bounds: CGRect) -> [UInt8] {
  let width = Int(bounds.width)
  let height = Int(bounds.height)
  var buffer = [UInt8](repeating: 0, count: width * height * 4)
  polyContext.render(image, toBitmap: &buffer, rowBytes: width * 4, bounds: bounds, format: .RGBA8, colorSpace: nil)
  return buffer
}

/// True when buffer row 0 is the top of the rendered bounds (highest Core Image y). Measured with a two-row image.
fileprivate func polyRowZeroIsTop() -> Bool {
  let data: [UInt8] = [255, 0, 0, 255, 0, 0, 255, 255]
  let image = CIImage(bitmapData: Data(data), bytesPerRow: 4, size: CGSize(width: 1, height: 2), format: .RGBA8, colorSpace: nil)
  let buffer = polyRenderRGBA(image, CGRect(x: 0, y: 0, width: 1, height: 2))
  return buffer[0] == 255 && buffer[2] == 0
}

/// Core Image rectangle of a top-left canvas rectangle.
fileprivate func polyCIRect(_ rect: [Int], canvasHeight: Int) -> CGRect {
  CGRect(x: rect[0], y: canvasHeight - rect[1] - rect[3], width: rect[2], height: rect[3])
}

// MARK: - Tests

final class PlanV2MaskPolyTests: XCTestCase {
  private func loadVectors() throws -> MPVectors {
    let url = polyVectorURL("mask-poly-v1.json")
    guard FileManager.default.fileExists(atPath: url.path) else {
      XCTFail("mask-poly-v1.json not found (node scripts/gen-mask-poly-vectors.mjs): \(url.path)")
      throw NSError(domain: "PlanV2MaskPolyTests", code: 1)
    }
    return try JSONDecoder().decode(MPVectors.self, from: Data(contentsOf: url))
  }

  private func polyMask(_ mask: MPMask, _ id: String) throws -> PolyMask {
    XCTAssertEqual(mask.shape, "custom", id)
    let pairs = try XCTUnwrap(mask.points, "\(id): points")
    return PolyMask(points: pairs.map { MaskPoint(x: $0[0], y: $0[1]) }, feather: mask.feather, inverted: mask.inverted)
  }

  private func boxMask(_ mask: MPMask, _ id: String) throws -> SegmentMask {
    let shape = try XCTUnwrap(MaskShape(rawValue: mask.shape), "\(id): \(mask.shape) is not a MaskShape")
    let keys = mask.keyframes?.map {
      MaskKeyframe(t: $0.t, x: $0.x, y: $0.y, width: $0.width, height: $0.height, rotation: $0.rotation, ease: $0.ease)
    }
    return SegmentMask(shape: shape, x: try XCTUnwrap(mask.x, id), y: try XCTUnwrap(mask.y, id),
                       width: try XCTUnwrap(mask.width, id), height: try XCTUnwrap(mask.height, id), feather: mask.feather,
                       inverted: mask.inverted, rotation: mask.rotation, keyframes: keys)
  }

  private func triangle(feather: Double = 0, inverted: Bool = false) -> PolyMask {
    PolyMask(points: [MaskPoint(x: 50, y: 10), MaskPoint(x: 90, y: 85), MaskPoint(x: 10, y: 85)], feather: feather, inverted: inverted)
  }

  private func layers(of plan: RenderPlan) -> [[Segment]] { [plan.video] + plan.overlays }

  private func parseValid(_ vectors: MPVectors, _ id: String) throws -> RenderPlan {
    let entry = try XCTUnwrap(vectors.plans.valid.first { $0.id == id }, "valid plan \(id)")
    do {
      return try PlanParser.parse(entry.json)
    } catch let failure as ExportFailure {
      XCTFail("\(id): expected ok but got \(failure.code) (\(failure.message))")
      throw failure
    }
  }

  private func firstPolys(_ vectors: MPVectors, _ id: String) throws -> [PolyMask] {
    try XCTUnwrap(try parseValid(vectors, id).video.first?.polyMasks, "\(id): polyMasks on layer 0 segment 0")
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

  func testMP01_capabilitiesAreEighteenAscendingAndMatchTheVectors() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(vectors.capabilities, eighteenCapabilities)
    XCTAssertEqual(PlanParser.capabilities, (vectors.capabilities + ["audio.pan"]).sorted())
    XCTAssertEqual(PlanParser.capabilities.count, 20)
    XCTAssertEqual(PlanParser.capabilities, PlanParser.capabilities.sorted())
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "fx.mask"), 7)
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "fx.mask.poly"), 8)
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "geom.crop"), 9)
  }

  func testMP02_featureNameAndLimits() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(MaskPolyMath.feature, "fx.mask.poly")
    XCTAssertEqual(MaskPolyMath.feature, vectors.feature)
    XCTAssertEqual(MaskPolyMath.minPoints, 3)
    XCTAssertEqual(MaskPolyMath.maxPoints, 16)
    XCTAssertEqual(MaskPolyMath.maxSegmentPoints, 32)
    XCTAssertEqual(vectors.limits.minPoints, MaskPolyMath.minPoints)
    XCTAssertEqual(vectors.limits.maxPoints, MaskPolyMath.maxPoints)
    XCTAssertEqual(vectors.limits.maxSegmentPoints, MaskPolyMath.maxSegmentPoints)
    XCTAssertEqual(vectors.limits.maxMasks, MaskMath.maxMasks)
    XCTAssertTrue(PlanParser.capabilities.contains(MaskPolyMath.feature))
  }

  func testMP03_uniformsMatchEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.uniforms.count, 24)
    for entry in vectors.uniforms {
      let got = MaskPolyMath.uniforms(try polyMask(entry.mask, entry.id), aspect: entry.aspect)
      XCTAssertEqual(got.points.count, entry.uniforms.points.count, "\(entry.id): points")
      for (index, (point, want)) in zip(got.points, entry.uniforms.points).enumerated() {
        XCTAssertEqual(point.x, want[0], accuracy: 1e-12, "\(entry.id) points[\(index)].x")
        XCTAssertEqual(point.y, want[1], accuracy: 1e-12, "\(entry.id) points[\(index)].y")
      }
      XCTAssertEqual(got.band, entry.uniforms.band, accuracy: 1e-12, "\(entry.id) band")
      XCTAssertEqual(got.aspect, entry.aspect, accuracy: 1e-12, "\(entry.id) aspect")
      XCTAssertEqual(got.inverted, entry.uniforms.inverted, "\(entry.id) inverted")
    }
  }

  func testMP04_coverageMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.coverage.count, 80)
    XCTAssertEqual(Set(vectors.coverage.map(\.group)),
                   ["anchor", "grid", "ramp", "exact", "square-equal", "order", "evenodd", "degenerate"])
    for entry in vectors.coverage {
      let uniforms = MaskPolyMath.uniforms(try polyMask(entry.mask, entry.id), aspect: entry.aspect)
      let got = MaskPolyMath.coverage(uniforms, x: entry.u, y: entry.v)
      if entry.group == "exact" || entry.group == "degenerate" {
        XCTAssertTrue(got == entry.out, "\(entry.id): got \(got), want exactly \(entry.out)")
      } else {
        XCTAssertEqual(got, entry.out, accuracy: 1e-9, entry.id)
      }
    }
  }

  func testMP05_pixelSquarePolygonEqualsTheRectangleMask() throws {
    let vectors = try loadVectors()
    let entries = vectors.coverage.filter { $0.group == "square-equal" }
    XCTAssertGreaterThanOrEqual(entries.count, 24)
    XCTAssertEqual(Set(entries.map(\.aspect)).count, 3)
    for entry in entries {
      let mask = try polyMask(entry.mask, entry.id)
      let xs = mask.points.map(\.x)
      let ys = mask.points.map(\.y)
      let minX = try XCTUnwrap(xs.min())
      let minY = try XCTUnwrap(ys.min())
      let rectangle = SegmentMask(shape: .rectangle, x: minX, y: minY, width: try XCTUnwrap(xs.max()) - minX,
                                  height: try XCTUnwrap(ys.max()) - minY, feather: mask.feather, inverted: mask.inverted)
      let got = MaskPolyMath.coverage(MaskPolyMath.uniforms(mask, aspect: entry.aspect), x: entry.u, y: entry.v)
      let want = MaskMath.coverage(MaskMath.uniforms(rectangle), x: entry.u, y: entry.v)
      XCTAssertEqual(got, want, accuracy: 1e-9, entry.id)
    }
  }

  func testMP06_combinedAlphaMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertTrue(vectors.combined.contains { $0.masks.isEmpty })
    XCTAssertTrue(vectors.combined.contains { entry in entry.masks.filter { $0.shape == "custom" }.count == 8 })
    for entry in vectors.combined {
      let boxes = try entry.masks.filter { $0.shape != "custom" }.map { try boxMask($0, entry.id) }
      let polys = try entry.masks.filter { $0.shape == "custom" }.map { try polyMask($0, entry.id) }
      let got = MaskMath.alpha(boxes, x: entry.u, y: entry.v, at: entry.t, aspect: entry.aspect)
        * MaskPolyMath.alpha(polys, x: entry.u, y: entry.v, aspect: entry.aspect)
      XCTAssertEqual(got, entry.out, accuracy: 1e-9, entry.id)
    }
    XCTAssertEqual(MaskPolyMath.alpha([], x: 0.5, y: 0.5, aspect: 1), 1)
  }

  func testMP07_everyValidPlanParsesWithTheExpectedMasks() throws {
    let vectors = try loadVectors()
    let ids = Set(vectors.plans.valid.map(\.id))
    XCTAssertTrue(Set(requiredValidPolyPlans).isSubset(of: ids), "missing: \(Set(requiredValidPolyPlans).subtracting(ids))")
    for entry in vectors.plans.valid {
      do {
        let video = layers(of: try PlanParser.parse(entry.json))
        XCTAssertEqual(video.count, entry.expected.count, "\(entry.id): layers")
        for (layer, expectedLayer) in zip(video, entry.expected) {
          XCTAssertEqual(layer.count, expectedLayer.count, "\(entry.id): segments")
          for (segment, expected) in zip(layer, expectedLayer) {
            XCTAssertEqual(segment.masks, try expected.masks.map { try $0.map { try boxMask($0, entry.id) } }, "\(entry.id): masks")
            XCTAssertEqual(segment.polyMasks, try expected.polyMasks.map { try $0.map { try polyMask($0, entry.id) } },
                           "\(entry.id): polyMasks")
          }
        }
      } catch let failure as ExportFailure {
        XCTFail("\(entry.id): expected ok but got \(failure.code) (\(failure.message))")
      }
    }
  }

  func testMP08_everyInvalidPlanFailsWithTheVectorCode() throws {
    let vectors = try loadVectors()
    for (group, ids) in requiredInvalidPolyPlans {
      let present = Set(vectors.plans.invalid.filter { $0.group == group }.map(\.id))
      XCTAssertTrue(Set(ids).isSubset(of: present), "\(group): missing \(Set(ids).subtracting(present))")
    }
    for entry in vectors.plans.invalid {
      XCTAssertEqual(entry.code, entry.group == "version" ? "E_PLAN_VERSION" : "E_PLAN_INVALID", "\(entry.id): code")
      assertRejected(id: entry.id, json: entry.json, code: entry.code)
    }
  }

  func testMP09_requiresMustMatchExactly() throws {
    let vectors = try loadVectors()
    let entries = vectors.plans.invalid.filter { $0.group == "requires" }
    XCTAssertGreaterThanOrEqual(entries.count, 4)
    for entry in entries { assertRejected(id: entry.id, json: entry.json, code: "E_PLAN_INVALID") }
  }

  func testMP10_v1RejectsPointsAndIgnoresTheRest() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.plans.v1Invalid.count, 4)
    XCTAssertGreaterThanOrEqual(vectors.plans.v1Ignored.count, 3)
    for entry in vectors.plans.v1Invalid { assertRejected(id: entry.id, json: entry.json, code: "E_PLAN_INVALID") }
    for entry in vectors.plans.v1Ignored {
      do {
        let plan = try PlanParser.parse(entry.json)
        XCTAssertFalse(plan.video.isEmpty, entry.id)
        for segment in layers(of: plan).flatMap({ $0 }) {
          XCTAssertNil(segment.masks, "\(entry.id): video masks")
          XCTAssertNil(segment.polyMasks, "\(entry.id): video polyMasks")
        }
        for segment in plan.audio.flatMap({ $0 }) {
          XCTAssertNil(segment.masks, "\(entry.id): audio masks")
          XCTAssertNil(segment.polyMasks, "\(entry.id): audio polyMasks")
        }
      } catch let failure as ExportFailure {
        XCTFail("\(entry.id): expected ok but got \(failure.code) (\(failure.message))")
      }
    }
  }

  func testMP11_lastDuplicateWinsAndMemberOrderAndExponentsAreFree() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(try firstPolys(vectors, "dup_points_last_wins"), [triangle()])
    XCTAssertEqual(try firstPolys(vectors, "poly_key_order_any"), [triangle()])
    XCTAssertEqual(try firstPolys(vectors, "poly_exponent"), [
      PolyMask(points: [MaskPoint(x: 25, y: 10), MaskPoint(x: 90, y: 10), MaskPoint(x: 50, y: 90)], feather: 5, inverted: false)
    ])
    let zero = try XCTUnwrap(try firstPolys(vectors, "poly_neg_zero").first, "poly_neg_zero")
    XCTAssertEqual(zero.points, [MaskPoint(x: 0, y: 0), MaskPoint(x: 90, y: 0), MaskPoint(x: 50, y: 90)])
    for (name, value) in [("feather", zero.feather), ("x0", zero.points[0].x), ("y0", zero.points[0].y), ("y1", zero.points[1].y)] {
      XCTAssertTrue(value == 0 && value.sign == .plus, "poly_neg_zero \(name): -0 reads as +0")
    }
  }

  func testMP12_timeMapClipKeepsPolyMasks() throws {
    let polys = [triangle(feather: 10), triangle(inverted: true)]
    var segment = Segment(uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1)
    XCTAssertNil(segment.polyMasks, "the default is nil")
    segment.polyMasks = polys
    let shortened = try XCTUnwrap(TimeMap.clip(segment, to: 2))
    XCTAssertEqual(shortened.end, 2)
    XCTAssertEqual(shortened.polyMasks, polys)
    XCTAssertNil(shortened.masks)

    let parsed = try XCTUnwrap(try parseValid(try loadVectors(), "mixed_box_and_poly").video.first)
    let parsedPolys = try XCTUnwrap(parsed.polyMasks)
    let parsedBoxes = try XCTUnwrap(parsed.masks)
    let clipped = try XCTUnwrap(TimeMap.clip(parsed, to: 2))
    XCTAssertEqual(clipped.polyMasks, parsedPolys)
    XCTAssertEqual(clipped.masks, parsedBoxes)
  }

  func testMP13_boxMaskTypesAreUnchanged() {
    XCTAssertEqual(MaskShape.allCases.count, 2)
    XCTAssertNil(MaskShape(rawValue: "custom"))
    let mask = SegmentMask(shape: .rectangle, x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false)
    XCTAssertNil(mask.rotation)
    XCTAssertNil(mask.keyframes)
  }

  func testMP14_rasterMatchesEveryVectorWithinOneCode() throws {
    let vectors = try loadVectors()
    XCTAssertTrue(Set(vectors.raster.map(\.group)).isSuperset(of: ["sharp", "feather", "inverted", "offset_rect", "concave", "sixteen", "multi"]))
    XCTAssertTrue(vectors.raster.filter { $0.group == "sixteen" }.allSatisfy { $0.masks.contains { $0.points?.count == 16 } })
    let rowZeroIsTop = polyRowZeroIsTop()
    for entry in vectors.raster {
      let canvasWidth = entry.canvas[0]
      let canvasHeight = entry.canvas[1]
      let w = entry.rect[2]
      let h = entry.rect[3]
      XCTAssertEqual(entry.alpha.count, w * h, "\(entry.id): one alpha per pixel of rect")
      XCTAssertEqual(entry.gpu.count, w * h, "\(entry.id): one gpu flag per pixel of rect")
      let rect = polyCIRect(entry.rect, canvasHeight: canvasHeight)
      let picture = polySolidImage(entry.source.map { Int($0.rounded()) }, width: w, height: h, origin: rect.origin)
      let polys = try entry.masks.map { try polyMask($0, entry.id) }
      let output = try XCTUnwrap(MaskPolyKernel.masked(picture, masks: polys, rect: rect), "\(entry.id): kernel result")
      XCTAssertEqual(output.extent, picture.extent, "\(entry.id): extent")
      let buffer = polyRenderRGBA(output, CGRect(x: 0, y: 0, width: canvasWidth, height: canvasHeight))
      var checked = 0
      var failures = [String]()
      for j in 0..<h {
        for i in 0..<w where entry.gpu[j * w + i] {
          let x = entry.rect[0] + i
          let y = entry.rect[1] + j
          let base = ((rowZeroIsTop ? y : canvasHeight - 1 - y) * canvasWidth + x) * 4
          for channel in 0..<4 {
            let want = Int((entry.source[channel] * entry.alpha[j * w + i]).rounded())
            let got = Int(buffer[base + channel])
            if abs(got - want) > 1 { failures.append("(\(i), \(j)) channel \(channel): got \(got), want \(want)") }
          }
          checked += 1
        }
      }
      XCTAssertGreaterThan(checked, 0, "\(entry.id): no pixel was checked")
      XCTAssertTrue(failures.isEmpty, "\(entry.id): \(failures.count) mismatches, first \(failures.prefix(5))")
    }
  }

  func testMP15_kernelEdgeCases() throws {
    let source = [200, 120, 40, 255]
    let canvas = CGRect(x: 0, y: 0, width: 32, height: 16)

    // An empty list returns the picture as it is.
    let picture = polySolidImage(source, width: 32, height: 16, origin: .zero)
    let same = try XCTUnwrap(MaskPolyKernel.masked(picture, masks: [], rect: canvas), "kernel result for no masks")
    XCTAssertEqual(same.extent, picture.extent)
    XCTAssertEqual(polyRenderRGBA(same, canvas), polyRenderRGBA(picture, canvas), "no masks: the same pixels")

    // A rect with no area is refused.
    XCTAssertNil(MaskPolyKernel.masked(picture, masks: [triangle()], rect: CGRect(x: 0, y: 0, width: 0, height: 16)))
    XCTAssertNil(MaskPolyKernel.masked(picture, masks: [triangle()], rect: CGRect(x: 0, y: 0, width: 32, height: 0)))

    // Pixels of the canvas outside rect stay as they were.
    let rect = CGRect(x: 8, y: 4, width: 12, height: 8)
    let small = polySolidImage(source, width: 12, height: 8, origin: rect.origin)
    let masked = try XCTUnwrap(MaskPolyKernel.masked(small, masks: [triangle()], rect: rect))
    XCTAssertEqual(masked.extent, small.extent)
    let before = polyRenderRGBA(small, canvas)
    let after = polyRenderRGBA(masked, canvas)
    XCTAssertNotEqual(before, after, "the mask did something inside rect")
    // An inverted polygon covers everything outside rect with 1, so a larger picture is unchanged there.
    let inverted = try XCTUnwrap(MaskPolyKernel.masked(picture, masks: [triangle(inverted: true)], rect: rect))
    XCTAssertEqual(inverted.extent, picture.extent)
    let full = polyRenderRGBA(picture, canvas)
    let invertedPixels = polyRenderRGBA(inverted, canvas)
    let rowZeroIsTop = polyRowZeroIsTop()
    for row in 0..<16 {
      let ciY = rowZeroIsTop ? 15 - row : row
      for x in 0..<32 where !(8..<20).contains(x) || !(4..<12).contains(ciY) {
        let base = (row * 32 + x) * 4
        for channel in 0..<4 {
          XCTAssertEqual(after[base + channel], before[base + channel], "outside rect (\(x), \(ciY)) channel \(channel)")
          XCTAssertEqual(invertedPixels[base + channel], full[base + channel], "inverted outside (\(x), \(ciY)) channel \(channel)")
        }
      }
    }
  }
}
