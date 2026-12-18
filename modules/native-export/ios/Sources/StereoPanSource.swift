import AVFoundation

// A PreEffects tap sees the source channel count, even with a stereo AudioMix output.
// Decode only the requested mono span. The composition owns the scratch directory.
final class StereoPanSource {
  private struct Key: Hashable {
    let track: ObjectIdentifier
    let start: Int64
    let end: Int64
  }

  private let scratch: URL
  private var copies: [Key: AVURLAsset] = [:]

  init(scratch: URL) { self.scratch = scratch }

  func upmixIfMono(_ track: AVAssetTrack, range: CMTimeRange) async throws -> AVAssetTrack? {
    let formats = try await track.load(.formatDescriptions)
    let counts = formats.map { CMAudioFormatDescriptionGetStreamBasicDescription($0)?.pointee.mChannelsPerFrame }
    guard counts.contains(1) else { return nil }
    guard counts.allSatisfy({ $0 == 1 }) else {
      throw ExportFailure("E_ENCODER", "Cannot pan a changing channel layout")
    }
    let key = Key(track: ObjectIdentifier(track), start: TimeMap.microseconds(range.start.seconds),
                  end: TimeMap.microseconds(range.end.seconds))
    let url = scratch.appendingPathComponent("pan-\(copies.count).caf")
    do {
      // A gain above unity inserts a second copy of the same span.
      if copies[key] == nil {
        try Self.writeStereo(track, range: range, url: url)
        copies[key] = AVURLAsset(url: url)
      }
      guard let copy = try await copies[key]?.loadTracks(withMediaType: .audio).first else {
        throw ExportFailure("E_ENCODER", "Missing stereo audio")
      }
      return copy
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw ExportFailure("E_ENCODER", "Cannot prepare stereo audio for pan")
    }
  }

  private static func writeStereo(_ track: AVAssetTrack, range: CMTimeRange, url: URL) throws {
    let failure = ExportFailure("E_ENCODER", "Cannot decode mono audio")
    let rate = 48_000
    guard let asset = track.asset,
          let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 2),
          let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8192),
          let channels = buffer.floatChannelData else { throw failure }
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = range
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false
    ])
    guard reader.canAdd(output) else { throw failure }
    reader.add(output)
    guard reader.startReading() else { throw failure }
    defer { if reader.status == .reading { reader.cancelReading() } }
    var settings = format.settings
    settings[AVLinearPCMIsNonInterleaved] = false
    let file = try AVAudioFile(forWriting: url, settings: settings)
    let total = CMTimeConvertScale(range.duration, timescale: Int32(rate), method: .roundTowardPositiveInfinity).value
    var written: Int64 = 0
    func append(_ block: CMBlockBuffer?, frames: Int64) throws {
      var remaining = min(frames, total - written)
      var byteOffset = 0
      while remaining > 0 {
        try Task.checkCancellation()
        let count = min(Int(remaining), Int(buffer.frameCapacity))
        let bytes = count * MemoryLayout<Float>.size
        if let block {
          guard CMBlockBufferCopyDataBytes(block, atOffset: byteOffset, dataLength: bytes,
                                          destination: channels[0]) == noErr else { throw failure }
        } else {
          memset(channels[0], 0, bytes)
        }
        memcpy(channels[1], channels[0], bytes)
        buffer.frameLength = AVAudioFrameCount(count)
        try file.write(from: buffer)
        written += Int64(count)
        remaining -= Int64(count)
        byteOffset += bytes
      }
    }
    while let sample = output.copyNextSampleBuffer() {
      try Task.checkCancellation()
      let count = CMSampleBufferGetNumSamples(sample)
      guard count > 0 else { continue }
      guard let block = CMSampleBufferGetDataBuffer(sample) else { throw failure }
      let pts = CMSampleBufferGetPresentationTimeStamp(sample)
      let gap = WavEncodeMath.silenceFramesBefore(bufferPtsSec: pts.seconds, startSec: range.start.seconds,
                                                  emittedFrames: written, sampleRate: rate)
      try append(nil, frames: gap)
      try append(block, frames: Int64(count))
    }
    guard reader.status == .completed, written > 0 else { throw failure }
    try append(nil, frames: total - written)
  }
}
