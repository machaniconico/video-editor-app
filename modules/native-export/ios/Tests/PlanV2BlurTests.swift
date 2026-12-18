import CoreImage
import Foundation
import XCTest
@testable import NativeExportHelpers

// fx.blur (gaussian blur / mosaic): frozen RED suite, SPEC R3 / S6 `fx.blur` sections 2, 3, 4.1, 4.2, 7 and 8.3.
// Test-author file written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
//
// Names fixed by SPEC 4.1 and 4.2:
//   BlurMode (String: gaussian, mosaic), BlurTarget (String: clip, mask), SegmentBlur(mode:intensity:target:),
//   Segment.blur (var, default nil), PlanParser.capabilities (19 names),
//   BlurMath.feature / .gaussTaps / .gaussianStep(intensity:width:height:) / .mosaicBlock(intensity:width:height:) /
//   .mosaicSample(x:y:block:width:height:) / .gaussian(x:y:step:width:height:sample:) /
//   .mosaic(x:y:block:width:height:sample:) / .mix(_:_:coverage:),
//   BlurKernel.applied(_:blur:rect:) / .coverage(masks:polyMasks:rect:time:) / .region(_:blur:coverage:rect:).
// Expected baseline failure: compile errors on BlurMath / BlurKernel / SegmentBlur / Segment.blur.
// Vectors: modules/native-export/test-vectors/blur-v1.json (scripts/gen-blur-vectors.mjs).

// MARK: - Vector file

fileprivate struct BLKey: Decodable {
  let t, x, y, width, height, rotation: Double
  let ease: String
}

/// Either a box mask (rectangle / ellipse) or a custom mask; the members of the other kind are absent.
fileprivate struct BLMask: Decodable {
  let shape: String
  let feather: Double
  let inverted: Bool
  let points: [[Double]]?
  let x, y, width, height, rotation: Double?
  let keyframes: [BLKey]?
}

fileprivate struct BLBlur: Decodable {
  let mode: String
  let intensity: Double
  let target: String?
}

fileprivate struct BLScalar: Decodable {
  let id: String
  let mode: String
  let intensity, width, height, expected: Double
}

fileprivate struct BLPoint: Decodable {
  let id: String
  let x, y, block, width, height: Double
  let expected: [Double]
}

fileprivate struct BLKernel: Decodable {
  let id: String
  let pattern: String
  let width, height: Int
  let mode: String
  let intensity, x, y: Double
  let expected: [Double]
}

fileprivate struct BLMix: Decodable {
  let id: String
  let original: [Double]
  let fx: [Double]
  let m: Double
  let expected: [Double]
}

fileprivate struct BLValidPlan: Decodable {
  let id: String
  let plan: String
  let layer: Int
  let segment: Int
  let expected: BLBlur
}

fileprivate struct BLInvalidPlan: Decodable {
  let id: String
  let plan: String
  let code: String
}

fileprivate struct BLProbe: Decodable {
  let x, y: Int
  let rgba: [Int]
}

fileprivate struct BLRaster: Decodable {
  let id: String
  let pattern: String
  let width, height: Int
  let blur: BLBlur
  let masks: [BLMask]
  let t: Double
  let tolerance: Int
  let probes: [BLProbe]
}

fileprivate struct BLVectors: Decodable {
  struct Constants: Decodable {
    let gaussTaps: [Double]
    let gaussDenominator, gaussStepDivisor, mosaicBlockDivisor, mosaicMinBlock: Double
  }
  let version: Int
  let feature: String
  let capabilities: [String]
  let constants: Constants
  let scalars: [BLScalar]
  let points: [BLPoint]
  let kernel: [BLKernel]
  let mix: [BLMix]
  let valid: [BLValidPlan]
  let invalid: [BLInvalidPlan]
  let raster: [BLRaster]
}

/// Valid plans of the frozen mask vectors (read only for the no-blur regression).
fileprivate struct BLBaselineVectors: Decodable {
  struct Plan: Decodable {
    let id: String
    let json: String
  }
  struct Plans: Decodable {
    let valid: [Plan]
  }
  let plans: Plans
}

/// Tests/<this file> -> ios -> native-export. Independent of the working directory.
fileprivate func blurVectorURL(_ name: String, file: String = #filePath) -> URL {
  URL(fileURLWithPath: file).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().appendingPathComponent("test-vectors/\(name)")
}

fileprivate let nineteenCapabilities = [
  "audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "overlay.sticker", "time.freeze", "trans.fade",
  "trans.motion"
]

fileprivate let requiredValidBlurPlans = [
  "v_gauss_clip", "v_explicit_clip", "v_mosaic", "v_mask_rect", "v_mask_ellipse", "v_mask_poly", "v_mask_keyframed",
  "v_intensity_100", "v_intensity_tiny", "v_exponent", "v_overlay_layer", "v_with_chroma_look_blend", "v_duplicate_last_wins",
  "v_member_order"
]

fileprivate let requiredInvalidBlurPlans = [
  "i_v1_video", "i_v1_audio", "i_v2_audio", "i_requires_missing", "i_requires_extra", "i_null", "i_array", "i_string", "i_number",
  "i_mode_missing", "i_mode_unknown", "i_mode_number", "i_intensity_missing", "i_intensity_zero", "i_intensity_negative_zero",
  "i_intensity_negative", "i_intensity_over", "i_intensity_overflow", "i_intensity_string", "i_target_unknown", "i_target_null",
  "i_target_number", "i_target_mask_no_masks", "i_extra_member"
]

fileprivate let requiredRasterCases = [
  "r_gauss_int_step_clip", "r_gauss_clip_rect_cut", "r_gauss_mask_rect", "r_gauss_mask_ellipse_feather",
  "r_gauss_mask_poly_inverted", "r_mosaic_clip", "r_mosaic_mask_rect", "r_mosaic_partial_blocks", "r_flat_identity",
  "r_gauss_frac_step", "r_gauss_alpha_pattern_mask"
]

// MARK: - Test patterns and sampling

/// SPEC 7: premultiplied RGBA bytes, row 0 on top.
fileprivate func blurPatternBytes(_ name: String, width: Int, height: Int) -> [UInt8] {
  var data = [UInt8]()
  data.reserveCapacity(width * height * 4)
  for y in 0..<height {
    for x in 0..<width {
      if name == "P_FLAT" {
        data += [200, 100, 50, 255]
        continue
      }
      let rgb = [(37 * x + 11 * y) % 256, (5 * x + 59 * y) % 256, (x * y + 3 * x + 7 * y) % 256]
      let alpha = name == "P_ALPHA" ? [255, 128, 0][(x / 8 + y / 8) % 3] : 255
      data += rgb.map { UInt8((Double($0 * alpha) / 255 + 0.5).rounded(.down)) }
      data.append(UInt8(alpha))
    }
  }
  return data
}

/// SPEC 5.2 bilinearSampler.
fileprivate func blurBilinear(_ bytes: [UInt8], width: Int, height: Int) -> (Double, Double) -> [Double] {
  return { x, y in
    let fx = x - 0.5
    let fy = y - 0.5
    let x0 = Int(fx.rounded(.down))
    let y0 = Int(fy.rounded(.down))
    let tx = fx - Double(x0)
    let ty = fy - Double(y0)
    func texel(_ px: Int, _ py: Int, _ channel: Int) -> Double {
      let cx = min(max(px, 0), width - 1)
      let cy = min(max(py, 0), height - 1)
      return Double(bytes[(cy * width + cx) * 4 + channel]) / 255
    }
    func lerp(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }
    return (0..<4).map { c in
      lerp(lerp(texel(x0, y0, c), texel(x0 + 1, y0, c), tx), lerp(texel(x0, y0 + 1, c), texel(x0 + 1, y0 + 1, c), tx), ty)
    }
  }
}

// MARK: - Image helpers

fileprivate let blurContext = CIContext(options: [.workingColorSpace: NSNull()])

fileprivate func blurRawImage(_ data: [UInt8], width: Int, height: Int) -> CIImage {
  CIImage(bitmapData: Data(data), bytesPerRow: width * 4, size: CGSize(width: width, height: height), format: .RGBA8, colorSpace: nil)
}

fileprivate func blurRawRender(_ image: CIImage, _ bounds: CGRect) -> [UInt8] {
  let width = Int(bounds.width)
  let height = Int(bounds.height)
  var buffer = [UInt8](repeating: 0, count: width * height * 4)
  blurContext.render(image, toBitmap: &buffer, rowBytes: width * 4, bounds: bounds, format: .RGBA8, colorSpace: nil)
  return buffer
}

/// Measured with a two-row image: whether bitmap row 0 is the top (highest Core Image y), for input and for output.
fileprivate func blurRowOrder() -> (input: Bool, output: Bool) {
  let data: [UInt8] = [255, 0, 0, 255, 0, 0, 255, 255]
  let image = blurRawImage(data, width: 1, height: 2)
  let top = blurRawRender(image, CGRect(x: 0, y: 1, width: 1, height: 1))
  let both = blurRawRender(image, CGRect(x: 0, y: 0, width: 1, height: 2))
  return (top[0] == 255 && top[2] == 0, Array(both[0..<4]) == top)
}

fileprivate func blurFlipRows(_ data: [UInt8], width: Int, height: Int) -> [UInt8] {
  var out = [UInt8]()
  out.reserveCapacity(data.count)
  for row in (0..<height).reversed() { out += data[(row * width * 4)..<((row + 1) * width * 4)] }
  return out
}

/// An image whose top row is the first row of `topDown`.
fileprivate func blurImage(_ topDown: [UInt8], width: Int, height: Int) -> CIImage {
  blurRawImage(blurRowOrder().input ? topDown : blurFlipRows(topDown, width: width, height: height), width: width, height: height)
}

/// RGBA8 of the canvas `width` x `height` at the origin, row 0 on top.
fileprivate func blurTopDown(_ image: CIImage, width: Int, height: Int) -> [UInt8] {
  let buffer = blurRawRender(image, CGRect(x: 0, y: 0, width: width, height: height))
  return blurRowOrder().output ? buffer : blurFlipRows(buffer, width: width, height: height)
}

// MARK: - Tests

final class PlanV2BlurTests: XCTestCase {
  private func loadVectors() throws -> BLVectors {
    let url = blurVectorURL("blur-v1.json")
    guard FileManager.default.fileExists(atPath: url.path) else {
      XCTFail("blur-v1.json not found (node scripts/gen-blur-vectors.mjs): \(url.path)")
      throw NSError(domain: "PlanV2BlurTests", code: 1)
    }
    return try JSONDecoder().decode(BLVectors.self, from: Data(contentsOf: url))
  }

  private func segmentBlur(_ blur: BLBlur, _ id: String) throws -> SegmentBlur {
    let mode = try XCTUnwrap(BlurMode(rawValue: blur.mode), "\(id): mode \(blur.mode)")
    let target = try XCTUnwrap(BlurTarget(rawValue: blur.target ?? "clip"), "\(id): target")
    return SegmentBlur(mode: mode, intensity: blur.intensity, target: target)
  }

  private func polyMask(_ mask: BLMask, _ id: String) throws -> PolyMask {
    let pairs = try XCTUnwrap(mask.points, "\(id): points")
    return PolyMask(points: pairs.map { MaskPoint(x: $0[0], y: $0[1]) }, feather: mask.feather, inverted: mask.inverted)
  }

  private func boxMask(_ mask: BLMask, _ id: String) throws -> SegmentMask {
    let shape = try XCTUnwrap(MaskShape(rawValue: mask.shape), "\(id): \(mask.shape) is not a MaskShape")
    let keys = mask.keyframes?.map {
      MaskKeyframe(t: $0.t, x: $0.x, y: $0.y, width: $0.width, height: $0.height, rotation: $0.rotation, ease: $0.ease)
    }
    return SegmentMask(shape: shape, x: try XCTUnwrap(mask.x, id), y: try XCTUnwrap(mask.y, id),
                       width: try XCTUnwrap(mask.width, id), height: try XCTUnwrap(mask.height, id), feather: mask.feather,
                       inverted: mask.inverted, rotation: mask.rotation, keyframes: keys)
  }

  private func layers(of plan: RenderPlan) -> [[Segment]] { [plan.video] + plan.overlays }

  private func parse(_ id: String, _ json: String) throws -> RenderPlan {
    do {
      return try PlanParser.parse(json)
    } catch let failure as ExportFailure {
      XCTFail("\(id): expected ok but got \(failure.code) (\(failure.message))")
      throw failure
    }
  }

  private func blur(of vectors: BLVectors, _ id: String) throws -> SegmentBlur? {
    let entry = try XCTUnwrap(vectors.valid.first { $0.id == id }, "valid plan \(id)")
    let video = layers(of: try parse(id, entry.plan))
    return video[entry.layer][entry.segment].blur
  }

  private func assertRejected(_ vectors: BLVectors, _ ids: [String]) throws {
    for id in ids {
      let entry = try XCTUnwrap(vectors.invalid.first { $0.id == id }, "invalid plan \(id)")
      assertRejected(id: id, json: entry.plan, code: entry.code)
    }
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

  func testBL01_capabilitiesAreNineteenAscendingAndMatchTheVectors() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(vectors.capabilities, nineteenCapabilities)
    XCTAssertEqual(PlanParser.capabilities, (vectors.capabilities + ["audio.pan"]).sorted())
    XCTAssertEqual(PlanParser.capabilities.count, 20)
    XCTAssertEqual(PlanParser.capabilities, PlanParser.capabilities.sorted())
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "fx.blend"), 4)
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "fx.blur"), 5)
    XCTAssertEqual(PlanParser.capabilities.firstIndex(of: "fx.chroma"), 6)
  }

  func testBL02_featureNameAndConstants() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(vectors.version, 1)
    XCTAssertEqual(BlurMath.feature, "fx.blur")
    XCTAssertEqual(BlurMath.feature, vectors.feature)
    XCTAssertEqual(BlurMath.gaussTaps, [1, 6, 15, 20, 15, 6, 1])
    XCTAssertEqual(BlurMath.gaussTaps, vectors.constants.gaussTaps)
    XCTAssertEqual(vectors.constants.gaussDenominator, 4096)
    XCTAssertEqual(vectors.constants.gaussStepDivisor, 10000)
    XCTAssertEqual(vectors.constants.mosaicBlockDivisor, 1000)
    XCTAssertEqual(vectors.constants.mosaicMinBlock, 2)
    XCTAssertEqual(BlurMode(rawValue: "gaussian"), .gaussian)
    XCTAssertEqual(BlurMode(rawValue: "mosaic"), .mosaic)
    XCTAssertNil(BlurMode(rawValue: "Gaussian"))
    XCTAssertEqual(BlurTarget(rawValue: "clip"), .clip)
    XCTAssertEqual(BlurTarget(rawValue: "mask"), .mask)
    XCTAssertNil(BlurTarget(rawValue: "region"))
    XCTAssertTrue(PlanParser.capabilities.contains(BlurMath.feature))
  }

  func testBL03_scalarsMatchEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.scalars.count, 10)
    for entry in vectors.scalars {
      let got = entry.mode == "gaussian"
        ? BlurMath.gaussianStep(intensity: entry.intensity, width: entry.width, height: entry.height)
        : BlurMath.mosaicBlock(intensity: entry.intensity, width: entry.width, height: entry.height)
      XCTAssertTrue(got == entry.expected, "\(entry.id): got \(got), want exactly \(entry.expected)")
    }
  }

  func testBL04_mosaicSampleMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.points.count, 8)
    for entry in vectors.points {
      let got = BlurMath.mosaicSample(x: entry.x, y: entry.y, block: entry.block, width: entry.width, height: entry.height)
      XCTAssertTrue(got.x == entry.expected[0] && got.y == entry.expected[1],
                    "\(entry.id): got (\(got.x), \(got.y)), want \(entry.expected)")
    }
  }

  func testBL05_kernelMathMatchesEveryVector() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.kernel.count, 9)
    for entry in vectors.kernel {
      let sample = blurBilinear(blurPatternBytes(entry.pattern, width: entry.width, height: entry.height),
                                width: entry.width, height: entry.height)
      let width = Double(entry.width)
      let height = Double(entry.height)
      let got: [Double]
      if entry.mode == "gaussian" {
        let step = BlurMath.gaussianStep(intensity: entry.intensity, width: width, height: height)
        got = BlurMath.gaussian(x: entry.x, y: entry.y, step: step, width: width, height: height, sample: sample)
      } else {
        let block = BlurMath.mosaicBlock(intensity: entry.intensity, width: width, height: height)
        got = BlurMath.mosaic(x: entry.x, y: entry.y, block: block, width: width, height: height, sample: sample)
      }
      XCTAssertEqual(got.count, 4, entry.id)
      for (channel, (value, want)) in zip(got, entry.expected).enumerated() {
        XCTAssertEqual(value, want, accuracy: 1e-12, "\(entry.id)[\(channel)]")
      }
    }
  }

  func testBL06_mixMatchesEveryVectorAndKeepsAlpha() throws {
    let vectors = try loadVectors()
    XCTAssertGreaterThanOrEqual(vectors.mix.count, 6)
    for entry in vectors.mix {
      let got = BlurMath.mix(entry.original, entry.fx, coverage: entry.m)
      XCTAssertEqual(got.count, 4, entry.id)
      for (channel, (value, want)) in zip(got, entry.expected).enumerated() {
        XCTAssertEqual(value, want, accuracy: 1e-12, "\(entry.id)[\(channel)]")
      }
      XCTAssertTrue(got[3] == entry.original[3], "\(entry.id): alpha \(got[3]) != \(entry.original[3])")
    }
  }

  func testBL07_everyValidPlanParsesWithTheExpectedBlur() throws {
    let vectors = try loadVectors()
    let ids = Set(vectors.valid.map(\.id))
    XCTAssertTrue(Set(requiredValidBlurPlans).isSubset(of: ids), "missing: \(Set(requiredValidBlurPlans).subtracting(ids))")
    for entry in vectors.valid {
      XCTAssertEqual(try blur(of: vectors, entry.id), try segmentBlur(entry.expected, entry.id), entry.id)
    }
  }

  func testBL08_everyInvalidPlanFailsWithTheVectorCode() throws {
    let vectors = try loadVectors()
    let ids = Set(vectors.invalid.map(\.id))
    XCTAssertTrue(Set(requiredInvalidBlurPlans).isSubset(of: ids), "missing: \(Set(requiredInvalidBlurPlans).subtracting(ids))")
    for entry in vectors.invalid {
      XCTAssertEqual(entry.code, "E_PLAN_INVALID", "\(entry.id): code")
      assertRejected(id: entry.id, json: entry.plan, code: entry.code)
    }
  }

  func testBL09_requiresMustMatchExactly() throws {
    try assertRejected(try loadVectors(), ["i_requires_missing", "i_requires_extra"])
  }

  func testBL10_v1RejectsBlurAndAudioRejectsBlur() throws {
    try assertRejected(try loadVectors(), ["i_v1_video", "i_v1_video_null", "i_v1_audio", "i_v2_audio"])
  }

  func testBL11_lastDuplicateWinsAndMemberOrderAndExponentsAreFree() throws {
    let vectors = try loadVectors()
    XCTAssertEqual(try blur(of: vectors, "v_duplicate_last_wins"), SegmentBlur(mode: .gaussian, intensity: 50, target: .clip))
    XCTAssertEqual(try blur(of: vectors, "v_member_order"), SegmentBlur(mode: .mosaic, intensity: 30, target: .mask))
    XCTAssertEqual(try blur(of: vectors, "v_exponent"), SegmentBlur(mode: .gaussian, intensity: 50, target: .clip))
    try assertRejected(vectors, ["i_duplicate_last_invalid"])
  }

  func testBL12_timeMapClipKeepsBlur() throws {
    let blur = SegmentBlur(mode: .mosaic, intensity: 40, target: .mask)
    var segment = Segment(uri: "file:///a.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1)
    XCTAssertNil(segment.blur, "the default is nil")
    segment.blur = blur
    let shortened = try XCTUnwrap(TimeMap.clip(segment, to: 2))
    XCTAssertEqual(shortened.end, 2)
    XCTAssertEqual(shortened.blur, blur)

    let vectors = try loadVectors()
    let entry = try XCTUnwrap(vectors.valid.first { $0.id == "v_mask_rect" })
    let parsed = try XCTUnwrap(try parse(entry.id, entry.plan).video.first)
    let parsedBlur = try XCTUnwrap(parsed.blur)
    let clipped = try XCTUnwrap(TimeMap.clip(parsed, to: 2))
    XCTAssertEqual(clipped.blur, parsedBlur)
    XCTAssertEqual(clipped.masks, parsed.masks)
  }

  func testBL13_maskTypesAndBuiltPlansWithoutBlurAreUnchanged() throws {
    var checked = 0
    for name in ["mask-v2.json", "mask-keyframe-v1.json", "mask-poly-v1.json"] {
      let baseline = try JSONDecoder().decode(BLBaselineVectors.self, from: Data(contentsOf: blurVectorURL(name)))
      for entry in baseline.plans.valid {
        let plan = try parse("\(name) \(entry.id)", entry.json)
        for segment in layers(of: plan).flatMap({ $0 }) + plan.audio.flatMap({ $0 }) {
          XCTAssertNil(segment.blur, "\(name) \(entry.id)")
          checked += 1
        }
      }
    }
    XCTAssertGreaterThan(checked, 0)

    // Segments of a blur plan that carry no blur member stay nil.
    let vectors = try loadVectors()
    for (id, layer, index) in [("v_overlay_layer", 0, 0), ("v_second_segment", 0, 0)] {
      let entry = try XCTUnwrap(vectors.valid.first { $0.id == id }, id)
      XCTAssertNil(layers(of: try parse(id, entry.plan))[layer][index].blur, id)
    }

    XCTAssertEqual(MaskShape.allCases.count, 2)
    let box = SegmentMask(shape: .rectangle, x: 25, y: 25, width: 50, height: 50, feather: 10, inverted: false)
    XCTAssertNil(box.rotation)
    XCTAssertNil(box.keyframes)
    let poly = PolyMask(points: [MaskPoint(x: 50, y: 10), MaskPoint(x: 90, y: 85), MaskPoint(x: 10, y: 85)], feather: 0, inverted: false)
    XCTAssertEqual(poly.points.count, 3)
  }

  func testBL14_rasterMatchesEveryVectorWithinTolerance() throws {
    let vectors = try loadVectors()
    let ids = Set(vectors.raster.map(\.id))
    XCTAssertTrue(Set(requiredRasterCases).isSubset(of: ids), "missing: \(Set(requiredRasterCases).subtracting(ids))")
    for entry in vectors.raster {
      let width = entry.width
      let height = entry.height
      let rect = CGRect(x: 0, y: 0, width: width, height: height)
      let picture = blurImage(blurPatternBytes(entry.pattern, width: width, height: height), width: width, height: height)
      let blur = try segmentBlur(entry.blur, entry.id)
      let boxes = try entry.masks.filter { $0.shape != "custom" }.map { try boxMask($0, entry.id) }
      let polys = try entry.masks.filter { $0.shape == "custom" }.map { try polyMask($0, entry.id) }
      let output: CIImage
      switch blur.target {
      case .clip:
        var image = try XCTUnwrap(BlurKernel.applied(picture, blur: blur, rect: rect), "\(entry.id): applied")
        if !boxes.isEmpty {
          image = try XCTUnwrap(MaskKernel.masked(image, masks: boxes, rect: rect, time: entry.t), "\(entry.id): mask")
        }
        if !polys.isEmpty {
          image = try XCTUnwrap(MaskPolyKernel.masked(image, masks: polys, rect: rect), "\(entry.id): polygon mask")
        }
        output = image
      case .mask:
        let coverage = try XCTUnwrap(BlurKernel.coverage(masks: boxes.isEmpty ? nil : boxes, polyMasks: polys.isEmpty ? nil : polys,
                                                         rect: rect, time: entry.t), "\(entry.id): coverage")
        output = try XCTUnwrap(BlurKernel.region(picture, blur: blur, coverage: coverage, rect: rect), "\(entry.id): region")
      }
      XCTAssertEqual(output.extent, picture.extent, "\(entry.id): extent")
      let buffer = blurTopDown(output, width: width, height: height)
      let tolerance = entry.id == "r_flat_identity" ? 0 : entry.tolerance
      XCTAssertGreaterThanOrEqual(entry.probes.count, 16, "\(entry.id): probes")
      var failures = [String]()
      for probe in entry.probes {
        let base = (probe.y * width + probe.x) * 4
        for channel in 0..<4 {
          let got = Int(buffer[base + channel])
          if abs(got - probe.rgba[channel]) > tolerance {
            failures.append("(\(probe.x), \(probe.y)) channel \(channel): got \(got), want \(probe.rgba[channel])")
          }
        }
      }
      XCTAssertTrue(failures.isEmpty, "\(entry.id): \(failures.count) mismatches, first \(failures.prefix(5))")
    }
  }

  func testBL15_regionKeepsAlphaAndLeavesOutsideUntouched() throws {
    let width = 64
    let height = 40
    let rect = CGRect(x: 0, y: 0, width: width, height: height)
    let source = blurPatternBytes("P_ALPHA", width: width, height: height)
    let picture = blurImage(source, width: width, height: height)
    // Hard rectangle over x 16..<48, y 10..<30.
    let box = SegmentMask(shape: .rectangle, x: 25, y: 25, width: 50, height: 50, feather: 0, inverted: false)
    let coverage = try XCTUnwrap(BlurKernel.coverage(masks: [box], polyMasks: nil, rect: rect, time: 0), "coverage")
    let before = blurTopDown(picture, width: width, height: height)
    for mode in [BlurMode.gaussian, .mosaic] {
      let blur = SegmentBlur(mode: mode, intensity: 100, target: .mask)
      let output = try XCTUnwrap(BlurKernel.region(picture, blur: blur, coverage: coverage, rect: rect), "\(mode): region")
      XCTAssertEqual(output.extent, picture.extent, "\(mode): extent")
      let after = blurTopDown(output, width: width, height: height)
      var alphaFailures = [String]()
      var outsideFailures = [String]()
      var changed = 0
      for y in 0..<height {
        for x in 0..<width {
          let base = (y * width + x) * 4
          if abs(Int(after[base + 3]) - Int(before[base + 3])) > 1 {
            alphaFailures.append("(\(x), \(y)): \(after[base + 3]) != \(before[base + 3])")
          }
          let pixelBefore = Array(before[base..<(base + 4)])
          let pixelAfter = Array(after[base..<(base + 4)])
          if (16..<48).contains(x) && (10..<30).contains(y) {
            if pixelBefore != pixelAfter { changed += 1 }
          } else if pixelBefore != pixelAfter {
            outsideFailures.append("(\(x), \(y)): \(pixelAfter) != \(pixelBefore)")
          }
        }
      }
      XCTAssertTrue(alphaFailures.isEmpty, "\(mode): alpha, \(alphaFailures.count) mismatches, first \(alphaFailures.prefix(5))")
      XCTAssertTrue(outsideFailures.isEmpty, "\(mode): coverage 0, \(outsideFailures.count) mismatches, first \(outsideFailures.prefix(5))")
      XCTAssertGreaterThan(changed, 0, "\(mode): the region did something")
    }
  }

  func testBL16_kernelEdgeCases() throws {
    let width = 32
    let height = 16
    let canvas = CGRect(x: 0, y: 0, width: width, height: height)
    let source = blurPatternBytes("P_OPAQUE", width: width, height: height)
    let picture = blurImage(source, width: width, height: height)
    let before = blurTopDown(picture, width: width, height: height)
    let white = try XCTUnwrap(BlurKernel.coverage(masks: nil, polyMasks: nil, rect: canvas, time: 0), "coverage without masks")
    XCTAssertTrue(blurTopDown(white, width: width, height: height).allSatisfy { $0 == 255 }, "no masks: coverage is 1 everywhere")

    // A rect with no area is refused.
    let gaussian = SegmentBlur(mode: .gaussian, intensity: 100, target: .clip)
    let mosaic = SegmentBlur(mode: .mosaic, intensity: 100, target: .clip)
    let box = SegmentMask(shape: .rectangle, x: 25, y: 25, width: 50, height: 50, feather: 0, inverted: false)
    for empty in [CGRect(x: 0, y: 0, width: 0, height: 16), CGRect(x: 0, y: 0, width: 32, height: 0)] {
      for blur in [gaussian, mosaic] {
        XCTAssertNil(BlurKernel.applied(picture, blur: blur, rect: empty), "applied \(empty)")
        XCTAssertNil(BlurKernel.region(picture, blur: blur, coverage: white, rect: empty), "region \(empty)")
      }
      XCTAssertNil(BlurKernel.coverage(masks: [box], polyMasks: nil, rect: empty, time: 0), "coverage \(empty)")
    }

    // An offset rect (Core Image coordinates): x 8..<20, y 2..<10, which is rows 6..<14 from the top.
    let rect = CGRect(x: 8, y: 2, width: 12, height: 8)
    let inner = try XCTUnwrap(BlurKernel.coverage(masks: nil, polyMasks: nil, rect: rect, time: 0), "coverage of the offset rect")
    let outputs: [(String, CIImage?)] = [
      ("applied gaussian", BlurKernel.applied(picture, blur: gaussian, rect: rect)),
      ("applied mosaic", BlurKernel.applied(picture, blur: mosaic, rect: rect)),
      ("region mosaic", BlurKernel.region(picture, blur: SegmentBlur(mode: .mosaic, intensity: 100, target: .mask),
                                          coverage: inner, rect: rect))
    ]
    for (label, maybe) in outputs {
      let output = try XCTUnwrap(maybe, label)
      XCTAssertEqual(output.extent, picture.extent, "\(label): extent")
      let after = blurTopDown(output, width: width, height: height)
      for y in 0..<height {
        for x in 0..<width where !(8..<20).contains(x) || !(6..<14).contains(y) {
          let base = (y * width + x) * 4
          XCTAssertEqual(Array(after[base..<(base + 4)]), Array(before[base..<(base + 4)]), "\(label): outside rect (\(x), \(y))")
        }
      }
      guard label != "applied gaussian" else { continue }
      // intensity 100 on a 12 x 8 rect: block 2. q is measured from the top-left corner of the rect.
      var failures = [String]()
      for qy in 0..<8 {
        for qx in 0..<12 {
          let base = ((6 + qy) * width + 8 + qx) * 4
          let from = ((6 + (qy / 2) * 2 + 1) * width + 8 + (qx / 2) * 2 + 1) * 4
          for channel in 0..<4 where abs(Int(after[base + channel]) - Int(before[from + channel])) > 1 {
            failures.append("q(\(qx), \(qy)) channel \(channel): got \(after[base + channel]), want \(before[from + channel])")
          }
        }
      }
      XCTAssertTrue(failures.isEmpty, "\(label): \(failures.count) mismatches, first \(failures.prefix(5))")
    }
  }
}
