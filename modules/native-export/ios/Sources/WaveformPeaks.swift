import AVFoundation
import CoreMedia

// Streams the first enabled audio track through AVAssetReader as Float32 PCM and reduces it to
// normalized absolute peaks. Only one small chunk of PCM is ever resident, never the whole file.
//
// Peaks are keyed by the source presentation time an AVPlayer would report, so bucket i always
// covers [i, i + 1) * duration / peaks.count seconds of the clip. `duration` is the longest of the
// asset, audio and video extents, which keeps peaks aligned with trim indices when the video
// outlasts the audio. Buckets with no samples stay 0.
enum WaveformPeaks {
  static let peaksPerSecond = 20.0
  static let maxPeaks = 8192
  private static let chunkFrames = 4096

  struct Waveform {
    let duration: Double
    let peaks: [Double]
  }

  // One serial utility queue keeps the blocking reads off the Expo queues and the export queue.
  // Because it is serial, a decode that outlives its module would delay every later request, so each
  // job is cancellable: the decode loop polls its job between small chunks and cancelling a job also
  // cancels its AVAssetReader, which unblocks a pending copyNextSampleBuffer().
  private static let queue = DispatchQueue(label: "NativeExport.waveform", qos: .utility)

  // MARK: - Cancellation scope

  // Owned by one NativeExportModule. `cancelAll()` starts a new generation: every job from an older
  // generation is cancelled and settled with E_CANCELLED, while requests made afterwards run normally.
  final class Scope: @unchecked Sendable {
    private let lock = NSLock()
    private var generation: UInt64 = 0
    private var jobs: [UUID: Job] = [:]

    func read(uri: String, completion: @escaping (Result<Waveform, ExportFailure>) -> Void) {
      lock.lock()
      let job = Job(scope: self, generation: generation, completion: completion)
      jobs[job.id] = job
      lock.unlock()

      // Preflight before any file is opened.
      if job.isCancelled {
        job.settle(.failure(.cancelled))
        return
      }
      let task = Task.detached(priority: .utility) {
        do {
          try job.checkCancelled()
          let source = try await WaveformPeaks.open(uri, job: job)
          // Preflight again before taking a slot on the serial queue.
          try job.checkCancelled()
          WaveformPeaks.queue.async {
            do {
              // The job may have been cancelled while it waited behind another decode.
              try job.checkCancelled()
              job.settle(.success(try WaveformPeaks.decode(source, job: job)))
            } catch {
              job.settle(.failure(WaveformPeaks.failure(error)))
            }
          }
        } catch {
          job.settle(.failure(WaveformPeaks.failure(error)))
        }
      }
      job.setTask(task)
    }

    func cancelAll() {
      lock.lock()
      generation &+= 1
      let stale = Array(jobs.values)
      lock.unlock()
      for job in stale { job.cancel() }
    }

    fileprivate func isCurrent(_ generation: UInt64) -> Bool {
      lock.lock()
      defer { lock.unlock() }
      return self.generation == generation
    }

    fileprivate func remove(_ job: Job) {
      lock.lock()
      jobs[job.id] = nil
      lock.unlock()
    }
  }

  // One request. Its promise-facing completion runs exactly once, whichever of cancel, success or
  // failure gets there first; later outcomes are dropped.
  fileprivate final class Job: @unchecked Sendable {
    let id = UUID()
    private weak var scope: Scope?
    private let generation: UInt64
    private let lock = NSLock()
    private var completion: ((Result<Waveform, ExportFailure>) -> Void)?
    private var cancelled = false
    private var reader: AVAssetReader?
    private var task: Task<Void, Never>?

    init(scope: Scope, generation: UInt64,
         completion: @escaping (Result<Waveform, ExportFailure>) -> Void) {
      self.scope = scope
      self.generation = generation
      self.completion = completion
    }

    var isCancelled: Bool {
      lock.lock()
      let flagged = cancelled
      lock.unlock()
      // A scope that moved on (or is gone) cancels this job even if cancel() has not reached it yet.
      return flagged || scope?.isCurrent(generation) != true
    }

    func checkCancelled() throws {
      if isCancelled || Task.isCancelled { throw ExportFailure.cancelled }
    }

    func setTask(_ task: Task<Void, Never>) {
      lock.lock()
      self.task = task
      let already = cancelled
      lock.unlock()
      if already { task.cancel() }
    }

    // Returns false when the job is already cancelled, in which case the reader must not be started.
    func attach(_ reader: AVAssetReader) -> Bool {
      lock.lock()
      defer { lock.unlock() }
      if cancelled { return false }
      self.reader = reader
      return true
    }

    func detachReader() {
      lock.lock()
      reader = nil
      lock.unlock()
    }

    func cancel() {
      lock.lock()
      cancelled = true
      let reader = self.reader
      let task = self.task
      lock.unlock()
      reader?.cancelReading()
      task?.cancel()
      settle(.failure(.cancelled))
    }

    func settle(_ result: Result<Waveform, ExportFailure>) {
      lock.lock()
      let handler = completion
      completion = nil
      lock.unlock()
      guard let handler else { return }
      scope?.remove(self)
      handler(result)
    }
  }

  // Frames of a buffer starting at `start` seconds that lie inside the asset, [0, duration). Decoder
  // priming (negative PTS) and padding past the end are dropped here instead of being folded into
  // the first or last bucket. Returns nil when no frame is inside.
  static func framesInsideAsset(start: Double, frames: Int, sampleRate: Double,
                                duration: Double) -> Range<Int>? {
    guard start.isFinite, sampleRate > 0, duration > 0, frames > 0 else { return nil }
    // Clamp as Double first: Int(_:) traps on out-of-range values.
    let first = start < 0 ? min((-start * sampleRate).rounded(.up), Double(frames)) : 0
    let last = min(((duration - start) * sampleRate).rounded(.up), Double(frames))
    guard last > first else { return nil }
    return Int(first)..<Int(last)
  }

  // MARK: - Bucketing

  // Pure accumulator, independent of AVFoundation, so a silent-then-sine signal can drive it directly.
  struct PeakBuckets {
    let duration: Double
    private(set) var peaks: [Float]
    private let bucketsPerSecond: Double

    static func count(for duration: Double) -> Int {
      // Clamp as Double first: Int(_:) traps on out-of-range values.
      let wanted = (duration * WaveformPeaks.peaksPerSecond).rounded(.up)
      return Int(min(max(wanted, 1), Double(WaveformPeaks.maxPeaks)))
    }

    init?(duration: Double) {
      guard duration.isFinite, duration > 0 else { return nil }
      let count = Self.count(for: duration)
      self.duration = duration
      peaks = [Float](repeating: 0, count: count)
      bucketsPerSecond = Double(count) / duration
    }

    // Samples outside [0, duration) fold into the first or last bucket.
    mutating func add(amplitude: Float, at time: Double) {
      // Rejects silence and NaN. Infinity is clamped below.
      guard amplitude > 0, time.isFinite else { return }
      let position = min(max(time * bucketsPerSecond, 0), Double(peaks.count - 1))
      let index = Int(position)
      peaks[index] = max(peaks[index], min(amplitude, 1))
    }

    // `samples` holds whole interleaved frames. Each frame contributes its loudest channel.
    mutating func add(interleaved samples: UnsafeBufferPointer<Float>, channels: Int,
                      start: Double, sampleRate: Double) {
      guard channels > 0, sampleRate > 0 else { return }
      for frame in 0..<(samples.count / channels) {
        var loudest: Float = 0
        for channel in 0..<channels {
          let value = abs(samples[frame * channels + channel])
          if value > loudest { loudest = value }
        }
        add(amplitude: loudest, at: start + Double(frame) / sampleRate)
      }
    }
  }

  // MARK: - Source

  private final class Source: @unchecked Sendable {
    let reader: AVAssetReader
    let output: AVAssetReaderTrackOutput
    let duration: Double

    init(reader: AVAssetReader, output: AVAssetReaderTrackOutput, duration: Double) {
      self.reader = reader
      self.output = output
      self.duration = duration
    }
  }

  private static func open(_ uri: String, job: Job) async throws -> Source {
    try job.checkCancelled()
    let url = uri.hasPrefix("/") ? URL(fileURLWithPath: uri) : URL(string: uri)
    guard let url, url.isFileURL, FileManager.default.isReadableFile(atPath: url.path) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read input")
    }
    let asset = AVURLAsset(url: url)
    let audioTracks: [AVAssetTrack]
    let videoTracks: [AVAssetTrack]
    let assetDuration: CMTime
    do {
      guard try await asset.load(.isReadable) else {
        throw ExportFailure("E_INPUT_UNREADABLE", "Input is not readable")
      }
      audioTracks = try await asset.loadTracks(withMediaType: .audio)
      videoTracks = try await asset.loadTracks(withMediaType: .video)
      assetDuration = try await asset.load(.duration)
    } catch let failure as ExportFailure {
      throw failure
    } catch {
      // A cancelled job surfaces as a load error; report it as the cancellation it is.
      try job.checkCancelled()
      throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read input")
    }
    guard !audioTracks.isEmpty else { throw ExportFailure("E_NO_AUDIO", "Input has no audio track") }

    var extents = [assetDuration]
    for track in videoTracks {
      try job.checkCancelled()
      if let range = try? await track.load(.timeRange) { extents.append(range.end) }
    }

    for track in audioTracks {
      try job.checkCancelled()
      guard (try? await track.load(.isEnabled)) == true,
            (try? await track.load(.isDecodable)) == true,
            let reader = try? AVAssetReader(asset: asset) else { continue }
      let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false
      ])
      // The chunk loop copies out of each buffer immediately, so the reader need not copy for us.
      output.alwaysCopiesSampleData = false
      guard reader.canAdd(output) else { continue }
      reader.add(output)
      if let range = try? await track.load(.timeRange) { extents.append(range.end) }
      try job.checkCancelled()
      let seconds = extents.filter { $0.isNumeric }.map(\.seconds).filter { $0.isFinite }.max() ?? 0
      guard seconds > 0 else { throw ExportFailure("E_INPUT_UNREADABLE", "Input has no measurable duration") }
      return Source(reader: reader, output: output, duration: seconds)
    }
    throw ExportFailure("E_NO_AUDIO", "Input has no enabled, decodable audio track")
  }

  // MARK: - Decode

  private static func decode(_ source: Source, job: Job) throws -> Waveform {
    guard var buckets = PeakBuckets(duration: source.duration) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Input has no measurable duration")
    }
    let reader = source.reader
    // Registering the reader lets Job.cancel() interrupt a blocked copyNextSampleBuffer().
    guard job.attach(reader) else { throw ExportFailure.cancelled }
    defer {
      job.detachReader()
      // Leaving early (cancel or error) must not leave the reader decoding in the background.
      if reader.status == .reading { reader.cancelReading() }
    }
    try job.checkCancelled()
    guard reader.startReading() else {
      try job.checkCancelled()
      throw readerFailure(reader)
    }

    var chunk = [Float](repeating: 0, count: chunkFrames * 8)
    var nextTime = 0.0
    while true {
      try job.checkCancelled()
      guard let sample = source.output.copyNextSampleBuffer() else { break }
      guard CMSampleBufferGetNumSamples(sample) > 0,
            let block = CMSampleBufferGetDataBuffer(sample),
            let description = CMSampleBufferGetFormatDescription(sample),
            let format = CMAudioFormatDescriptionGetStreamBasicDescription(description)?.pointee,
            format.mFormatID == kAudioFormatLinearPCM, format.mBitsPerChannel == 32,
            format.mChannelsPerFrame > 0, format.mSampleRate > 0 else { continue }

      let channels = Int(format.mChannelsPerFrame)
      let sampleRate = format.mSampleRate
      let framesInBuffer = CMBlockBufferGetDataLength(block) / (channels * MemoryLayout<Float>.size)
      let stamp = CMSampleBufferGetPresentationTimeStamp(sample)
      let bufferStart = stamp.isNumeric ? stamp.seconds : nextTime
      nextTime = bufferStart + Double(framesInBuffer) / sampleRate

      // Encoder priming and end padding carry PTS outside the asset; they are not audible content.
      guard let inside = framesInsideAsset(start: bufferStart, frames: framesInBuffer,
                                           sampleRate: sampleRate, duration: source.duration) else {
        continue
      }
      if chunk.count < chunkFrames * channels {
        chunk = [Float](repeating: 0, count: chunkFrames * channels)
      }
      var frame = inside.lowerBound
      while frame < inside.upperBound {
        // Small chunks bound the time between cancellation checks.
        try job.checkCancelled()
        let frames = min(chunkFrames, inside.upperBound - frame)
        let status = chunk.withUnsafeMutableBytes { bytes in
          CMBlockBufferCopyDataBytes(block, atOffset: frame * channels * MemoryLayout<Float>.size,
                                     dataLength: frames * channels * MemoryLayout<Float>.size,
                                     destination: bytes.baseAddress!)
        }
        guard status == kCMBlockBufferNoErr else {
          throw ExportFailure("E_INPUT_UNREADABLE", "Cannot read decoded audio")
        }
        chunk.withUnsafeBufferPointer { all in
          buckets.add(interleaved: UnsafeBufferPointer(rebasing: all[0..<(frames * channels)]),
                      channels: channels, start: bufferStart + Double(frame) / sampleRate,
                      sampleRate: sampleRate)
        }
        frame += frames
      }
    }
    // A nil sample buffer means end of stream, a failure, or our own cancelReading().
    try job.checkCancelled()
    guard reader.status == .completed else { throw readerFailure(reader) }
    return Waveform(duration: buckets.duration, peaks: buckets.peaks.map(Double.init))
  }

  private static func readerFailure(_ reader: AVAssetReader) -> ExportFailure {
    ExportFailure("E_INPUT_UNREADABLE", reader.error?.localizedDescription ?? "Cannot decode audio")
  }

  private static func failure(_ error: Error) -> ExportFailure {
    (error as? ExportFailure) ?? ExportFailure("E_INPUT_UNREADABLE", error.localizedDescription)
  }
}
