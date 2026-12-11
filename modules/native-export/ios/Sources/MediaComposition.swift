import AVFoundation
import CoreImage

// Built on the preparation task and handed off to the controller without further mutation.
struct MediaComposition: @unchecked Sendable {
  let asset: AVMutableComposition
  let video: AVMutableVideoComposition
  let audio: AVMutableAudioMix
  let duration: CMTime

  private struct Tracks {
    let asset: AVURLAsset
    let video: AVAssetTrack?
    let audio: AVAssetTrack?
  }

  static func build(_ plan: RenderPlan, scratch: URL? = nil) async throws -> MediaComposition {
    let duration = time(plan.output.durationSec)
    var tracks: [String: Tracks] = [:]
    for item in plan.video {
      let input = try await probe(item.uri, cache: &tracks)
      guard input.video != nil else { throw missingInput(item.uri) }
    }
    let audioLayers = (scratch == nil ? [] : plan.audio).map { $0.compactMap { TimeMap.clip($0, to: plan.output.durationSec) } }
    for item in audioLayers.joined() {
      let input = try await probe(item.uri, cache: &tracks)
      guard input.audio != nil || input.video != nil else { throw missingInput(item.uri) }
    }

    let asset = AVMutableComposition()
    let videoTrack = try track(in: asset, type: .video)
    let video = AVMutableVideoComposition()
    let output = plan.output
    video.renderSize = CGSize(width: output.width, height: output.height)
    video.frameDuration = CMTime(value: 1, timescale: CMTimeScale(output.fps))
    video.sourceTrackIDForFrameTiming = kCMPersistentTrackID_Invalid
    video.customVideoCompositorClass = PlanCompositor.self
    video.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
    video.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
    video.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2

    let background = CIImage(color: CIColor(cgColor: output.background.cgColor))
      .composited(over: CIImage(color: .black))
    let texts = try plan.texts.filter { TextBox.hasText($0.text) && $0.window.start < output.durationSec }.map {
      try Task.checkCancellation()
      guard let bitmap = TextBitmap($0, outputHeight: video.renderSize.height) else {
        throw ExportFailure("E_ENCODER", "Could not rasterize an export title")
      }
      return bitmap
    }
    // One immutable cube per table for the whole export.
    let cubes = plan.luts.mapValues(LutCodec.cubeData)
    func instruction(_ start: CMTime, _ end: CMTime, _ source: PlanInstruction.Source?,
                     segment: Segment? = nil, requiresFrame: Bool = false) -> PlanInstruction {
      PlanInstruction(range: CMTimeRange(start: start, end: end), source: source, geom: segment?.geom,
                      cube: segment?.look.flatMap { cubes[$0.lutId] }, opacity: segment?.opacity,
                      transform: segment?.transform, background: background, texts: texts, requiresFrame: requiresFrame)
    }

    var cursor = CMTime.zero
    var instructions: [PlanInstruction] = []
    var lastFrameRanges: [String: CMTimeRange] = [:]
    let segments = plan.video.compactMap { segment -> Segment? in
      guard var clipped = TimeMap.clip(segment, to: output.durationSec) else { return nil }
      clipped.opacity = segment.opacity
      return clipped
    }
    for (index, item) in segments.enumerated() {
      try Task.checkCancellation()
      guard let input = tracks[item.uri], let source = input.video else { throw missingInput(item.uri) }
      // A frozen segment plays up to the freeze point, if that is after its start, then holds one frame.
      let freeze = FreezeMath.timing(item, output.durationSec)
      var playing: Segment? = item
      var holdStartUs: Int64 = 0
      if let freeze, let at = item.freezeAt {
        playing = TimeMap.clip(item, to: max(at, item.start))
        holdStartUs = freeze.holdStartUs
        // A part with less than 1 µs of source has nothing to play, so the hold covers it.
        if let part = playing,
           TimeMap.microseconds(part.sourceOut) <= TimeMap.microseconds(part.sourceIn) {
          playing = nil
          holdStartUs = TimeMap.microseconds(item.start)
        }
      }

      if let part = playing, let inserted = try await insert(part, from: source, into: videoTrack) {
        let played = outputRange(inserted)
        if played.start > cursor { instructions.append(instruction(cursor, played.start, nil)) }
        let transform = try await orientation(of: source, uri: part.uri)
        instructions.append(instruction(played.start, played.end, .track(videoTrack.trackID, transform),
                                        segment: part))
        cursor = played.end

        let nextStart = index + 1 < segments.count ? segments[index + 1].start : nil
        if let hold = TimeMap.eofHoldRange(part, inserted: inserted, nextStart: nextStart,
                                           duration: output.durationSec) {
          let end = CMTime(value: hold.upperBound, timescale: 1_000_000)
          do {
            let frame = try await lastFrameRange(of: source, uri: part.uri, cache: &lastFrameRanges)
            try Task.checkCancellation()
            try videoTrack.insertTimeRange(frame, of: source, at: cursor)
            videoTrack.scaleTimeRange(CMTimeRange(start: cursor, duration: frame.duration), toDuration: end - cursor)
          } catch let error as CancellationError {
            throw error
          } catch {
            throw missingInput(part.uri)
          }
          // The hold reuses the segment's orientation, geometry and look.
          instructions.append(instruction(cursor, end, .track(videoTrack.trackID, transform), segment: part))
          cursor = end
        }
      }

      // Without a held frame (the source had not started at that instant) the hold stays background.
      if let freeze, let frame = try await heldRange(of: source, uri: item.uri, at: freeze.sourceUs) {
        let start = max(cursor, CMTime(value: holdStartUs, timescale: 1_000_000))
        let end = CMTime(value: freeze.holdEndUs, timescale: 1_000_000)
        guard end > start else { continue }
        if start > cursor { instructions.append(instruction(cursor, start, nil)) }
        let transform = try await orientation(of: source, uri: item.uri)
        try Task.checkCancellation()
        do {
          // The same track stretch as the EOF hold, so no still image or temporary file is involved.
          try videoTrack.insertTimeRange(frame, of: source, at: start)
          videoTrack.scaleTimeRange(CMTimeRange(start: start, duration: frame.duration), toDuration: end - start)
        } catch {
          throw missingInput(item.uri)
        }
        instructions.append(instruction(start, end, .track(videoTrack.trackID, transform), segment: item,
                                        requiresFrame: true))
        cursor = end
      }
    }
    if cursor < duration {
      videoTrack.insertEmptyTimeRange(CMTimeRange(start: cursor, end: duration))
      instructions.append(instruction(cursor, duration, nil))
    }
    video.instructions = instructions

    let audio = AVMutableAudioMix()
    guard let scratch else {
      return MediaComposition(asset: asset, video: video, audio: audio, duration: duration)
    }
    var mix: [AVAudioMixInputParameters] = []
    for layer in audioLayers {
      let audible = layer.filter { $0.gain > 0 && tracks[$0.uri]?.audio != nil }
      if audible.isEmpty { continue }
      mix.append(try await audioTrack(audible, assets: tracks, in: asset, offset: 0))
      // AudioMix volumes are capped at unity. A second copy adds the remaining gain for 1 < gain <= 2.
      let boosted = audible.filter { $0.gain > 1 }
      if !boosted.isEmpty {
        mix.append(try await audioTrack(boosted, assets: tracks, in: asset, offset: 1))
      }
    }
    // The bed supplies actual PCM across the entire timeline, including gaps and video-only inputs.
    try Task.checkCancellation()
    try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
    let bed = scratch.appendingPathComponent("silence.caf")
    try addSilence(at: bed, duration: duration)
    let silence = AVURLAsset(url: bed)
    guard let silentSource = try await silence.loadTracks(withMediaType: .audio).first else {
      throw ExportFailure("E_ENCODER", "Could not read the generated audio bed")
    }
    try track(in: asset, type: .audio).insertTimeRange(CMTimeRange(start: .zero, duration: duration),
                                                      of: silentSource, at: .zero)
    audio.inputParameters = mix
    return MediaComposition(asset: asset, video: video, audio: audio, duration: duration)
  }

  private static func probe(_ uri: String, cache: inout [String: Tracks]) async throws -> Tracks {
    try Task.checkCancellation()
    if let cached = cache[uri] { return cached }
    let url = uri.hasPrefix("/") ? URL(fileURLWithPath: uri) : URL(string: uri)
    guard let url, url.isFileURL, FileManager.default.isReadableFile(atPath: url.path) else {
      throw missingInput(uri)
    }
    do {
      let asset = AVURLAsset(url: url)
      guard try await asset.load(.isReadable) else { throw missingInput(uri) }
      let tracks = try await asset.load(.tracks)
      let result = Tracks(asset: asset, video: tracks.first { $0.mediaType == .video },
                          audio: tracks.first { $0.mediaType == .audio })
      cache[uri] = result
      return result
    } catch {
      throw missingInput(uri)
    }
  }

  private static func track(in asset: AVMutableComposition, type: AVMediaType) throws -> AVMutableCompositionTrack {
    guard let track = asset.addMutableTrack(withMediaType: type, preferredTrackID: kCMPersistentTrackID_Invalid) else {
      throw ExportFailure("E_ENCODER", "Could not allocate a composition track")
    }
    return track
  }

  private static func audioTrack(_ segments: [Segment], assets: [String: Tracks],
                                 in composition: AVMutableComposition, offset: Float) async throws -> AVAudioMixInputParameters {
    let target = try track(in: composition, type: .audio)
    let parameters = AVMutableAudioMixInputParameters(track: target)
    parameters.audioTimePitchAlgorithm = .spectral
    for segment in segments {
      try Task.checkCancellation()
      guard let source = assets[segment.uri]?.audio else { throw missingInput(segment.uri) }
      guard let inserted = try await insert(segment, from: source, into: target) else { continue }
      parameters.setVolume(min(1, segment.gain - offset), at: outputRange(inserted).start)
    }
    return parameters
  }

  // Returns the inserted mapping, or nil for a skipped or rounded-empty span.
  private static func insert(_ segment: Segment, from source: AVAssetTrack,
                             into target: AVMutableCompositionTrack) async throws -> TimeMap.InsertRange? {
    do {
      let (startUs, endUs) = microsecondBounds(try await source.load(.timeRange))
      guard let range = try TimeMap.insertRange(segment, availableStartUs: startUs, availableEndUs: endUs) else {
        return nil
      }
      let sourceRange = CMTimeRange(start: CMTime(value: range.sourceInUs, timescale: 1_000_000),
                                    end: CMTime(value: range.sourceOutUs, timescale: 1_000_000))
      let output = outputRange(range)
      try target.insertTimeRange(sourceRange, of: source, at: output.start)
      target.scaleTimeRange(CMTimeRange(start: output.start, duration: sourceRange.duration), toDuration: output.duration)
      return range
    } catch {
      throw missingInput(segment.uri)
    }
  }

  // The whole microseconds that lie inside the track's time range.
  private static func microsecondBounds(_ range: CMTimeRange) -> (Int64, Int64) {
    (CMTimeConvertScale(range.start, timescale: 1_000_000, method: .roundTowardPositiveInfinity).value,
     CMTimeConvertScale(range.end, timescale: 1_000_000, method: .roundTowardZero).value)
  }

  // The source range a freeze at `sourceUs` stretches, or nil when the track had not started by then.
  // A frame that should exist but cannot be located fails the export.
  private static func heldRange(of source: AVAssetTrack, uri: String, at sourceUs: Int64) async throws -> CMTimeRange? {
    let available: CMTimeRange
    do {
      available = try await source.load(.timeRange)
    } catch {
      throw missingInput(uri)
    }
    let (startUs, endUs) = microsecondBounds(available)
    if sourceUs < startUs { return nil }
    guard let range = FreezeMath.sourceRange(sourceUs, startUs, endUs) else { throw missingInput(uri) }
    return CMTimeRange(start: CMTime(value: range.startUs, timescale: 1_000_000),
                       end: CMTime(value: range.endUs, timescale: 1_000_000))
  }

  private static func orientation(of source: AVAssetTrack, uri: String) async throws -> CGAffineTransform {
    do {
      return try await source.load(.preferredTransform)
    } catch {
      throw missingInput(uri)
    }
  }

  private static func outputRange(_ range: TimeMap.InsertRange) -> CMTimeRange {
    CMTimeRange(start: CMTime(value: range.outputStartUs, timescale: 1_000_000),
                duration: CMTime(value: range.outputUs, timescale: 1_000_000))
  }

  private static func lastFrameRange(of source: AVAssetTrack, uri: String,
                                     cache: inout [String: CMTimeRange]) async throws -> CMTimeRange {
    if let cached = cache[uri] { return cached }
    // The hold uses the same decoder, SDR conversion and layout as played frames.
    guard let range = TimeMap.eofHoldSourceRange(try await source.load(.timeRange)) else {
      throw missingInput(uri)
    }
    cache[uri] = range
    return range
  }

  private static func addSilence(at url: URL, duration: CMTime) throws {
    let rate = 48_000.0
    guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate,
                                     channels: 1, interleaved: true),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000),
          let samples = buffer.int16ChannelData else {
      throw ExportFailure("E_ENCODER", "Could not allocate the audio bed")
    }
    samples[0].initialize(repeating: 0, count: Int(buffer.frameCapacity))
    let file = try AVAudioFile(forWriting: url, settings: format.settings,
                               commonFormat: .pcmFormatInt16, interleaved: true)
    var frames = CMTimeConvertScale(duration, timescale: 48_000, method: .roundTowardPositiveInfinity).value
    while frames > 0 {
      try Task.checkCancellation()
      buffer.frameLength = AVAudioFrameCount(min(Int64(buffer.frameCapacity), frames))
      try file.write(from: buffer)
      frames -= Int64(buffer.frameLength)
    }
  }

  private static func time(_ seconds: Double) -> CMTime {
    CMTime(value: TimeMap.microseconds(seconds), timescale: 1_000_000)
  }

  private static func missingInput(_ uri: String) -> ExportFailure {
    ExportFailure("E_INPUT_UNREADABLE", "Cannot read the required track from \(uri)")
  }
}
