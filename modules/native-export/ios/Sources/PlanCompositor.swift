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
  let background: CIImage
  let texts: [TextBitmap]
  let enablePostProcessing = false
  let containsTweening = true
  let passthroughTrackID = kCMPersistentTrackID_Invalid

  var requiredSourceTrackIDs: [NSValue]? {
    if case let .track(id, _) = source { return [NSNumber(value: id)] }
    return []
  }

  init(range: CMTimeRange, source: Source?, background: CIImage, texts: [TextBitmap]) {
    self.timeRange = range
    self.source = source
    self.background = background
    self.texts = texts
  }
}

final class PlanCompositor: NSObject, AVVideoCompositing {
  // Preserve decoded SDR code values and blend overlays in encoded RGB, like the editor.
  private let context = CIContext(options: [
    .cacheIntermediates: false,
    .workingColorSpace: NSNull()
  ])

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
    var frame = instruction.background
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
    if let input {
      // Track matrices are specified in top-left coordinates. Core Image's y-axis points up.
      let orientation = CGAffineTransform(a: transform.a, b: -transform.b, c: -transform.c,
                                         d: transform.d, tx: 0, ty: 0)
      let oriented = input.transformed(by: orientation)
      let extent = oriented.extent
      let fit = AspectFit.calculate(width: extent.width, height: extent.height,
                                    outWidth: bounds.width, outHeight: bounds.height)
      let fitted = oriented
        .transformed(by: CGAffineTransform(translationX: -extent.minX, y: -extent.minY))
        .transformed(by: CGAffineTransform(scaleX: fit.width / extent.width, y: fit.height / extent.height))
        .transformed(by: CGAffineTransform(translationX: fit.minX, y: fit.minY))
      frame = fitted.composited(over: frame)
    }
    let timestamp = CMTimeConvertScale(request.compositionTime, timescale: 1_000_000,
                                       method: .roundHalfAwayFromZero).value
    for text in instruction.texts where text.window.contains(timestamp) {
      frame = text.image.composited(over: frame)
    }
    context.render(frame, to: buffer, bounds: bounds, colorSpace: nil)
    request.finish(withComposedVideoFrame: buffer)
  }
}
