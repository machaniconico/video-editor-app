import AVFoundation
import Darwin
import VideoToolbox

final class MediaPipeline {
  private let readerFailureCode: String
  private let reader: AVAssetReader
  private let writer: AVAssetWriter
  private let videoOutput: AVAssetReaderVideoCompositionOutput
  private let audioOutput: AVAssetReaderAudioMixOutput?
  private let videoInput: AVAssetWriterInput
  private let audioInput: AVAssetWriterInput?
  private let duration: CMTime
  // Audio effect taps of the composition. A tap that could not process its format fails the export.
  private let audioFx: [AudioFxTap]
  private let pulls = SamplePullCancellation()
  private let writerLock = NSLock()
  private(set) var ownsPartial = false

  init(composition: MediaComposition, output: Output, partial: URL, scratch: URL, proxy: Bool = false) throws {
    readerFailureCode = composition.proxyToneMapping ? "E_CODEC_UNSUPPORTED" : "E_INPUT_UNREADABLE"
    duration = composition.duration
    audioFx = composition.audioFx
    reader = try AVAssetReader(asset: composition.asset)
    reader.timeRange = CMTimeRange(start: .zero, duration: duration)
    videoOutput = AVAssetReaderVideoCompositionOutput(
      videoTracks: composition.asset.tracks(withMediaType: .video),
      videoSettings: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
    )
    videoOutput.videoComposition = composition.video
    videoOutput.alwaysCopiesSampleData = false
    let tracks = composition.asset.tracks(withMediaType: .audio)
    if proxy && tracks.isEmpty {
      audioOutput = nil
    } else {
      audioOutput = AVAssetReaderAudioMixOutput(
        audioTracks: tracks,
        audioSettings: [
          AVFormatIDKey: kAudioFormatLinearPCM,
          AVSampleRateKey: 48_000,
          AVNumberOfChannelsKey: 2,
          AVLinearPCMBitDepthKey: 16,
          AVLinearPCMIsFloatKey: false,
          AVLinearPCMIsNonInterleaved: false
        ]
      )
      audioOutput?.audioMix = composition.audio
      audioOutput?.audioTimePitchAlgorithm = .spectral
    }
    guard reader.canAdd(videoOutput), audioOutput.map(reader.canAdd) ?? true else {
      throw ExportFailure("E_ENCODER", "Cannot configure the media reader")
    }
    reader.add(videoOutput)
    if let audioOutput { reader.add(audioOutput) }

    do {
      writer = try AVAssetWriter(outputURL: partial, fileType: .mp4)
    } catch {
      throw Self.failure(error, defaultCode: "E_OUTPUT_UNWRITABLE")
    }
    writer.shouldOptimizeForNetworkUse = true
    writer.directoryForTemporaryFiles = scratch
    var compression: [String: Any] = [
      AVVideoAverageBitRateKey: output.videoBitrate,
      AVVideoExpectedSourceFrameRateKey: output.fps
    ]
    if proxy { compression[AVVideoMaxKeyFrameIntervalDurationKey] = ProxyMath.keyframeIntervalSec }
    let videoSettings: [String: Any] = [
      AVVideoCodecKey: output.videoCodec == "hevc" ? AVVideoCodecType.hevc : AVVideoCodecType.h264,
      AVVideoWidthKey: output.width,
      AVVideoHeightKey: output.height,
      AVVideoColorPropertiesKey: SDR709.properties,
      AVVideoCompressionPropertiesKey: compression
    ]
    let audioSettings: [String: Any] = [
      AVFormatIDKey: kAudioFormatMPEG4AAC,
      AVSampleRateKey: 48_000,
      AVNumberOfChannelsKey: 2,
      AVEncoderBitRateKey: output.audioBitrate
    ]
    guard writer.canApply(outputSettings: videoSettings, forMediaType: .video) else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "The requested video encoder settings are unsupported")
    }
    guard audioOutput == nil || writer.canApply(outputSettings: audioSettings, forMediaType: .audio) else {
      throw ExportFailure(proxy ? "E_CODEC_UNSUPPORTED" : "E_ENCODER", "The requested AAC settings are unsupported")
    }
    videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
    audioInput = audioOutput == nil ? nil : AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
    guard writer.canAdd(videoInput), audioInput.map(writer.canAdd) ?? true else {
      throw ExportFailure("E_ENCODER", "Cannot configure the MP4 writer")
    }
    writer.add(videoInput)
    if let audioInput { writer.add(audioInput) }
  }

  func start(partial: URL, onProgress: @escaping (Double) -> Void,
             onStreamEnd: @escaping (ExportFailure?) -> Void) throws {
    guard reader.startReading() else {
      throw Self.failure(reader.error, defaultCode: readerFailureCode)
    }
    guard !ExportDestination.exists(partial) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Partial output already exists")
    }
    let started = writer.startWriting()
    let error = writer.error as NSError?
    // startWriting can open the file before discovering an encoder error.
    ownsPartial = started || (error?.code != AVError.fileAlreadyExists.rawValue && ExportDestination.exists(partial))
    guard started else { throw Self.failure(writer.error) }

    writer.startSession(atSourceTime: .zero)
    pump(videoOutput, into: videoInput, queue: pulls.videoQueue, progress: onProgress, done: onStreamEnd)
    if let audioOutput, let audioInput {
      pump(audioOutput, into: audioInput, queue: pulls.audioQueue, progress: nil, done: onStreamEnd)
    } else {
      onStreamEnd(nil)
    }
  }

  private func pump(_ output: AVAssetReaderOutput, into input: AVAssetWriterInput, queue: DispatchQueue,
                    progress: ((Double) -> Void)?, done: @escaping (ExportFailure?) -> Void) {
    // Each writer input invokes its callback serially on its own queue.
    var ended = false
    input.requestMediaDataWhenReady(on: queue) { [weak self] in
      guard let self, !ended, !self.pulls.isCancelled else { return }
      while input.isReadyForMoreMediaData, self.writer.status == .writing {
        let more = autoreleasepool { () -> Bool in
          guard !self.pulls.isCancelled else { return false }
          guard let sample = output.copyNextSampleBuffer() else {
            ended = true
            if let failure = self.terminalFailure {
              done(failure)
              return false
            }
            let marked: Void? = self.withWritingInput { input.markAsFinished() }
            if marked != nil { done(self.terminalFailure) }
            else if let failure = self.terminalFailure { done(failure) }
            return false
          }
          guard let appended = self.withWritingInput({ input.append(sample) }) else { return false }
          guard appended else {
            ended = true
            done(Self.failure(self.writer.error))
            return false
          }
          progress?(sample.presentationTimeStamp.seconds / self.duration.seconds)
          return true
        }
        if !more { return }
      }
      if let failure = self.terminalFailure {
        ended = true
        done(failure)
      }
    }
  }

  private func withWritingInput<T>(_ operation: () -> T) -> T? {
    writerLock.lock()
    defer { writerLock.unlock() }
    guard !pulls.isCancelled, writer.status == .writing else { return nil }
    return operation()
  }

  var terminalFailure: ExportFailure? {
    if writer.status == .failed { return Self.failure(writer.error) }
    if reader.status == .failed { return Self.failure(reader.error, defaultCode: readerFailureCode) }
    if writer.status == .cancelled || reader.status == .cancelled { return .cancelled }
    if audioFx.contains(where: \.failed) {
      return ExportFailure("E_ENCODER", "The audio effects cannot process this audio format")
    }
    return nil
  }

  func finish(_ done: @escaping (ExportFailure?) -> Void) {
    guard writer.status == .writing else {
      done(terminalFailure ?? Self.failure(writer.error))
      return
    }
    pulls.finish { finished in
      writer.endSession(atSourceTime: duration)
      writer.finishWriting { [writer] in
        defer { finished() }
        done(writer.status == .completed ? nil : Self.failure(writer.error))
      }
    }
  }

  func stop(on queue: DispatchQueue, done: @escaping () -> Void) {
    pulls.cancel {
      if self.reader.status == .reading { self.reader.cancelReading() }
      if self.writer.status == .writing { self.writer.cancelWriting() }
      queue.async { done() }
    }
  }

  static func failure(_ error: Error?, defaultCode: String = "E_ENCODER") -> ExportFailure {
    if let failure = ExportFailure.find(in: error) { return failure }
    var code = defaultCode
    var wrapped = error as NSError?
    var visited = Set<ObjectIdentifier>()
    while let current = wrapped {
      if !visited.insert(ObjectIdentifier(current)).inserted { break }
      if current.domain == AVFoundationErrorDomain {
        switch current.code {
        case AVError.encoderNotFound.rawValue, AVError.decoderNotFound.rawValue:
          code = "E_CODEC_UNSUPPORTED"
        case AVError.diskFull.rawValue, AVError.fileAlreadyExists.rawValue:
          code = "E_OUTPUT_UNWRITABLE"
        case AVError.operationInterrupted.rawValue:
          code = "E_INTERRUPTED"
        default: break
        }
      } else if (current.domain == NSPOSIXErrorDomain && current.code == Int(ENOSPC))
                  || (current.domain == NSCocoaErrorDomain && current.code == NSFileWriteOutOfSpaceError) {
        code = "E_OUTPUT_UNWRITABLE"
      } else if current.domain == NSOSStatusErrorDomain,
                [kVTCouldNotFindVideoEncoderErr, kVTCouldNotFindVideoDecoderErr,
                 kVTVideoEncoderNotAvailableNowErr].contains(OSStatus(current.code)) {
        code = "E_CODEC_UNSUPPORTED"
      }
      wrapped = current.userInfo[NSUnderlyingErrorKey] as? NSError
    }
    return ExportFailure(code, error?.localizedDescription ?? "Export media pipeline failed")
  }
}
