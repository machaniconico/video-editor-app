import AVFoundation
import Foundation

enum ReverseRenderer {
  private typealias Progress = @Sendable (Double) -> Void
  private static let chunkSize = 8
  private static let stallSeconds = 10.0

  // The writer can backpressure audio while it waits for the next video chunk.
  private final class VideoProgress: @unchecked Sendable {
    private let lock = NSLock()
    private var lastProgress = 0.0

    func record() {
      lock.lock()
      lastProgress = ProcessInfo.processInfo.systemUptime
      lock.unlock()
    }

    func hasStalled(since start: Double) -> Bool {
      lock.lock()
      defer { lock.unlock() }
      return ProcessInfo.processInfo.systemUptime - max(start, lastProgress) >= ReverseRenderer.stallSeconds
    }
  }

  // Reader cancellation unblocks a synchronous copyNextSampleBuffer when the decoder stops.
  private final class Pull: @unchecked Sendable {
    let reader: AVAssetReader
    let output: AVAssetReaderTrackOutput
    private let lock = NSLock()
    private var deadline: Double?
    private var stalled = false

    init(_ asset: AVAsset, _ track: AVAssetTrack, settings: [String: Any]?, start: CMTime? = nil) throws {
      reader = try AVAssetReader(asset: asset)
      if let start { reader.timeRange = CMTimeRange(start: start, duration: .positiveInfinity) }
      output = AVAssetReaderTrackOutput(track: track, outputSettings: settings)
      output.alwaysCopiesSampleData = false
      guard reader.canAdd(output) else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read the reverse source track")
      }
      reader.add(output)
    }

    func read(_ consume: (CMSampleBuffer) throws -> Bool) async throws {
      try await withTaskCancellationHandler {
        try readSynchronously(consume)
      } onCancel: {
        reader.cancelReading()
      }
    }

    private func readSynchronously(_ consume: (CMSampleBuffer) throws -> Bool) throws {
      try Task.checkCancellation()
      guard reader.startReading() else {
        throw MediaPipeline.failure(reader.error, defaultCode: "E_INPUT_UNREADABLE")
      }
      defer { if reader.status == .reading { reader.cancelReading() } }
      let watchdog = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
      watchdog.schedule(deadline: .now(), repeating: .milliseconds(100))
      watchdog.setEventHandler { [self] in
        lock.lock()
        let expired = deadline.map { ProcessInfo.processInfo.systemUptime >= $0 } ?? false
        if expired {
          deadline = nil
          stalled = true
        }
        lock.unlock()
        if expired { reader.cancelReading() }
      }
      watchdog.resume()
      defer { watchdog.cancel() }
      while true {
        try Task.checkCancellation()
        let more = try autoreleasepool { () throws -> Bool in
          lock.lock()
          deadline = ProcessInfo.processInfo.systemUptime + ReverseRenderer.stallSeconds
          lock.unlock()
          let sample = output.copyNextSampleBuffer()
          lock.lock()
          deadline = nil
          let timedOut = stalled
          lock.unlock()
          try Task.checkCancellation()
          if timedOut { throw ExportFailure("E_INPUT_UNREADABLE", "Reverse decoder stalled") }
          guard let sample else {
            guard reader.status == .completed else {
              throw MediaPipeline.failure(reader.error, defaultCode: "E_INPUT_UNREADABLE")
            }
            return false
          }
          return sample.numSamples == 0 ? true : try consume(sample)
        }
        if !more { return }
      }
    }
  }

  private struct PCM {
    let format: CMAudioFormatDescription
    let rate: Int
    let channels: Int
    let count: Int
    let url: URL
  }

  static func render(sourceUri: String, window: ReverseMath.Window, partial: URL, scratch: URL,
                     progress: @escaping @Sendable (Double) -> Void) async throws -> Int {
    let url = sourceUri.hasPrefix("/") ? URL(fileURLWithPath: sourceUri) : URL(string: sourceUri)
    guard let url, url.isFileURL, FileManager.default.isReadableFile(atPath: url.path) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot open reverse source")
    }
    let asset = AVURLAsset(url: url)
    let video: AVAssetTrack
    let audio: AVAssetTrack?
    let format: CMVideoFormatDescription
    let transform: CGAffineTransform
    let trackStart: CMTime
    do {
      guard try await asset.load(.isReadable),
            let track = try await asset.loadTracks(withMediaType: .video).first,
            let description = try await track.load(.formatDescriptions).first else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Reverse source has no video track")
      }
      video = track
      format = description
      transform = try await track.load(.preferredTransform)
      trackStart = try await track.load(.timeRange).start
      audio = try await asset.loadTracks(withMediaType: .audio).first
    } catch {
      throw MediaPipeline.failure(error, defaultCode: "E_INPUT_UNREADABLE")
    }

    let dimensions = CMVideoFormatDescriptionGetDimensions(format)
    let aperture = CMVideoFormatDescriptionGetCleanAperture(format, originIsAtTopLeft: true)
    guard aperture.width.isFinite, aperture.height.isFinite,
          aperture.width >= 1, aperture.height >= 1,
          aperture.width <= Double(ReverseMath.maxLongEdge), aperture.height <= Double(ReverseMath.maxLongEdge) else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Invalid reverse video dimensions")
    }
    let width = Int(aperture.width.rounded(.up))
    let height = Int(aperture.height.rounded(.up))
    let extensions = (CMFormatDescriptionGetExtensions(format) as NSDictionary?) ?? [:]
    let transfer = extensions[kCVImageBufferTransferFunctionKey] as? String
    let sampleEntry = CMFormatDescriptionGetMediaSubType(format)
    let dvEntries: Set<FourCharCode> = [0x64766865, 0x64766831, 0x64766176, 0x64766131]
    let atoms = extensions[kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms] as? [String: Any]
    guard ReverseMath.sourceAllowed(width: width, height: height),
          transfer != (kCVImageBufferTransferFunction_SMPTE_ST_2084_PQ as String),
          transfer != (kCVImageBufferTransferFunction_ITU_R_2100_HLG as String),
          !dvEntries.contains(sampleEntry),
          !["dvcC", "dvvC", "dvwC"].contains(where: { atoms?[$0] != nil }) else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Reverse requires 1080p SDR video")
    }
    let capacity = try? partial.deletingLastPathComponent().resourceValues(forKeys: [.volumeAvailableCapacityKey])
    guard Int64(capacity?.volumeAvailableCapacity ?? 0) >=
            ReverseMath.requiredBytes(window: window, width: width, height: height) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Insufficient storage for reverse video")
    }

    let fullRange = (extensions[kCMFormatDescriptionExtension_FullRangeVideo] as? Bool) == true
    let pixelFormat = fullRange ? kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
      : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    let decodeSettings = [kCVPixelBufferPixelFormatTypeKey as String: pixelFormat]
    let anchors = try await syncTimes(asset, video, through: window.outUs)
    let start = lookBehind(anchors, from: window.inUs, trackStart: trackStart)
    var pts: [Int64] = []
    var predecessor: Int64?
    var tailPictures = 0
    try await Pull(asset, video, settings: decodeSettings, start: start).read { sample in
      let time = try ptsUs(sample)
      if time >= window.outUs {
        tailPictures += 1
        return tailPictures < 16
      }
      tailPictures = 0
      if time < window.inUs {
        if predecessor == time { throw ExportFailure("E_INPUT_UNREADABLE", "Duplicate reverse source PTS") }
        if time > (predecessor ?? .min) { predecessor = time }
      } else {
        pts.append(time)
      }
      return true
    }
    if let predecessor, !pts.contains(window.inUs) { pts.append(predecessor) }
    let frames = try ReverseMath.frameMap(ptsUs: pts, window: window)
    do {
      try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
    } catch {
      throw MediaPipeline.failure(error, defaultCode: "E_OUTPUT_UNWRITABLE")
    }
    let pcm: PCM?
    if let audio {
      pcm = try await readPCM(asset, audio, window: window, scratch: scratch)
    } else {
      pcm = nil
    }
    try Task.checkCancellation()

    let settings = videoSettings(dimensions: dimensions, visibleWidth: width, visibleHeight: height, extensions: extensions)
    let writer: AVAssetWriter
    do {
      writer = try AVAssetWriter(outputURL: partial, fileType: .mp4)
    } catch {
      throw MediaPipeline.failure(error, defaultCode: "E_OUTPUT_UNWRITABLE")
    }
    var ownsPartial = false
    var completed = false
    defer {
      if writer.status == .writing { writer.cancelWriting() }
      if ownsPartial && !completed { try? FileManager.default.removeItem(at: partial) }
    }
    guard writer.canApply(outputSettings: settings, forMediaType: .video) else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "No reverse video encoder")
    }
    writer.directoryForTemporaryFiles = scratch
    writer.movieTimeScale = 1_000_000
    let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
    videoInput.transform = transform
    videoInput.mediaTimeScale = 1_000_000
    guard writer.canAdd(videoInput) else { throw ExportFailure("E_CODEC_UNSUPPORTED", "No reverse video encoder") }
    writer.add(videoInput)
    let audioInput = try pcm.map { pcm in
      var settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: pcm.rate,
        AVNumberOfChannelsKey: pcm.channels,
        AVEncoderBitRateKey: 128_000 * pcm.channels,
      ]
      var layoutSize = 0
      if let layout = CMAudioFormatDescriptionGetChannelLayout(pcm.format, sizeOut: &layoutSize) {
        settings[AVChannelLayoutKey] = Data(bytes: layout, count: layoutSize)
      }
      guard writer.canApply(outputSettings: settings, forMediaType: .audio) else {
        throw ExportFailure("E_CODEC_UNSUPPORTED", "No reverse audio encoder")
      }
      let input = AVAssetWriterInput(mediaType: .audio, outputSettings: settings, sourceFormatHint: pcm.format)
      guard writer.canAdd(input) else { throw ExportFailure("E_CODEC_UNSUPPORTED", "No reverse audio encoder") }
      writer.add(input)
      return input
    }
    guard !ExportDestination.exists(partial) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Partial output already exists")
    }
    let started = writer.startWriting()
    let error = writer.error as NSError?
    ownsPartial = started || (error?.code != AVError.fileAlreadyExists.rawValue && ExportDestination.exists(partial))
    guard started else { throw MediaPipeline.failure(writer.error) }
    writer.startSession(atSourceTime: .zero)

    let videoProgress = VideoProgress()
    async let audioCount = writeAudio(pcm, input: audioInput, writer: writer, videoProgress: videoProgress)
    try await writeVideo(frames, asset: asset, track: video, settings: decodeSettings, anchors: anchors,
                         trackStart: trackStart, input: videoInput, writer: writer,
                         videoProgress: videoProgress, progress: progress)
    guard try await audioCount == (pcm?.count ?? 0) else {
      throw ExportFailure("E_ENCODER", "Reverse PCM frame count mismatch")
    }
    writer.endSession(atSourceTime: time(window.length))
    try await finish(writer)
    try await verify(partial, frames: frames, window: window, hasAudio: pcm != nil)
    completed = true
    return frames.count
  }

  private static func syncTimes(_ asset: AVAsset, _ track: AVAssetTrack, through end: Int64) async throws -> [CMTime] {
    var sync: [CMTime] = []
    try await Pull(asset, track, settings: nil).read { sample in
      let flags = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]]
      if flags?.first?[kCMSampleAttachmentKey_NotSync as String] as? Bool != true {
        if try ptsUs(sample) >= end { return false }
        sync.append(CMSampleBufferGetPresentationTimeStamp(sample))
      }
      return true
    }
    return sync.sorted()
  }

  private static func lookBehind(_ anchors: [CMTime], from us: Int64, trackStart: CMTime) -> CMTime? {
    // Start one sync sample earlier to retain references into the preceding open GOP.
    guard let last = anchors.lastIndex(where: { $0 <= time(us) }), last > 0 else { return nil }
    let start = anchors[last - 1]
    return start > trackStart ? start : nil
  }

  private static func videoSettings(dimensions: CMVideoDimensions, visibleWidth: Int, visibleHeight: Int,
                                    extensions: NSDictionary) -> [String: Any] {
    var settings: [String: Any] = [
      AVVideoCodecKey: AVVideoCodecType.h264,
      AVVideoWidthKey: Int(dimensions.width),
      AVVideoHeightKey: Int(dimensions.height),
      AVVideoCompressionPropertiesKey: [
        AVVideoAverageBitRateKey: ReverseMath.videoBitrate(width: visibleWidth, height: visibleHeight),
        AVVideoAllowFrameReorderingKey: false,
        AVVideoMaxKeyFrameIntervalKey: 1,
      ],
    ]
    // Some legal SDR descriptions lack one of the three color tags. Preserve the
    // decoder's pixel-buffer attachments in that case instead of substituting tags.
    if let primaries = extensions[kCVImageBufferColorPrimariesKey] as? String,
       let transfer = extensions[kCVImageBufferTransferFunctionKey] as? String,
       let matrix = extensions[kCVImageBufferYCbCrMatrixKey] as? String {
      settings[AVVideoColorPropertiesKey] = [
        AVVideoColorPrimariesKey: primaries, AVVideoTransferFunctionKey: transfer, AVVideoYCbCrMatrixKey: matrix,
      ]
    }
    func number(_ dictionary: NSDictionary, _ key: CFString) -> NSNumber? {
      guard let value = dictionary[key] as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(),
            value.doubleValue.isFinite else { return nil }
      return value
    }
    if let aspect = extensions[kCVImageBufferPixelAspectRatioKey] as? NSDictionary,
       let horizontal = number(aspect, kCVImageBufferPixelAspectRatioHorizontalSpacingKey) as? UInt32,
       let vertical = number(aspect, kCVImageBufferPixelAspectRatioVerticalSpacingKey) as? UInt32,
       horizontal > 0, vertical > 0 {
      settings[AVVideoPixelAspectRatioKey] = [
        AVVideoPixelAspectRatioHorizontalSpacingKey: horizontal,
        AVVideoPixelAspectRatioVerticalSpacingKey: vertical,
      ]
    }
    if let aperture = extensions[kCVImageBufferCleanApertureKey] as? NSDictionary,
       let width = number(aperture, kCVImageBufferCleanApertureWidthKey), width.doubleValue > 0,
       let height = number(aperture, kCVImageBufferCleanApertureHeightKey), height.doubleValue > 0,
       let horizontal = number(aperture, kCVImageBufferCleanApertureHorizontalOffsetKey),
       let vertical = number(aperture, kCVImageBufferCleanApertureVerticalOffsetKey) {
      settings[AVVideoCleanApertureKey] = [
        AVVideoCleanApertureWidthKey: width,
        AVVideoCleanApertureHeightKey: height,
        AVVideoCleanApertureHorizontalOffsetKey: horizontal,
        AVVideoCleanApertureVerticalOffsetKey: vertical,
      ]
    }
    return settings
  }

  private static func writeVideo(_ frames: [ReverseMath.Frame], asset: AVAsset, track: AVAssetTrack,
                                 settings: [String: Any], anchors: [CMTime], trackStart: CMTime,
                                 input: AVAssetWriterInput, writer: AVAssetWriter,
                                 videoProgress: VideoProgress, progress: Progress) async throws {
    defer { if writer.status == .writing { input.markAsFinished() } }
    for low in stride(from: 0, to: frames.count, by: chunkSize) {
      try Task.checkCancellation()
      let chunk = frames[low..<min(low + chunkSize, frames.count)]
      let wanted = Set(chunk.map(\.sourcePtsUs))
      let start = lookBehind(anchors, from: chunk.last!.sourcePtsUs, trackStart: trackStart)
      var images: [Int64: CVImageBuffer] = [:]
      try await Pull(asset, track, settings: settings, start: start).read { sample in
        let pts = try ptsUs(sample)
        videoProgress.record()
        if wanted.contains(pts) {
          guard let image = sample.imageBuffer, images.updateValue(image, forKey: pts) == nil else {
            throw ExportFailure("E_INPUT_UNREADABLE", "Invalid reverse decoded picture")
          }
        }
        return images.count < chunk.count
      }
      guard images.count == chunk.count else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Reverse decode missed a requested frame")
      }
      for frame in chunk {
        try await ready(input, writer)
        var timing = CMSampleTimingInfo(duration: time(frame.durationUs),
                                        presentationTimeStamp: time(frame.ptsUs), decodeTimeStamp: .invalid)
        var retimed: CMSampleBuffer?
        guard let image = images.removeValue(forKey: frame.sourcePtsUs) else {
          throw ExportFailure("E_INPUT_UNREADABLE", "Missing reverse decoded picture")
        }
        var description: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image,
                formatDescriptionOut: &description) == noErr, let description,
              CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: image,
                formatDescription: description, sampleTiming: &timing, sampleBufferOut: &retimed) == noErr,
              let retimed, input.append(retimed) else { throw MediaPipeline.failure(writer.error) }
        videoProgress.record()
      }
      progress(0.15 + 0.8 * Double(min(low + chunkSize, frames.count)) / Double(frames.count))
    }
  }

  private static func readPCM(_ asset: AVAsset, _ track: AVAssetTrack, window: ReverseMath.Window,
                              scratch: URL) async throws -> PCM? {
    guard let description = try await track.load(.formatDescriptions).first,
          let source = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read reverse audio format")
    }
    let rate = Int(source.mSampleRate)
    let channels = Int(source.mChannelsPerFrame)
    guard rate > 0 && rate <= 192_000 && channels > 0 && channels <= 8 else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported reverse PCM format")
    }
    let range = ReverseMath.audioFrames(window: window, sampleRate: rate)
    guard range.count > 0 else { return nil }
    let bytesPerFrame = 2 * channels
    let url = scratch.appendingPathComponent("audio.pcm")
    guard FileManager.default.createFile(atPath: url.path, contents: nil) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot stage reverse PCM")
    }
    let file = try FileHandle(forWritingTo: url)
    defer { try? file.close() }
    try file.truncate(atOffset: UInt64(range.count) * UInt64(bytesPerFrame))
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
      AVSampleRateKey: rate,
      AVNumberOfChannelsKey: channels,
    ]
    let start = window.inUs == 0 ? nil : time(max(0, window.inUs - 100_000))
    var pcmFormat: CMAudioFormatDescription?
    let trackRange = try await track.load(.timeRange)
    if time(window.inUs) < trackRange.end && time(window.outUs) > trackRange.start {
      try await Pull(asset, track, settings: settings, start: start).read { sample in
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        guard pts.isNumeric, let format = CMSampleBufferGetFormatDescription(sample),
              let stream = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
              Int(stream.mBytesPerFrame) == bytesPerFrame, stream.mSampleRate == Double(rate),
              let sourceData = CMSampleBufferGetDataBuffer(sample) else {
          throw ExportFailure("E_INPUT_UNREADABLE", "Invalid reverse PCM buffer")
        }
        pcmFormat = format
        let sourceStart = CMTimeConvertScale(pts, timescale: Int32(rate), method: .roundHalfAwayFromZero).value
        let first = max(range.first, sourceStart)
        let last = min(range.first + range.count, sourceStart + Int64(CMSampleBufferGetNumSamples(sample)))
        if first < last {
          var block = Data(count: Int(last - first) * bytesPerFrame)
          let status = block.withUnsafeMutableBytes { bytes in
            CMBlockBufferCopyDataBytes(sourceData, atOffset: Int(first - sourceStart) * bytesPerFrame,
              dataLength: bytes.count, destination: bytes.baseAddress!)
          }
          guard status == noErr else { throw ExportFailure("E_INPUT_UNREADABLE", "Cannot copy reverse PCM") }
          try file.seek(toOffset: UInt64(first - range.first) * UInt64(bytesPerFrame))
          try file.write(contentsOf: block)
        }
        return last < range.first + range.count
      }
    }
    let format: CMAudioFormatDescription
    if let pcmFormat {
      format = pcmFormat
    } else if let silence = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(rate),
                                          channels: AVAudioChannelCount(channels), interleaved: true) {
      format = silence.formatDescription
    } else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot describe reverse PCM")
    }
    return PCM(format: format, rate: rate, channels: channels, count: Int(range.count), url: url)
  }

  private static func writeAudio(_ pcm: PCM?, input: AVAssetWriterInput?, writer: AVAssetWriter,
                                 videoProgress: VideoProgress) async throws -> Int {
    guard let pcm, let input else { return 0 }
    defer { if writer.status == .writing { input.markAsFinished() } }
    let frameSize = 2 * pcm.channels
    let file = try FileHandle(forReadingFrom: pcm.url)
    defer { try? file.close() }
    var written = 0
    while written < pcm.count {
      let count = min(4096, pcm.count - written)
      try await ready(input, writer, videoProgress: videoProgress)
      var block: CMBlockBuffer?
      guard CMBlockBufferCreateWithMemoryBlock(allocator: kCFAllocatorDefault, memoryBlock: nil,
        blockLength: count * frameSize, blockAllocator: kCFAllocatorDefault, customBlockSource: nil,
        offsetToData: 0, dataLength: count * frameSize, flags: kCMBlockBufferAssureMemoryNowFlag,
        blockBufferOut: &block) == noErr, let block else { throw MediaPipeline.failure(nil) }
      var destination: UnsafeMutablePointer<Int8>?
      guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: nil,
                                       dataPointerOut: &destination) == noErr, let destination else {
        throw MediaPipeline.failure(nil)
      }
      try file.seek(toOffset: UInt64(pcm.count - written - count) * UInt64(frameSize))
      guard let reversedBlock = try file.read(upToCount: count * frameSize),
            reversedBlock.count == count * frameSize else {
        throw ExportFailure("E_ENCODER", "Incomplete reverse PCM")
      }
      reversedBlock.withUnsafeBytes { bytes in
        for index in 0..<count {
          let source = (count - 1 - index) * frameSize
          UnsafeMutableRawPointer(destination).advanced(by: index * frameSize)
            .copyMemory(from: bytes.baseAddress!.advanced(by: source), byteCount: frameSize)
        }
      }
      var frameBytes = frameSize
      var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: Int32(pcm.rate)),
        presentationTimeStamp: CMTime(value: Int64(written), timescale: Int32(pcm.rate)), decodeTimeStamp: .invalid)
      var sample: CMSampleBuffer?
      guard CMSampleBufferCreateReady(allocator: kCFAllocatorDefault, dataBuffer: block, formatDescription: pcm.format,
        sampleCount: count, sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 1,
        sampleSizeArray: &frameBytes, sampleBufferOut: &sample) == noErr, let sample, input.append(sample) else {
        throw MediaPipeline.failure(writer.error)
      }
      written += count
    }
    return written
  }

  private static func ready(_ input: AVAssetWriterInput, _ writer: AVAssetWriter,
                            videoProgress: VideoProgress? = nil) async throws {
    let start = ProcessInfo.processInfo.systemUptime
    while !input.isReadyForMoreMediaData {
      guard writer.status == .writing else { throw MediaPipeline.failure(writer.error) }
      let stalled = videoProgress?.hasStalled(since: start) ??
        (ProcessInfo.processInfo.systemUptime - start >= stallSeconds)
      if stalled {
        throw MediaPipeline.failure(writer.error)
      }
      try await Task.sleep(nanoseconds: 2_000_000)
    }
    try Task.checkCancellation()
  }

  private static func finish(_ writer: AVAssetWriter) async throws {
    writer.finishWriting {}
    let deadline = ProcessInfo.processInfo.systemUptime + stallSeconds
    while writer.status == .writing {
      guard ProcessInfo.processInfo.systemUptime < deadline else {
        throw ExportFailure("E_ENCODER", "Reverse encoder did not finalize")
      }
      try await Task.sleep(nanoseconds: 2_000_000)
    }
    guard writer.status == .completed else { throw MediaPipeline.failure(writer.error) }
  }

  private static func verify(_ url: URL, frames: [ReverseMath.Frame], window: ReverseMath.Window, hasAudio: Bool) async throws {
    do {
      let asset = AVURLAsset(url: url)
      let videos = try await asset.loadTracks(withMediaType: .video)
      let audios = try await asset.loadTracks(withMediaType: .audio)
      guard videos.count == 1, let video = videos.first, audios.count == (hasAudio ? 1 : 0) else {
        throw ExportFailure("E_ENCODER", "Reverse MP4 track count mismatch")
      }
      var times: [Int64] = []
      try await Pull(asset, video, settings: nil).read { sample in
        times.append(try ptsUs(sample))
        let flags = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[String: Any]]
        if flags?.first?[kCMSampleAttachmentKey_NotSync as String] as? Bool == true {
          throw ExportFailure("E_ENCODER", "Reverse MP4 has a non-intra sample")
        }
        return true
      }
      let duration = try await video.load(.timeRange).duration
      guard times.first == 0, ReverseMath.outputMatches(frames, writtenPtsUs: times),
            duration.isNumeric, abs(CMTimeConvertScale(duration, timescale: 1_000_000,
              method: .roundHalfAwayFromZero).value - window.length) <= ReverseMath.ptsToleranceUs else {
        throw ExportFailure("E_ENCODER", "Reverse MP4 video timing mismatch")
      }
    } catch {
      try Task.checkCancellation()
      throw MediaPipeline.failure(error)
    }
  }

  private static func ptsUs(_ sample: CMSampleBuffer) throws -> Int64 {
    let stamp = CMSampleBufferGetPresentationTimeStamp(sample)
    guard stamp.isNumeric else { throw ExportFailure("E_INPUT_UNREADABLE", "Invalid reverse source PTS") }
    // Use the reader's presentation timestamp, rounded to the nearest microsecond.
    let rounded = CMTimeConvertScale(stamp, timescale: 1_000_000, method: .roundHalfAwayFromZero)
    if stamp.value < 0, CMTimeSubtract(stamp, rounded) == CMTime(value: 1, timescale: 2_000_000) {
      return rounded.value + 1
    }
    return rounded.value
  }

  private static func time(_ us: Int64) -> CMTime { CMTime(value: us, timescale: 1_000_000) }
}

