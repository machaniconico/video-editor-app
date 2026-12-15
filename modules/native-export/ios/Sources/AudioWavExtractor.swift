import AVFoundation
import CoreMedia

// Decodes [startSec, endSec) of a media file's audio into a 16-bit mono PCM WAV at outputUri.
// AVAssetReader resamples and downmixes; samples stream to disk in small chunks behind a
// placeholder header that is patched at the end, so memory stays O(1) in the clip length.
// Output is written to a sibling temp file and swapped in on success; failures never touch an existing output. Error codes are documented in WavEncodeMath.
enum AudioWavExtractor {
  private static let chunkFrames = 4096
  // Serial and utility: blocking decodes stay off the Expo queues and the export queue.
  private static let queue = DispatchQueue(label: "NativeExport.audioWav", qos: .utility)

  // The reader is handed from the async open to the serial decode queue and used only there.
  private final class Source: @unchecked Sendable {
    let reader: AVAssetReader
    let output: AVAssetReaderOutput

    init(reader: AVAssetReader, output: AVAssetReaderOutput) {
      self.reader = reader
      self.output = output
    }
  }

  struct Result {
    let sampleRate: Int
    let dataBytes: Int

    var dictionary: [String: Any] {
      [
        "sampleRate": sampleRate,
        "channels": 1,
        "durationSec": Double(dataBytes) / 2 / Double(sampleRate),
        // Whole file size, header included.
        "bytes": WavEncodeMath.headerBytes + dataBytes,
      ]
    }
  }

  static func extract(uri: String, startSec: Double, endSec: Double, sampleRate: Double, outputUri: String,
                      completion: @escaping (Swift.Result<Result, ExportFailure>) -> Void) {
    Task.detached(priority: .utility) {
      let request: WavEncodeMath.Request
      let outputPath: String
      let source: Source
      do {
        request = try WavEncodeMath.validate(startSec: startSec, endSec: endSec, sampleRate: sampleRate)
        outputPath = try checkOutput(outputUri)
        if WavEncodeMath.isSameFile(uri, outputUri) {
          throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output path cannot match input")
        }
        source = try await open(uri, request: request)
      } catch {
        return completion(.failure(failure(error)))
      }
      queue.async {
        do {
          completion(.success(try decode(source, request: request, outputPath: outputPath)))
        } catch {
          completion(.failure(failure(error)))
        }
      }
    }
  }

  private static func checkOutput(_ uri: String) throws -> String {
    guard let path = WavEncodeMath.resolvePath(uri) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output must be a file URL or absolute path")
    }
    let parent = (path as NSString).deletingLastPathComponent
    var isDirectory: ObjCBool = false
    guard !(path as NSString).lastPathComponent.isEmpty, !path.hasSuffix("/"),
          FileManager.default.fileExists(atPath: parent, isDirectory: &isDirectory), isDirectory.boolValue,
          FileManager.default.isWritableFile(atPath: parent) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output directory is missing or not writable")
    }
    var isOutputDirectory: ObjCBool = false
    if FileManager.default.fileExists(atPath: path, isDirectory: &isOutputDirectory), isOutputDirectory.boolValue {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output path is a directory")
    }
    return path
  }

  private static func open(_ uri: String, request: WavEncodeMath.Request) async throws -> Source {
    guard let path = WavEncodeMath.resolvePath(uri), FileManager.default.isReadableFile(atPath: path) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read input")
    }
    let asset = AVURLAsset(url: URL(fileURLWithPath: path))
    let tracks: [AVAssetTrack]
    do {
      guard try await asset.load(.isReadable) else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Input is not readable")
      }
      tracks = try await asset.loadTracks(withMediaType: .audio)
    } catch let failure as ExportFailure {
      throw failure
    } catch {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read input")
    }
    // E_NO_AUDIO, like readWaveform: the JS caller skips a video that has no embedded audio.
    guard !tracks.isEmpty else { throw ExportFailure("E_NO_AUDIO", "No audio track found") }
    var enabled: [Bool] = []
    var decodable: [Bool] = []
    for track in tracks {
      enabled.append((try? await track.load(.isEnabled)) == true)
      decodable.append((try? await track.load(.isDecodable)) == true)
    }
    let usable = zip(enabled, decodable).map { $0 && $1 }
    guard let index = WavEncodeMath.firstUsableTrackIndex(usable: usable) else {
      // Same split as Android: undecodable-but-enabled tracks are an unreadable input, not "no audio".
      let failure = WavEncodeMath.noUsableTrackFailure(enabled: enabled, decodable: decodable)
      throw ExportFailure(failure.code, failure.message)
    }
    let firstTrack = tracks[index]

    let reader: AVAssetReader
    do {
      reader = try AVAssetReader(asset: asset)
    } catch {
      throw ExportFailure("E_INPUT_UNREADABLE", error.localizedDescription)
    }
    reader.timeRange = CMTimeRange(
      start: CMTime(seconds: request.startSec, preferredTimescale: 1_000_000),
      end: CMTime(seconds: request.endSec, preferredTimescale: 1_000_000))
    let output = AVAssetReaderTrackOutput(track: firstTrack, outputSettings: [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: request.sampleRate,
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
      AVLinearPCMIsBigEndianKey: false,
      AVLinearPCMIsNonInterleaved: false,
    ])
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot decode this audio")
    }
    reader.add(output)
    return Source(reader: reader, output: output)
  }

  private static func decode(_ source: Source, request: WavEncodeMath.Request, outputPath: String) throws -> Result {
    let reader = source.reader
    let output = source.output
    // Decode into a sibling temp file; the real output is only touched by the final commit, so a
    // failure never destroys a pre-existing file at outputPath.
    let outputURL = URL(fileURLWithPath: outputPath)
    let tempURL = WavOutputCommit.makeTempURL(for: outputURL)
    var committed = false
    defer { if !committed { WavOutputCommit.cleanup(tempURL: tempURL) } }
    guard FileManager.default.createFile(atPath: tempURL.path, contents: nil) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot create output")
    }
    guard let handle = FileHandle(forWritingAtPath: tempURL.path) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot open output")
    }
    defer {
      try? handle.close()
      if reader.status == .reading { reader.cancelReading() }
    }
    func write(_ data: Data) throws {
      do {
        try handle.write(contentsOf: data)
      } catch {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", error.localizedDescription)
      }
    }
    try write(WavEncodeMath.header(dataBytes: 0, sampleRate: request.sampleRate))
    guard reader.startReading() else { throw readerFailure(reader) }

    var written = 0
    var emittedFrames: Int64 = 0
    let zeroChunk = Data(count: 8192)
    var chunk = [Int16](repeating: 0, count: chunkFrames)
    while let sample = output.copyNextSampleBuffer() {
      guard CMSampleBufferGetNumSamples(sample) > 0, let block = CMSampleBufferGetDataBuffer(sample) else { continue }
      // Keep PTS alignment: fill leading/internal gaps with silence so timestamps stay correct.
      let pts = CMSampleBufferGetPresentationTimeStamp(sample)
      if pts.isNumeric {
        let pad = WavEncodeMath.silenceFramesBefore(bufferPtsSec: pts.seconds, startSec: request.startSec,
                                                    emittedFrames: emittedFrames, sampleRate: request.sampleRate)
        if pad > 0 {
          // pad is clamped well below Int.max / 2, so the multiplication cannot overflow.
          let padBytes = Int(pad) * 2
          guard WavEncodeMath.fitsCap(written: written, adding: padBytes) else {
            throw ExportFailure("E_PLAN_INVALID", "Decoded audio exceeds \(WavEncodeMath.maxWavBytes) bytes")
          }
          var remaining = padBytes
          while remaining > 0 {
            let n = min(remaining, zeroChunk.count)
            try write(n == zeroChunk.count ? zeroChunk : zeroChunk.prefix(n))
            remaining -= n
          }
          written += padBytes
          emittedFrames += pad
        }
      }
      guard let description = CMSampleBufferGetFormatDescription(sample),
            let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
            format.mFormatID == kAudioFormatLinearPCM, format.mBitsPerChannel == 16,
            format.mFormatFlags & kAudioFormatFlagIsFloat == 0,
            format.mFormatFlags & kAudioFormatFlagIsBigEndian == 0,
            format.mChannelsPerFrame > 0, format.mSampleRate == Double(request.sampleRate) else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Decoder returned an unexpected audio format")
      }
      let channels = Int(format.mChannelsPerFrame)
      let frameBytes = channels * MemoryLayout<Int16>.size
      let frames = CMBlockBufferGetDataLength(block) / frameBytes
      if chunk.count < chunkFrames * channels { chunk = [Int16](repeating: 0, count: chunkFrames * channels) }
      var frame = 0
      while frame < frames {
        let count = min(chunkFrames, frames - frame)
        guard WavEncodeMath.fitsCap(written: written, adding: count * 2) else {
          throw ExportFailure("E_PLAN_INVALID", "Decoded audio exceeds \(WavEncodeMath.maxWavBytes) bytes")
        }
        let status = chunk.withUnsafeMutableBytes { bytes in
          CMBlockBufferCopyDataBytes(block, atOffset: frame * frameBytes, dataLength: count * frameBytes,
                                     destination: bytes.baseAddress!)
        }
        guard status == kCMBlockBufferNoErr else {
          throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read decoded audio")
        }
        let data: Data = chunk.withUnsafeBufferPointer { all in
          let interleaved = UnsafeBufferPointer(rebasing: all[0..<(count * channels)])
          if channels == 1 { return Data(buffer: interleaved) }
          return WavEncodeMath.downmix(interleaved, channels: channels).withUnsafeBufferPointer { Data(buffer: $0) }
        }
        try write(data)
        written += count * 2
        emittedFrames += Int64(count)
        frame += count
      }
    }
    guard reader.status == .completed else { throw readerFailure(reader) }
    // The deferred cleanup removes the temp file; the original output is untouched.
    guard written > 0 else { throw ExportFailure("E_NO_AUDIO", "No audio samples in requested range") }

    do {
      try handle.seek(toOffset: 0)
      try handle.write(contentsOf: WavEncodeMath.header(dataBytes: written, sampleRate: request.sampleRate))
      try handle.synchronize()
      try handle.close()
      try WavOutputCommit.commit(tempURL: tempURL, to: outputURL)
      committed = true
    } catch {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", error.localizedDescription)
    }
    return Result(sampleRate: request.sampleRate, dataBytes: written)
  }

  private static func readerFailure(_ reader: AVAssetReader) -> ExportFailure {
    ExportFailure("E_INPUT_UNREADABLE", reader.error?.localizedDescription ?? "Cannot decode audio")
  }

  private static func failure(_ error: Error) -> ExportFailure {
    (error as? ExportFailure) ?? ExportFailure("E_INPUT_UNREADABLE", error.localizedDescription)
  }
}
