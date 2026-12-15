import Foundation

// Pure math behind extractAudioWav: request validation, the 44-byte PCM16 mono WAV header, the
// output size cap, sample conversion and output path resolution. No AVFoundation, so `swift test`
// covers it on macOS.
//
// Error codes: bad arguments and a request whose WAV would exceed `maxWavBytes` (checked before
// decoding, and again while streaming) are E_PLAN_INVALID, because the cap is a request limit, not
// a storage failure. A bad output location or a failed write is E_OUTPUT_UNWRITABLE.
enum WavEncodeMath {
  static let headerBytes = 44
  static let maxWavBytes = 32 * 1024 * 1024
  static let minSampleRate = 8000.0
  static let maxSampleRate = 48000.0

  struct Request: Equatable {
    let startSec: Double
    let endSec: Double
    let sampleRate: Int
    /// Header plus every requested frame, as a 16-bit mono sample each.
    let expectedBytes: Int
  }

  /// Index of the first usable (enabled and decodable) audio track, or nil when none qualifies.
  /// Only this track is read, so multi-language media never mixes its tracks.
  static func firstUsableTrackIndex(usable: [Bool]) -> Int? {
    usable.firstIndex(of: true)
  }

  /// Error to throw when no audio track is usable, matching Android: no audio tracks, or only disabled
  /// ones, is E_NO_AUDIO; an enabled track that cannot be decoded is E_INPUT_UNREADABLE.
  static func noUsableTrackFailure(enabled: [Bool], decodable: [Bool]) -> (code: String, message: String) {
    let hasUndecodableEnabled = zip(enabled, decodable).contains { $0 && !$1 }
    return hasUndecodableEnabled
      ? ("E_INPUT_UNREADABLE", "Cannot decode audio track")
      : ("E_NO_AUDIO", "No audio track found")
  }

  /// Validates the arguments and the size cap before any file is opened.
  static func validate(startSec: Double, endSec: Double, sampleRate: Double) throws -> Request {
    guard sampleRate.isFinite, sampleRate >= minSampleRate, sampleRate <= maxSampleRate,
          sampleRate.rounded() == sampleRate else {
      throw ExportFailure("E_PLAN_INVALID", "sampleRate must be an integer in 8000...48000")
    }
    guard startSec.isFinite, startSec >= 0 else {
      throw ExportFailure("E_PLAN_INVALID", "startSec must be finite and >= 0")
    }
    guard endSec.isFinite, endSec > startSec else {
      throw ExportFailure("E_PLAN_INVALID", "endSec must be finite and > startSec")
    }
    // Compare as Double first: Int(_:) traps on out-of-range values.
    // The epsilon absorbs float error in (endSec - startSec) * sampleRate so an exact-cap request
    // is not rounded up one frame past the cap.
    let frames = max(0.0, (endSec - startSec) * sampleRate - 1e-6).rounded(.up)
    let bytes = Double(headerBytes) + frames * 2
    guard bytes <= Double(maxWavBytes) else {
      throw ExportFailure("E_PLAN_INVALID", "Requested audio exceeds \(maxWavBytes) bytes")
    }
    return Request(startSec: startSec, endSec: endSec, sampleRate: Int(sampleRate), expectedBytes: Int(bytes))
  }

  /// True when `dataBytes` more PCM bytes after `written` still fit under the cap.
  static func fitsCap(written: Int, adding dataBytes: Int) -> Bool {
    written >= 0 && dataBytes >= 0 && headerBytes + written <= maxWavBytes - dataBytes
  }

  /// Silence frames to insert before a buffer whose PTS is `bufferPtsSec`, given `emittedFrames`
  /// already written for a range starting at `startSec`. The first buffer keeps its exact offset;
  /// later gaps of one frame or less are treated as timestamp jitter. Non-finite input yields 0.
  /// Huge gaps are clamped so the caller's size cap rejects them.
  static func silenceFramesBefore(bufferPtsSec: Double, startSec: Double, emittedFrames: Int64,
                                  sampleRate: Int) -> Int64 {
    guard bufferPtsSec.isFinite, startSec.isFinite, sampleRate > 0 else { return 0 }
    let product = ((bufferPtsSec - startSec) * Double(sampleRate)).rounded()
    guard product.isFinite, product > 0 else { return 0 }
    let clampLimit = Double(1 << 40)
    let expected = product >= clampLimit ? Int64(1 << 40) : Int64(product)
    let gap = expected - emittedFrames
    if gap <= 0 { return 0 }
    if emittedFrames > 0 && gap <= 1 { return 0 }
    return gap
  }

  /// RIFF/WAVE header for 16-bit little-endian mono PCM followed by `dataBytes` of samples.
  static func header(dataBytes: Int, sampleRate: Int) -> Data {
    var data = Data(capacity: headerBytes)
    func ascii(_ text: String) { data.append(contentsOf: Array(text.utf8)) }
    func u32(_ value: Int) { withUnsafeBytes(of: UInt32(truncatingIfNeeded: value).littleEndian) { data.append(contentsOf: $0) } }
    func u16(_ value: Int) { withUnsafeBytes(of: UInt16(truncatingIfNeeded: value).littleEndian) { data.append(contentsOf: $0) } }
    ascii("RIFF")
    u32(36 + dataBytes)
    ascii("WAVE")
    ascii("fmt ")
    u32(16)
    u16(1) // PCM
    u16(1) // mono
    u32(sampleRate)
    u32(sampleRate * 2) // byte rate
    u16(2) // block align
    u16(16) // bits per sample
    ascii("data")
    u32(dataBytes)
    return data
  }

  /// Rounds and clamps to the Int16 range. NaN becomes silence.
  static func clampToInt16(_ value: Double) -> Int16 {
    guard !value.isNaN else { return 0 }
    return Int16(min(max(value.rounded(), Double(Int16.min)), Double(Int16.max)))
  }

  /// Averages interleaved frames of `channels` samples into one sample per frame. A trailing
  /// partial frame is dropped.
  static func downmix(_ samples: UnsafeBufferPointer<Int16>, channels: Int) -> [Int16] {
    guard channels > 1 else { return Array(samples) }
    let frames = samples.count / channels
    var mono = [Int16](repeating: 0, count: frames)
    for frame in 0..<frames {
      var sum = 0
      for channel in 0..<channels { sum += Int(samples[frame * channels + channel]) }
      mono[frame] = clampToInt16(Double(sum) / Double(channels))
    }
    return mono
  }

  /// A local file:// URL (percent-decoded) or a plain absolute path, as a filesystem path. Other schemes,
  /// non-local hosts and relative paths are nil.
  static func resolvePath(_ uri: String) -> String? {
    if uri.hasPrefix("/") { return uri }
    guard let url = URL(string: uri), url.scheme?.lowercased() == "file" else { return nil }
    // Only local file URLs (empty host or localhost, no userinfo/port), matching Android.
    let host = url.host ?? ""
    guard host.isEmpty || host.lowercased() == "localhost",
      url.user == nil, url.password == nil, url.port == nil else { return nil }
    let path = url.path
    return path.hasPrefix("/") ? path : nil
  }

  /// True when both URIs (file:// URL or absolute path) name the same file after normalizing `..`
  /// and resolving symlinks. Unresolvable URIs are never the same.
  static func isSameFile(_ a: String, _ b: String) -> Bool {
    func canonical(_ uri: String) -> String? {
      guard let path = resolvePath(uri) else { return nil }
      return URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath().path
    }
    guard let left = canonical(a), let right = canonical(b) else { return false }
    return left == right
  }
}
