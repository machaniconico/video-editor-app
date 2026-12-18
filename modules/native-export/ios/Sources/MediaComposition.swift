import AVFoundation
import CoreImage

// Built on the preparation task and handed off to the controller without further mutation.
struct MediaComposition: @unchecked Sendable {
  let asset: AVMutableComposition
  let video: AVMutableVideoComposition
  let audio: AVMutableAudioMix
  let duration: CMTime
  // One per tapped audio track copy (audio.eq). The pipeline checks their failure flags.
  var audioFx: [AudioFxTap] = []
  var proxyToneMapping = false

  // How the audio bed is laid. `.export` is the original behavior of both existing callers.
  enum AudioMode {
    // One silent PCM file covering the whole duration (written to the scratch directory).
    case export
    // Realtime preview: one short silent file inserted repeatedly up to the duration, so playback
    // never writes a bed as long as the timeline.
    case playback
  }

  private static let playbackBedSeconds: Int64 = 10

  private struct Tracks {
    let asset: AVURLAsset
    let video: AVAssetTrack?
    let audio: AVAssetTrack?
    var reorders = false
  }

  static func build(_ plan: RenderPlan, scratch: URL? = nil, audioMode: AudioMode = .export) async throws -> MediaComposition {
    let duration = time(plan.output.durationSec)
    var tracks: [String: Tracks] = [:]
    for item in plan.video {
      let input = try await probe(item.uri, cache: &tracks)
      guard input.video != nil else { throw missingInput(item.uri) }
    }
    // Video layers 1... (layer.multi) are read the same way. Empty for a single-layer plan.
    for item in plan.overlays.joined() {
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
    let stickers = try plan.stickers.filter { TextBox.hasText($0.emoji) && $0.window.start < output.durationSec }.map {
      try Task.checkCancellation()
      guard let bitmap = StickerBitmap($0, outputHeight: video.renderSize.height) else {
        throw ExportFailure("E_ENCODER", "Could not rasterize an export sticker")
      }
      return bitmap
    }
    // One immutable cube per table for the whole export.
    let cubes = plan.luts.mapValues(LutCodec.cubeData)
    func instruction(_ start: CMTime, _ end: CMTime, _ source: PlanInstruction.Source?,
                     segment: Segment? = nil, requiresFrame: Bool = false) -> PlanInstruction {
      PlanInstruction(range: CMTimeRange(start: start, end: end), source: source, geom: segment?.geom,
                      cube: segment?.look.flatMap { cubes[$0.lutId] }, chroma: segment?.chroma,
                      opacity: segment?.opacity,
                      transform: segment?.transform, background: background, texts: texts, stickers: stickers,
                      requiresFrame: requiresFrame, blend: segment?.blend, masks: segment?.masks, polyMasks: segment?.polyMasks, blur: segment?.blur)
    }

    var lastFrameRanges: [String: CMTimeRange] = [:]
    // One video layer on its own composition track: contiguous instructions from 0 to the duration,
    // with `source == nil` over its gaps. Transitions are added afterwards, for layer 0 only.
    func layerInstructions(_ items: [Segment], into layerTrack: AVMutableCompositionTrack) async throws -> [PlanInstruction] {
      var cursor = CMTime.zero
      var instructions: [PlanInstruction] = []
      let segments = items.compactMap { segment -> Segment? in
        guard var clipped = TimeMap.clip(segment, to: output.durationSec) else { return nil }
        clipped.opacity = segment.opacity
        return clipped
      }
      let slots = LayerMath.trackSlots(segments.map { tracks[$0.uri]?.reorders ?? false })
      var layerTracks = [layerTrack]
      for (index, item) in segments.enumerated() {
        try Task.checkCancellation()
        guard let input = tracks[item.uri], let source = input.video else { throw missingInput(item.uri) }
        if slots[index] == layerTracks.count { layerTracks.append(try track(in: asset, type: .video)) }
        let videoTrack = layerTracks[slots[index]]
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
        layerTrack.insertEmptyTimeRange(CMTimeRange(start: min(cursor, layerTrack.timeRange.end), end: duration))
        instructions.append(instruction(cursor, duration, nil))
      }
      return instructions
    }
    var instructions = try await layerInstructions(plan.video, into: videoTrack)
    if plan.video.contains(where: { $0.transitionIn != nil }) {
      var priorTrack: AVMutableCompositionTrack?
      var fades: [(range: CMTimeRange, fade: PlanInstruction.Fade)] = []
      for (index, item) in plan.video.enumerated() {
        try Task.checkCancellation()
        guard let transition = item.transitionIn,
              let window = TransitionMath.windowUs(item, duration: output.durationSec) else { continue }
        let range = CMTimeRange(start: CMTime(value: window.lowerBound, timescale: 1_000_000),
                                end: CMTime(value: window.upperBound, timescale: 1_000_000))
        var held: (picture: PlanInstruction, at: Double)?
        if case let .held(previous, at) = TransitionMath.prior(plan.video, index: index) {
          let prior = plan.video[previous]
          guard let source = tracks[prior.uri]?.video else { throw missingInput(prior.uri) }
          if let frame = try await heldRange(of: source, uri: prior.uri, at: TransitionMath.heldSourceUs(prior)) {
            let target = try priorTrack ?? track(in: asset, type: .video)
            priorTrack = target
            let transform = try await orientation(of: source, uri: prior.uri)
            do {
              try target.insertTimeRange(frame, of: source, at: range.start)
              target.scaleTimeRange(CMTimeRange(start: range.start, duration: frame.duration),
                                    toDuration: range.duration)
            } catch {
              throw missingInput(prior.uri)
            }
            held = (instruction(range.start, range.end, .track(target.trackID, transform), segment: prior), at)
          }
        }
        fades.append((range, PlanInstruction.Fade(start: item.start, duration: transition.durationSec,
                                                 held: held, type: transition.type)))
      }
      instructions = split(instructions, across: fades)
    }
    // Layers 1... each get their own composition track, after layer 0 and its held track (SPEC 7.2).
    if !plan.overlays.isEmpty {
      var overlayLayers: [[PlanInstruction]] = []
      for items in plan.overlays {
        try Task.checkCancellation()
        let target = try track(in: asset, type: .video)
        overlayLayers.append(try await layerInstructions(items, into: target))
      }
      instructions = stack(instructions, overlays: overlayLayers)
    }
    video.instructions = instructions

    let audio = AVMutableAudioMix()
    guard let scratch else {
      return MediaComposition(asset: asset, video: video, audio: audio, duration: duration)
    }
    try FileManager.default.createDirectory(at: scratch, withIntermediateDirectories: false)
    let stereo = StereoPanSource(scratch: scratch)
    var mix: [AVAudioMixInputParameters] = []
    var taps: [AudioFxTap] = []
    for layer in audioLayers {
      let audible = layer.filter { $0.gain > 0 && tracks[$0.uri]?.audio != nil }
      if audible.isEmpty { continue }
      mix.append(try await audioTrack(audible, assets: tracks, in: asset, stereo: stereo, offset: 0, taps: &taps))
      // AudioMix volumes are capped at unity. A second copy adds the remaining gain for 1 < gain <= 2.
      let boosted = audible.filter { $0.gain > 1 }
      if !boosted.isEmpty {
        mix.append(try await audioTrack(boosted, assets: tracks, in: asset, stereo: stereo, offset: 1, taps: &taps))
      }
    }
    // The bed supplies actual PCM across the entire timeline, including gaps and video-only inputs.
    try Task.checkCancellation()
    let bed = scratch.appendingPathComponent("silence.caf")
    switch audioMode {
    case .export:
      try addSilence(at: bed, duration: duration)
      let silence = AVURLAsset(url: bed)
      guard let silentSource = try await silence.loadTracks(withMediaType: .audio).first else {
        throw ExportFailure("E_ENCODER", "Could not read the generated audio bed")
      }
      try track(in: asset, type: .audio).insertTimeRange(CMTimeRange(start: .zero, duration: duration),
                                                        of: silentSource, at: .zero)
    case .playback:
      try await addRepeatedSilence(at: bed, duration: duration, into: asset)
    }
    audio.inputParameters = mix
    return MediaComposition(asset: asset, video: video, audio: audio, duration: duration, audioFx: taps)
  }

  // A window can span played video, a hold, or a source gap. Apply it to each existing instruction
  // it intersects, leaving the main track and its timing intact.
  private static func split(_ instructions: [PlanInstruction],
                            across fades: [(range: CMTimeRange, fade: PlanInstruction.Fade)]) -> [PlanInstruction] {
    var result: [PlanInstruction] = []
    var index = 0
    for instruction in instructions {
      var cursor = instruction.timeRange.start
      let end = instruction.timeRange.end
      while index < fades.count, fades[index].range.end <= cursor { index += 1 }
      guard index < fades.count, fades[index].range.start < end else {
        result.append(instruction)
        continue
      }
      while cursor < end, index < fades.count, fades[index].range.start < end {
        let (range, fade) = fades[index]
        if cursor < range.start {
          result.append(instruction.slice(from: cursor, to: range.start))
          cursor = range.start
        }
        let boundary = min(end, range.end)
        result.append(instruction.slice(from: cursor, to: boundary, fade: fade))
        cursor = boundary
        if cursor == range.end { index += 1 }
      }
      if cursor < end { result.append(instruction.slice(from: cursor, to: end)) }
    }
    return result
  }

  // Cuts layer 0's instructions at every boundary of every layer. Each piece keeps its fade and carries
  // the overlay pictures (gaps left out) that cover the same span, bottom first.
  private static func stack(_ base: [PlanInstruction], overlays: [[PlanInstruction]]) -> [PlanInstruction] {
    func microseconds(_ time: CMTime) -> Int64 {
      CMTimeConvertScale(time, timescale: 1_000_000, method: .roundHalfAwayFromZero).value
    }
    let layers = ([base] + overlays).map { layer in
      layer.map { microseconds($0.timeRange.start)..<microseconds($0.timeRange.end) }
    }
    return LayerMath.merge(layers).map { slice in
      let bottom = base[slice.indices[0]]
      let above = zip(overlays, slice.indices.dropFirst()).compactMap { layer, index -> PlanInstruction? in
        layer[index].source == nil ? nil : layer[index]
      }
      return bottom.slice(from: CMTime(value: slice.range.lowerBound, timescale: 1_000_000),
                          to: CMTime(value: slice.range.upperBound, timescale: 1_000_000),
                          fade: bottom.fade, overlays: above)
    }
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
      let video = tracks.first { $0.mediaType == .video }
      let result = Tracks(asset: asset, video: video, audio: tracks.first { $0.mediaType == .audio },
                          reorders: try await video?.load(.requiresFrameReordering) ?? false)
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

  // A segment without `fade` keeps the single setVolume, and a track without EQ, ducking or pan gets no tap.
  private static func audioTrack(_ segments: [Segment], assets: [String: Tracks], in composition: AVMutableComposition,
                                 stereo: StereoPanSource, offset: Float, taps: inout [AudioFxTap]) async throws -> AVAudioMixInputParameters {
    let target = try track(in: composition, type: .audio)
    let parameters = AVMutableAudioMixInputParameters(track: target)
    parameters.audioTimePitchAlgorithm = .spectral
    var entries: [AudioFxMath.TapEntry] = []
    var previous: Segment?
    for segment in segments {
      try Task.checkCancellation()
      guard let source = assets[segment.uri]?.audio else { throw missingInput(segment.uri) }
      guard let inserted = try await insert(segment, from: source, into: target, stereo: segment.pan == nil ? nil : stereo) else { continue }
      let volume = min(1, segment.gain - offset)
      if let fade = segment.fade {
        setFade(fade, volume: volume, over: inserted, on: parameters)
      } else {
        parameters.setVolume(volume, at: outputRange(inserted).start)
      }
      // The run test sees the span actually inserted (SPEC 4.4).
      let endUs = inserted.outputStartUs + inserted.outputUs
      let placed = Segment(uri: segment.uri, start: Double(inserted.outputStartUs) / 1_000_000,
                       end: Double(endUs) / 1_000_000, sourceIn: segment.sourceIn, sourceOut: segment.sourceOut,
                       speed: segment.speed, gain: segment.gain, eq: segment.eq, fade: segment.fade)
      entries.append(AudioFxMath.TapEntry(startUs: inserted.outputStartUs, endUs: endUs, eq: segment.eq,
                                          continues: AudioFxMath.continuesRun(previous: previous, current: placed),
                                          duck: segment.duck, pan: segment.pan))
      previous = placed
    }
    if AudioFxMath.needsTap(entries) {
      let context = AudioFxTap(entries: entries)
      parameters.audioTapProcessor = try context.makeTap()
      taps.append(context)
    }
    return parameters
  }

  // The fade as volume over the inserted span: flat pieces as setVolume, sloped ones as ramps (SPEC 7.2).
  private static func setFade(_ fade: AudioFade, volume: Float, over inserted: TimeMap.InsertRange,
                              on parameters: AVMutableAudioMixInputParameters) {
    let fromUs = inserted.outputStartUs
    let toUs = inserted.outputStartUs + inserted.outputUs
    let ramps = AudioFxMath.fadeRamps(fade, from: Double(fromUs) / 1_000_000, to: Double(toUs) / 1_000_000)
    for ramp in ramps {
      let startUs = min(max(TimeMap.microseconds(ramp.start), fromUs), toUs)
      let endUs = min(max(TimeMap.microseconds(ramp.end), fromUs), toUs)
      guard endUs > startUs else { continue }
      let start = CMTime(value: startUs, timescale: 1_000_000)
      let startVolume = Float(Double(volume) * ramp.startGain)
      if ramp.startGain == ramp.endGain {
        parameters.setVolume(startVolume, at: start)
      } else {
        parameters.setVolumeRamp(fromStartVolume: startVolume, toEndVolume: Float(Double(volume) * ramp.endGain),
                                 timeRange: CMTimeRange(start: start, end: CMTime(value: endUs, timescale: 1_000_000)))
      }
    }
  }

  // Returns the inserted mapping, or nil for a skipped or rounded-empty span.
  private static func insert(_ segment: Segment, from source: AVAssetTrack,
                             into target: AVMutableCompositionTrack, stereo: StereoPanSource? = nil) async throws -> TimeMap.InsertRange? {
    do {
      let (startUs, endUs) = microsecondBounds(try await source.load(.timeRange))
      guard let range = try TimeMap.insertRange(segment, availableStartUs: startUs, availableEndUs: endUs) else {
        return nil
      }
      let sourceRange = CMTimeRange(start: CMTime(value: range.sourceInUs, timescale: 1_000_000),
                                    end: CMTime(value: range.sourceOutUs, timescale: 1_000_000))
      let output = outputRange(range)
      let converted = try await stereo?.upmixIfMono(source, range: sourceRange)
      let inputRange = converted == nil ? sourceRange : CMTimeRange(start: .zero, duration: sourceRange.duration)
      try target.insertTimeRange(inputRange, of: converted ?? source, at: output.start)
      target.scaleTimeRange(CMTimeRange(start: output.start, duration: inputRange.duration), toDuration: output.duration)
      return range
    } catch is CancellationError {
      throw CancellationError()
    } catch let error as ExportFailure {
      throw error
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

  // Playback bed: at most `playbackBedSeconds` of silence, inserted back to back until `duration`,
  // so the asset duration equals the plan duration without writing a timeline-long file.
  private static func addRepeatedSilence(at url: URL, duration: CMTime, into asset: AVMutableComposition) async throws {
    let chunkLimit = CMTime(value: playbackBedSeconds * 1_000_000, timescale: 1_000_000)
    let chunk = CMTimeMinimum(duration, chunkLimit)
    try addSilence(at: url, duration: chunk)
    let silence = AVURLAsset(url: url)
    guard let silentSource = try await silence.loadTracks(withMediaType: .audio).first else {
      throw ExportFailure("E_ENCODER", "Could not read the generated audio bed")
    }
    let available = try await silentSource.load(.timeRange).duration
    let piece = CMTimeMinimum(chunk, available)
    guard piece > .zero else { return }
    let bedTrack = try track(in: asset, type: .audio)
    var cursor = CMTime.zero
    while cursor < duration {
      try Task.checkCancellation()
      let length = CMTimeMinimum(piece, duration - cursor)
      try bedTrack.insertTimeRange(CMTimeRange(start: .zero, duration: length), of: silentSource, at: cursor)
      cursor = cursor + length
    }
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

extension MediaComposition {
  // Preserve the source track's presentation times, including variable-rate footage and audio offsets.
  static func proxy(source: String, resolution: Double, quality: String) async throws -> (MediaComposition, Output) {
    var cache: [String: Tracks] = [:]
    let input = try await probe(source, cache: &cache)
    guard let original = input.video else { throw missingInput(source) }
    let duration = try await input.asset.load(.duration)
    guard duration.seconds.isFinite, duration.seconds > 0 else { throw missingInput(source) }
    let (natural, transform, fps) = try await original.load(.naturalSize, .preferredTransform, .nominalFrameRate)
    let rotation = atan2(transform.b, transform.a) * 180 / .pi
    guard let shown = ProxyMath.orientedSize(codedWidth: natural.width, codedHeight: natural.height,
                                             rotationDegrees: rotation),
          let size = ProxyMath.computeProxyDimensions(srcWidth: Double(shown.width), srcHeight: Double(shown.height),
                                                      maxResolution: resolution),
          let bitrate = ProxyMath.computeProxyBitrate(maxResolution: resolution, quality: quality) else {
      throw ExportFailure("E_CODEC_UNSUPPORTED", "Unsupported proxy dimensions")
    }
    try Task.checkCancellation()
    let asset = AVMutableComposition()
    let videoTrack = try track(in: asset, type: .video)
    let range = CMTimeRange(start: .zero, duration: duration)
    func copy(_ sourceTrack: AVAssetTrack, to target: AVMutableCompositionTrack) async throws {
      let available = CMTimeRangeGetIntersection(range, otherRange: try await sourceTrack.load(.timeRange))
      guard available.duration.seconds > 0 else { throw missingInput(source) }
      try target.insertTimeRange(available, of: sourceTrack, at: available.start)
    }
    try await copy(original, to: videoTrack)
    if let audio = input.audio { try await copy(audio, to: track(in: asset, type: .audio)) }

    let video = AVMutableVideoComposition()
    let rate = fps.isFinite && fps > 0 && fps <= 1000 ? Double(fps) : 30
    video.frameDuration = CMTime(seconds: 1 / rate, preferredTimescale: 600000)
    video.sourceTrackIDForFrameTiming = videoTrack.trackID
    video.renderSize = CGSize(width: size.width, height: size.height)
    video.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
    video.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
    video.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
    let bounds = CGRect(origin: .zero, size: natural).applying(transform)
    guard bounds.width > 0, bounds.height > 0 else { throw missingInput(source) }
    let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: videoTrack)
    let upright = transform.concatenating(CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY))
    layer.setTransform(upright.concatenating(CGAffineTransform(scaleX: video.renderSize.width / bounds.width,
                                                               y: video.renderSize.height / bounds.height)), at: .zero)
    let instruction = AVMutableVideoCompositionInstruction()
    instruction.timeRange = range
    instruction.layerInstructions = [layer]
    video.instructions = [instruction]
    let output = Output(width: size.width, height: size.height, fps: max(1, Int(rate.rounded())), videoCodec: "h264",
                        videoBitrate: bitrate, audioBitrate: ProxyMath.audioBitrate, durationSec: duration.seconds,
                        background: RGBA(red: 0, green: 0, blue: 0, alpha: 1))
    return (MediaComposition(asset: asset, video: video, audio: AVMutableAudioMix(), duration: duration,
                             proxyToneMapping: original.hasMediaCharacteristic(.containsHDRVideo)), output)
  }
}
