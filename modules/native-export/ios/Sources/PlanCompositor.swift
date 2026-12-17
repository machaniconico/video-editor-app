import AVFoundation
import CoreImage

enum SDR709 {
  static let properties = [
    AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
    AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
    AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2
  ]
}

private let pixelFormat = kCVPixelFormatType_32BGRA

final class PlanInstruction: NSObject, AVVideoCompositionInstructionProtocol {
  enum Source {
    case track(CMPersistentTrackID, CGAffineTransform)
    case still(CIImage, CGAffineTransform)
  }

  struct Fade {
    let start: Double
    let duration: Double
    let held: (picture: PlanInstruction, at: Double)?
    var type: String = "fade"
  }

  let fade: Fade?
  let timeRange: CMTimeRange
  let source: Source?
  // Crop and flip of the segment, shared by played frames and the EOF hold.
  let geom: Geom?
  // The segment's colour table as CIColorCube data, also shared with the hold.
  let cube: Data?
  // The segment's chroma key, applied before the look and shared with the hold (SPEC D5).
  let chroma: ChromaKey?
  let opacity: [OpacityKey]?
  let transform: [TransformKey]?
  let background: CIImage
  let texts: [TextBitmap]
  let stickers: [StickerBitmap]
  // A freeze hold fails the export when its source frame is missing, instead of showing the background.
  let requiresFrame: Bool
  // The pictures of video layers 1... over this span, bottom first, without their gaps (layer.multi).
  // Each is composited over the result below it, after this picture's fade and before the titles.
  let overlays: [PlanInstruction]
  // Layers 1... only: how this picture meets the result below it (fx.blend). nil is source-over.
  let blend: LayerBlend?
  let masks: [SegmentMask]?
  let polyMasks: [PolyMask]?
  let blur: SegmentBlur?
  var hasMasks: Bool { masks != nil || polyMasks != nil }
  let enablePostProcessing = false
  let containsTweening = true
  let passthroughTrackID = kCMPersistentTrackID_Invalid

  var requiredSourceTrackIDs: [NSValue]? {
    var ids: [NSValue] = []
    if case let .track(id, _) = source { ids.append(NSNumber(value: id)) }
    if case let .track(id, _) = fade?.held?.picture.source { ids.append(NSNumber(value: id)) }
    for overlay in overlays {
      if case let .track(id, _) = overlay.source { ids.append(NSNumber(value: id)) }
    }
    return ids
  }

  init(range: CMTimeRange, source: Source?, geom: Geom? = nil, cube: Data? = nil, chroma: ChromaKey? = nil,
       opacity: [OpacityKey]? = nil, transform: [TransformKey]? = nil,
       background: CIImage, texts: [TextBitmap], stickers: [StickerBitmap], requiresFrame: Bool = false,
       fade: Fade? = nil, overlays: [PlanInstruction] = [], blend: LayerBlend? = nil, masks: [SegmentMask]? = nil,
       polyMasks: [PolyMask]? = nil, blur: SegmentBlur? = nil) {
    self.fade = fade
    self.blend = blend
    self.masks = masks
    self.polyMasks = polyMasks
    self.blur = blur
    self.overlays = overlays
    self.requiresFrame = requiresFrame
    self.timeRange = range
    self.source = source
    self.geom = geom
    self.cube = cube
    self.chroma = chroma
    self.opacity = opacity
    self.transform = transform
    self.background = background
    self.texts = texts
    self.stickers = stickers
  }

  // `overlays` nil keeps this instruction's own overlays.
  func slice(from start: CMTime, to end: CMTime, fade: Fade? = nil,
             overlays: [PlanInstruction]? = nil) -> PlanInstruction {
    PlanInstruction(range: CMTimeRange(start: start, end: end), source: source, geom: geom, cube: cube,
                    chroma: chroma, opacity: opacity, transform: transform, background: background, texts: texts, stickers: stickers,
                    requiresFrame: requiresFrame, fade: fade, overlays: overlays ?? self.overlays, blend: blend, masks: masks, polyMasks: polyMasks, blur: blur)
  }
}

final class PlanCompositor: NSObject, AVVideoCompositing {
  // Preserve decoded SDR code values and blend overlays in encoded RGB, like the editor.
  static func makeContext() -> CIContext {
    CIContext(options: [.cacheIntermediates: false, .workingColorSpace: NSNull()])
  }

  private let context = makeContext()

  var sourcePixelBufferAttributes: [String: any Sendable]? {
    [kCVPixelBufferPixelFormatTypeKey as String: [pixelFormat]]
  }

  var requiredPixelBufferAttributesForRenderContext: [String: any Sendable] {
    [kCVPixelBufferPixelFormatTypeKey as String: pixelFormat]
  }

  // AVFoundation conforms decoded HDR/WCG sources to the BT.709 composition before rendering.
  var supportsHDRSourceFrames: Bool { false }
  var supportsWideColorSourceFrames: Bool { false }

  func renderContextChanged(_ newRenderContext: AVVideoCompositionRenderContext) {}

  func startRequest(_ request: AVAsynchronousVideoCompositionRequest) {
    // Every request is completed inline, with no pending render queue to drain.
    guard let instruction = request.videoCompositionInstruction as? PlanInstruction,
          let buffer = request.renderContext.newPixelBuffer() else {
      request.finish(with: ExportFailure("E_ENCODER", "Could not allocate video composition buffer"))
      return
    }
    let bounds = CGRect(origin: .zero, size: request.renderContext.size)
    let (input, transform) = Self.source(of: instruction, in: request)
    if instruction.requiresFrame, input == nil {
      request.finish(with: ExportFailure("E_INPUT_UNREADABLE", "Cannot decode the frozen source frame"))
      return
    }
    // Every overlay picture is decoded up front. `stack` leaves an overlay's gaps out, so each one here
    // covers this instant and must have a picture: a missing frame fails instead of dropping the layer (D19).
    var overlayInputs: [(input: CIImage?, transform: CGAffineTransform)] = []
    for overlay in instruction.overlays {
      let decoded = Self.source(of: overlay, in: request)
      if overlay.source != nil, decoded.input == nil {
        request.finish(with: ExportFailure("E_INPUT_UNREADABLE", overlay.requiresFrame
          ? "Cannot decode the frozen source frame" : "Cannot decode an overlay layer's source frame"))
        return
      }
      overlayInputs.append(decoded)
    }
    var prior: CIImage?
    if let held = instruction.fade?.held, case let .track(id, orientation) = held.picture.source {
      guard let buffer = request.sourceFrame(byTrackID: id) else {
        request.finish(with: ExportFailure("E_INPUT_UNREADABLE", "Cannot decode the transition's held frame"))
        return
      }
      guard let rendered = Self.picture(for: held.picture, input: CIImage(cvPixelBuffer: buffer),
                                        transform: orientation, bounds: bounds, time: held.at) else {
        request.finish(with: ExportFailure("E_ENCODER", held.picture.blur != nil
          ? "Could not apply the blur" : held.picture.hasMasks
          ? "Could not apply the mask" : held.picture.chroma != nil
          ? "Could not apply the chroma key" : "Could not apply the held frame's color table"))
        return
      }
      prior = rendered
    }
    guard let frame = Self.image(for: instruction, input: input, transform: transform,
                                 bounds: bounds, time: request.compositionTime, prior: prior,
                                 overlayInputs: overlayInputs) else {
      let keyed = instruction.chroma != nil || instruction.overlays.contains { $0.chroma != nil }
      let blended = instruction.overlays.contains { $0.blend != nil }
      let blurred = instruction.blur != nil || instruction.overlays.contains { $0.blur != nil }
      let masked = instruction.hasMasks || instruction.overlays.contains { $0.hasMasks }
      request.finish(with: ExportFailure("E_ENCODER", blurred ? "Could not apply the blur" : masked ? "Could not apply the mask" : keyed
        ? "Could not apply the chroma key" : blended ? "Could not apply the blend mode" : "Could not apply the color table"))
      return
    }
    context.render(frame, to: buffer, bounds: bounds, colorSpace: nil)
    request.finish(withComposedVideoFrame: buffer)
  }

  // The source frame of an instruction's own picture, with its track orientation.
  private static func source(of instruction: PlanInstruction,
                             in request: AVAsynchronousVideoCompositionRequest) -> (input: CIImage?, transform: CGAffineTransform) {
    switch instruction.source {
    case let .track(id, trackTransform):
      return (request.sourceFrame(byTrackID: id).map { CIImage(cvPixelBuffer: $0) }, trackTransform)
    case let .still(image, trackTransform):
      return (image, trackTransform)
    case nil:
      return (nil, .identity)
    }
  }

  // `overlayInputs` pairs with `instruction.overlays`, bottom first.
  static func image(for instruction: PlanInstruction, input: CIImage? = nil,
                    transform: CGAffineTransform = .identity, bounds: CGRect, time: CMTime,
                    prior: CIImage? = nil,
                    overlayInputs: [(input: CIImage?, transform: CGAffineTransform)] = []) -> CIImage? {
    guard var frame = picture(for: instruction, input: input, transform: transform,
                              bounds: bounds, time: time.seconds) else { return nil }
    if let fade = instruction.fade {
      let p = TransitionMath.progress(start: fade.start, durationSec: fade.duration, at: time.seconds)
      let from = prior ?? instruction.background
      if fade.type != "fade", TransitionMotionMath.isMotion(fade.type) {
        guard let moved = Self.motion(type: fade.type, progress: p, from: from, to: frame,
                                      bounds: bounds) else { return nil }
        frame = moved
      } else if p == 0 {
        frame = from
      } else if p < 1 {
        guard let mixed = CIFilter(name: "CIDissolveTransition", parameters: [
          kCIInputImageKey: from.cropped(to: bounds),
          kCIInputTargetImageKey: frame.cropped(to: bounds),
          kCIInputTimeKey: p
        ])?.outputImage else { return nil }
        frame = mixed
      }
    }
    // Video layers 1..., each over the result below it. Layer 0's transition does not touch them (SPEC D10).
    for (overlay, source) in zip(instruction.overlays, overlayInputs) {
      guard let stacked = picture(for: overlay, input: source.input, transform: source.transform,
                                  bounds: bounds, time: time.seconds, backdrop: frame) else { return nil }
      frame = stacked
    }
    let timestamp = CMTimeConvertScale(time, timescale: 1_000_000,
                                       method: .roundHalfAwayFromZero).value
    for text in instruction.texts where text.window.contains(timestamp) {
      frame = text.image.composited(over: frame)
    }
    for sticker in instruction.stickers where sticker.window.contains(timestamp) {
      frame = sticker.image.composited(over: frame)
    }
    return frame
  }

  // Motion transitions. TransitionMotionMath is top-left, Y-down; Core Image is Y-up, so every
  // vertical quantity is flipped exactly once here (dy -> -dy, rect y -> height - y1).
  private static func motion(type: String, progress p: Double, from: CIImage, to current: CIImage,
                             bounds: CGRect) -> CIImage? {
    if p <= 0 { return from.cropped(to: bounds) }
    if p >= 1 { return current.cropped(to: bounds) }
    let width = Int(bounds.width), height = Int(bounds.height)
    guard let f = TransitionMotionMath.frame(type: type, progress: p, width: width, height: height) else {
      return nil
    }
    let reveal = CGRect(x: bounds.minX + CGFloat(f.revealX0),
                        y: bounds.minY + CGFloat(height - f.revealY1),
                        width: CGFloat(f.revealX1 - f.revealX0),
                        height: CGFloat(f.revealY1 - f.revealY0))
    let prior = from.cropped(to: bounds)
    let next = current.cropped(to: bounds)
    if type.hasPrefix("wipe-") {
      return next.cropped(to: reveal).composited(over: prior).cropped(to: bounds)
    }
    if type.hasPrefix("slide-") {
      let movedPrior = prior.transformed(by: CGAffineTransform(translationX: CGFloat(f.priorDx),
                                                               y: CGFloat(-f.priorDy)))
      let movedNext = next.transformed(by: CGAffineTransform(translationX: CGFloat(f.currentDx),
                                                             y: CGFloat(-f.currentDy)))
      return movedNext.cropped(to: reveal).composited(over: movedPrior).cropped(to: bounds)
    }
    // zoom-in scales the prior layer, zoom-out the current one, about the canvas centre.
    func scaled(_ image: CIImage, _ scale: Double) -> CIImage {
      if scale == 1 { return image }
      let s = CGFloat(scale)
      return image.transformed(by: CGAffineTransform(translationX: -bounds.midX, y: -bounds.midY)
        .concatenating(CGAffineTransform(scaleX: s, y: s))
        .concatenating(CGAffineTransform(translationX: bounds.midX, y: bounds.midY))).cropped(to: bounds)
    }
    return CIFilter(name: "CIDissolveTransition", parameters: [
      kCIInputImageKey: scaled(prior, f.priorScale),
      kCIInputTargetImageKey: scaled(next, f.currentScale),
      kCIInputTimeKey: f.mix
    ])?.outputImage?.cropped(to: bounds)
  }

  // `backdrop` defaults to the instruction's background. Layers 1... pass the result below them.
  private static func picture(for instruction: PlanInstruction, input: CIImage?,
                              transform: CGAffineTransform, bounds: CGRect, time: Double,
                              backdrop: CIImage? = nil) -> CIImage? {
    var frame = backdrop ?? instruction.background
    if let input {
      // Track matrices are specified in top-left coordinates. Core Image's y-axis points up.
      let orientation = CGAffineTransform(a: transform.a, b: -transform.b, c: -transform.c,
                                         d: transform.d, tx: 0, ty: 0)
      let oriented = input.transformed(by: orientation)
      let extent = oriented.extent
      var upright = oriented.transformed(by: CGAffineTransform(translationX: -extent.minX, y: -extent.minY))
      // The look touches the source picture only, never the background or titles composited later.
      if let chroma = instruction.chroma {
        // Keyed first, then the look on the straight colour. The result is premultiplied (SPEC D5 to D7).
        let grade: ((CIImage) -> CIImage?)? = instruction.cube.map { cube in { Self.apply(cube, to: $0) } }
        guard let keyed = ChromaKeyKernel.keyed(upright, key: chroma, grade: grade) else { return nil }
        upright = keyed
      } else if let cube = instruction.cube {
        guard let graded = Self.apply(cube, to: upright) else { return nil }
        upright = graded
      }
      var fitted: CIImage
      let pictureRect: CGRect
      let geom = instruction.geom
      if geom != nil || instruction.transform != nil {
        // orientation, then crop, flip and contain. GeomMath works top-left, Core Image bottom-left.
        let layout = GeomMath.layout(width: extent.width, height: extent.height, geom: geom,
                                     outWidth: bounds.width, outHeight: bounds.height)
        let crop = CGRect(x: layout.crop.minX, y: extent.height - layout.crop.maxY,
                          width: layout.crop.width, height: layout.crop.height)
        var region = upright
          .cropped(to: crop)
          .transformed(by: CGAffineTransform(translationX: -crop.minX, y: -crop.minY))
        if geom?.flipH == true {
          region = region.transformed(by: CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: crop.width, ty: 0))
        }
        if geom?.flipV == true {
          region = region.transformed(by: CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: crop.height))
        }
        pictureRect = CGRect(x: layout.dest.minX, y: bounds.height - layout.dest.maxY,
                             width: layout.dest.width, height: layout.dest.height)
        fitted = region
          .transformed(by: CGAffineTransform(scaleX: layout.dest.width / crop.width,
                                             y: layout.dest.height / crop.height))
          .transformed(by: CGAffineTransform(translationX: layout.dest.minX,
                                             y: bounds.height - layout.dest.maxY))
      } else {
        let fit = AspectFit.calculate(width: extent.width, height: extent.height,
                                      outWidth: bounds.width, outHeight: bounds.height)
        pictureRect = fit
        fitted = upright
          .transformed(by: CGAffineTransform(scaleX: fit.width / extent.width, y: fit.height / extent.height))
          .transformed(by: CGAffineTransform(translationX: fit.minX, y: fit.minY))
      }
      if let blur = instruction.blur {
        if blur.target == .mask {
          guard let coverage = BlurKernel.coverage(masks: instruction.masks, polyMasks: instruction.polyMasks,
                                                   rect: pictureRect, time: time),
                let result = BlurKernel.region(fitted, blur: blur, coverage: coverage, rect: pictureRect) else { return nil }
          fitted = result
        } else {
          guard let result = BlurKernel.applied(fitted, blur: blur, rect: pictureRect) else { return nil }
          fitted = result
        }
      }
      if instruction.blur?.target != .mask, let masks = instruction.masks {
        guard let masked = MaskKernel.masked(fitted, masks: masks, rect: pictureRect, time: time) else { return nil }
        fitted = masked
      }
      if instruction.blur?.target != .mask, let polygons = instruction.polyMasks {
        guard let masked = MaskPolyKernel.masked(fitted, masks: polygons, rect: pictureRect) else { return nil }
        fitted = masked
      }
      var picture: CIImage? = fitted
      if let keys = instruction.transform {
        let state = KeyMath.transform(keys, at: time)
        picture = TransformMath.coreImage(state, outWidth: bounds.width, outHeight: bounds.height).map {
          $0.isIdentity ? fitted : fitted.transformed(by: $0)
        }
      }
      if let picture {
        let alpha = instruction.opacity.map { min(1, max(0, KeyMath.opacity($0, at: time))) } ?? 1
        if let blend = instruction.blend {
          // fx.blend replaces source-over for this layer (SPEC 4.1, 7.2). alpha 0 leaves the backdrop.
          if alpha > 0 {
            let source = alpha == 1 ? picture : picture.applyingFilter("CIColorMatrix", parameters: [
              "inputAVector": CIVector(x: 0, y: 0, z: 0, w: alpha)
            ])
            guard let blended = BlendKernel.blended(source, over: frame, mode: blend, extent: bounds) else { return nil }
            frame = blended
          }
        } else if alpha == 1 {
          frame = picture.composited(over: frame)
        } else if alpha > 0 {
          let faded = picture.applyingFilter("CIColorMatrix", parameters: [
            "inputAVector": CIVector(x: 0, y: 0, z: 0, w: alpha)
          ])
          frame = faded.composited(over: frame)
        }
      }
    }
    return frame
  }

  // A new filter per call keeps concurrent requests independent. Without a working color space the
  // cube indexes the encoded code values directly.
  private static func apply(_ cube: Data, to image: CIImage) -> CIImage? {
    let filter = CIFilter(name: "CIColorCube", parameters: [
      kCIInputImageKey: image,
      "inputCubeDimension": LutCodec.dimension,
      "inputCubeData": cube
    ])
    return filter?.outputImage?.cropped(to: image.extent)
  }
}
