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

  let timeRange: CMTimeRange
  let source: Source?
  // Crop and flip of the segment, shared by played frames and the EOF hold.
  let geom: Geom?
  // The segment's colour table as CIColorCube data, also shared with the hold.
  let cube: Data?
  let opacity: [OpacityKey]?
  let transform: [TransformKey]?
  let background: CIImage
  let texts: [TextBitmap]
  // A freeze hold fails the export when its source frame is missing, instead of showing the background.
  let requiresFrame: Bool
  let enablePostProcessing = false
  let containsTweening = true
  let passthroughTrackID = kCMPersistentTrackID_Invalid

  var requiredSourceTrackIDs: [NSValue]? {
    if case let .track(id, _) = source { return [NSNumber(value: id)] }
    return []
  }

  init(range: CMTimeRange, source: Source?, geom: Geom? = nil, cube: Data? = nil,
       opacity: [OpacityKey]? = nil, transform: [TransformKey]? = nil,
       background: CIImage, texts: [TextBitmap], requiresFrame: Bool = false) {
    self.requiresFrame = requiresFrame
    self.timeRange = range
    self.source = source
    self.geom = geom
    self.cube = cube
    self.opacity = opacity
    self.transform = transform
    self.background = background
    self.texts = texts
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
    let input: CIImage?
    let transform: CGAffineTransform
    switch instruction.source {
    case let .track(id, trackTransform):
      input = request.sourceFrame(byTrackID: id).map { CIImage(cvPixelBuffer: $0) }
      transform = trackTransform
    case let .still(image, trackTransform):
      input = image
      transform = trackTransform
    case nil:
      input = nil
      transform = .identity
    }
    if instruction.requiresFrame, input == nil {
      request.finish(with: ExportFailure("E_INPUT_UNREADABLE", "Cannot decode the frozen source frame"))
      return
    }
    guard let frame = Self.image(for: instruction, input: input, transform: transform,
                                 bounds: bounds, time: request.compositionTime) else {
      request.finish(with: ExportFailure("E_ENCODER", "Could not apply the color table"))
      return
    }
    context.render(frame, to: buffer, bounds: bounds, colorSpace: nil)
    request.finish(withComposedVideoFrame: buffer)
  }

  static func image(for instruction: PlanInstruction, input: CIImage? = nil,
                    transform: CGAffineTransform = .identity, bounds: CGRect, time: CMTime) -> CIImage? {
    var frame = instruction.background
    if let input {
      // Track matrices are specified in top-left coordinates. Core Image's y-axis points up.
      let orientation = CGAffineTransform(a: transform.a, b: -transform.b, c: -transform.c,
                                         d: transform.d, tx: 0, ty: 0)
      let oriented = input.transformed(by: orientation)
      let extent = oriented.extent
      var upright = oriented.transformed(by: CGAffineTransform(translationX: -extent.minX, y: -extent.minY))
      // The look touches the source picture only, never the background or titles composited later.
      if let cube = instruction.cube {
        guard let graded = Self.apply(cube, to: upright) else { return nil }
        upright = graded
      }
      let fitted: CIImage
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
        fitted = region
          .transformed(by: CGAffineTransform(scaleX: layout.dest.width / crop.width,
                                             y: layout.dest.height / crop.height))
          .transformed(by: CGAffineTransform(translationX: layout.dest.minX,
                                             y: bounds.height - layout.dest.maxY))
      } else {
        let fit = AspectFit.calculate(width: extent.width, height: extent.height,
                                      outWidth: bounds.width, outHeight: bounds.height)
        fitted = upright
          .transformed(by: CGAffineTransform(scaleX: fit.width / extent.width, y: fit.height / extent.height))
          .transformed(by: CGAffineTransform(translationX: fit.minX, y: fit.minY))
      }
      var picture: CIImage? = fitted
      if let keys = instruction.transform {
        let state = KeyMath.transform(keys, at: time.seconds)
        picture = TransformMath.coreImage(state, outWidth: bounds.width, outHeight: bounds.height).map {
          $0.isIdentity ? fitted : fitted.transformed(by: $0)
        }
      }
      if let picture {
        let alpha = instruction.opacity.map { min(1, max(0, KeyMath.opacity($0, at: time.seconds))) } ?? 1
        if alpha == 1 {
          frame = picture.composited(over: frame)
        } else if alpha > 0 {
          let faded = picture.applyingFilter("CIColorMatrix", parameters: [
            "inputAVector": CIVector(x: 0, y: 0, z: 0, w: alpha)
          ])
          frame = faded.composited(over: frame)
        }
      }
    }
    let timestamp = CMTimeConvertScale(time, timescale: 1_000_000,
                                       method: .roundHalfAwayFromZero).value
    for text in instruction.texts where text.window.contains(timestamp) {
      frame = text.image.composited(over: frame)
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
