import AVFoundation
import CoreImage
import Darwin
import ExpoModulesCore
import ImageIO
import UniformTypeIdentifiers

// State is confined to ExportController.queue. Only the current request may publish a PNG.
final class FrameRenderer: @unchecked Sendable {
  private final class Job: @unchecked Sendable {
    let id: String
    let owner: UUID
    let promise: Promise
    var task: Task<Void, Never>?

    init(id: String, owner: UUID, promise: Promise) {
      self.id = id
      self.owner = owner
      self.promise = promise
    }
  }

  private var current: Job?

  func start(json: String, index: Double, uri: String, id: String, owner: UUID,
             exporting: Bool, queue: DispatchQueue, promise: Promise) {
    guard current == nil, !exporting else {
      promise.reject("E_BUSY", "A native render is already running")
      return
    }
    do {
      let plan = try PlanParser.parse(json)
      let fps = Double(plan.output.fps)
      guard index.isFinite, index >= 0, index <= Double(Int32.max), index.rounded(.towardZero) == index,
            index / fps < plan.output.durationSec else {
        throw ExportFailure("E_FRAME_RANGE", "Frame is outside the output timeline")
      }
      let output = try destination(uri)
      let job = Job(id: id, owner: owner, promise: promise)
      current = job
      let time = CMTime(value: Int64(index), timescale: CMTimeScale(plan.output.fps))
      job.task = Task.detached(priority: .userInitiated) {
        let result: Result<Data, Error>
        do {
          result = .success(try await Self.png(plan, time: time))
        } catch {
          result = .failure(error)
        }
        queue.async { [weak self] in
          guard let self, self.current === job else { return }
          self.current = nil
          do {
            try Self.write(result.get(), to: output)
            job.promise.resolve(["uri": uri, "width": plan.output.width, "height": plan.output.height,
                                 "frameIndex": Int(index)])
          } catch {
            Self.reject(job.promise, error)
          }
        }
      }
    } catch {
      Self.reject(promise, error)
    }
  }

  func cancel(id: String? = nil, owner: UUID? = nil, failure: ExportFailure) {
    guard let job = current, id == nil || id == job.id, owner == nil || owner == job.owner else { return }
    current = nil
    job.task?.cancel()
    job.promise.reject(failure.code, failure.message)
  }

  private func destination(_ uri: String) throws -> URL {
    let files = FileManager.default
    guard uri.hasPrefix("file://"), let url = URL(string: uri), url.isFileURL,
          url.query == nil, url.fragment == nil, url.path.hasPrefix("/"),
          url.host == nil || url.host == "" || url.host == "localhost",
          !url.hasDirectoryPath, url.pathExtension == "png" else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Frame output must be an absolute .png file URL")
    }
    let output = url.standardizedFileURL
    let directory = output.deletingLastPathComponent().path
    var isDirectory: ObjCBool = false
    guard files.fileExists(atPath: directory, isDirectory: &isDirectory), isDirectory.boolValue,
          files.isWritableFile(atPath: directory), !ExportDestination.exists(output) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Frame output already exists or its directory is unwritable")
    }
    return output
  }

  private static func png(_ plan: RenderPlan, time: CMTime) async throws -> Data {
    let media = try await MediaComposition.build(plan)
    try Task.checkCancellation()
    let image: CGImage
    if let instruction = media.video.instructions.compactMap({ $0 as? PlanInstruction })
      .first(where: { $0.timeRange.containsTime(time) }), instruction.source == nil, instruction.fade?.held == nil,
      instruction.overlays.isEmpty {
      let bounds = CGRect(origin: .zero, size: media.video.renderSize)
      guard let frame = PlanCompositor.image(for: instruction, bounds: bounds, time: time),
            let rendered = PlanCompositor.makeContext().createCGImage(
              frame, from: bounds, format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB()) else {
        throw ExportFailure("E_ENCODER", "Cannot render the timeline background")
      }
      image = rendered
    } else {
      let generator = AVAssetImageGenerator(asset: media.asset)
      generator.videoComposition = media.video
      generator.requestedTimeToleranceBefore = .zero
      generator.requestedTimeToleranceAfter = .zero
      image = try await generateImage(generator, at: time)
    }
    try Task.checkCancellation()
    let data = NSMutableData()
    guard image.width == plan.output.width, image.height == plan.output.height,
          let encoder = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
      throw ExportFailure("E_ENCODER", "Cannot initialize the PNG encoder")
    }
    CGImageDestinationAddImage(encoder, image, nil)
    guard CGImageDestinationFinalize(encoder) else {
      throw ExportFailure("E_ENCODER", "Cannot encode the PNG")
    }
    return data as Data
  }

  private static func generateImage(_ generator: AVAssetImageGenerator, at time: CMTime) async throws -> CGImage {
    // The callback API also supports the module's iOS 15.1 deployment target.
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        guard !Task.isCancelled else {
          continuation.resume(throwing: CancellationError())
          return
        }
        generator.generateCGImagesAsynchronously(forTimes: [NSValue(time: time)]) { _, image, _, result, error in
          switch result {
          case .succeeded:
            if let image { continuation.resume(returning: image) }
            else { continuation.resume(throwing: ExportFailure("E_ENCODER", "No composed image")) }
          case .cancelled:
            continuation.resume(throwing: CancellationError())
          default:
            continuation.resume(throwing: error ?? ExportFailure("E_ENCODER", "Cannot compose the frame"))
          }
        }
        // Cover cancellation between the first check and registration with the generator.
        if Task.isCancelled { generator.cancelAllCGImageGeneration() }
      }
    } onCancel: {
      generator.cancelAllCGImageGeneration()
    }
  }

  private static func write(_ data: Data, to output: URL) throws {
    let fd = open(output.path, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
    guard fd >= 0 else { throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot create frame output") }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    do {
      try handle.write(contentsOf: data)
      try handle.close()
    } catch {
      try? handle.close()
      try? FileManager.default.removeItem(at: output)
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot write frame output")
    }
  }

  private static func reject(_ promise: Promise, _ error: Error) {
    let unreadable: Set<AVError.Code> = [.decodeFailed, .decoderNotFound, .fileFailedToParse,
                                        .fileFormatNotRecognized, .contentIsProtected]
    let inputError = (error as? AVError).map { unreadable.contains($0.code) } ?? false
    let failure = (error as? ExportFailure)
      ?? ExportFailure(inputError ? "E_INPUT_UNREADABLE" : "E_ENCODER", error.localizedDescription)
    promise.reject(failure.code, failure.message)
  }
}
