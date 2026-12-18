import Foundation

// audio.eq / audio.fade math shared by the tap glue (Sources/AudioFxTap.swift) and the composition.
// SPEC .omc/plans/render-plan-v2-audio-fx-spec.md section 4. Operations follow the written order;
// no division is replaced by a multiplication with the reciprocal.
enum AudioFxMath {
  static let features = ["audio.eq", "audio.fade"]
  // Ducking and pan are negotiated separately from EQ and fade.
  static let panFeature = "audio.pan"

  static func panGains(_ pan: Double) -> (left: Double, right: Double)? {
    guard pan.isFinite, abs(pan) <= 1 else { return nil }
    return (sqrt(1 - pan), sqrt(1 + pan))
  }

  static let duckFeature = "audio.duck"
  static let maxDuckPoints = 8192

  enum SampleFormat {
    case float32
    case int16
  }

  // Normalised transposed direct form II coefficients of one band.
  struct Biquad: Equatable {
    let feed0: Double
    let feed1: Double
    let feed2: Double
    let feedback1: Double
    let feedback2: Double
  }

  // (z1, z2) per band per channel, in double precision.
  struct EqState {
    private(set) var z: [Double]
    let channels: Int

    init(channels: Int) {
      self.channels = max(0, channels)
      z = [Double](repeating: 0, count: self.channels * 6)
    }

    mutating func reset() {
      for index in z.indices { z[index] = 0 }
    }

    fileprivate mutating func step(_ input: Double, band: Int, channel: Int, biquad: Biquad) -> Double {
      let base = channel * 6 + band * 2
      let y = biquad.feed0 * input + z[base]
      z[base] = biquad.feed1 * input - biquad.feedback1 * y + z[base + 1]
      z[base + 1] = biquad.feed2 * input - biquad.feedback2 * y
      return y
    }
  }

  struct FadeRamp: Equatable {
    let start: Double
    let end: Double
    let startGain: Double
    let endGain: Double
  }

  // One inserted segment of a tapped composition track, in composition microseconds [startUs, endUs).
  struct TapEntry: Equatable {
    let startUs: Int64
    let endUs: Int64
    let eq: AudioEq?
    let continues: Bool
    var duck: AudioDuck? = nil
    var pan: Double? = nil
  }

  private static let frequencies: [String: Double] = ["low": 200, "mid": 1000, "high": 6000]
  private static let floatMax = 3.4028234663852886e38

  // [b0, b1, b2, a0, a1, a2] (SPEC 4.1). Nil for an unknown band, a sample rate that is not a finite
  // positive number, or a gain that is not finite.
  static func rawCoefficients(band: String, sampleRate: Double, db: Double) -> [Double]? {
    guard let frequency = frequencies[band], sampleRate.isFinite, sampleRate > 0, db.isFinite else { return nil }
    let angle = 2 * Double.pi * min(frequency / sampleRate, 0.449)
    let cosine = cos(angle)
    let sine = sin(angle)
    let a = pow(10, db / 40)
    if band == "mid" {
      let alpha = sine / 2
      return [1 + alpha * a, -2 * cosine, 1 - alpha * a, 1 + alpha / a, -2 * cosine, 1 - alpha / a]
    }
    let plus = a + 1
    let minus = a - 1
    let beta = (2 * a).squareRoot() * sine
    if band == "low" {
      return [a * (plus - minus * cosine + beta), 2 * a * (minus - plus * cosine), a * (plus - minus * cosine - beta),
              plus + minus * cosine + beta, -2 * (minus + plus * cosine), plus + minus * cosine - beta]
    }
    return [a * (plus + minus * cosine + beta), -2 * a * (minus + plus * cosine), a * (plus + minus * cosine - beta),
            plus - minus * cosine + beta, 2 * (minus - plus * cosine), plus - minus * cosine - beta]
  }

  // Low, mid, high. A band at 0 dB (or with invalid arguments) is nil and is bypassed.
  static func biquads(_ eq: AudioEq, sampleRate: Double) -> [Biquad?] {
    zip(["low", "mid", "high"], [eq.lowDb, eq.midDb, eq.highDb]).map { band, db in
      guard db != 0, let raw = rawCoefficients(band: band, sampleRate: sampleRate, db: db) else { return nil }
      return Biquad(feed0: raw[0] / raw[3], feed1: raw[1] / raw[3], feed2: raw[2] / raw[3],
                    feedback1: raw[4] / raw[3], feedback2: raw[5] / raw[3])
    }
  }

  // One sample through the cascade. Each band output is rounded to binary32 before the next band.
  @inline(__always)
  private static func cascade(_ sample: Float, channel: Int, biquads: [Biquad?], state: inout EqState) -> Float {
    var value = sample
    for band in 0..<min(3, biquads.count) {
      guard let biquad = biquads[band] else { continue }
      let x = value.isFinite ? Double(value) : 0
      let y = state.step(x, band: band, channel: channel, biquad: biquad)
      value = Float(min(max(y, -floatMax), floatMax))
    }
    return value
  }

  // One channel in place, carrying `state` (SPEC 4.2).
  static func equalize(_ samples: inout [Float], channel: Int, biquads: [Biquad?], state: inout EqState) {
    guard channel >= 0, channel < state.channels, biquads.contains(where: { $0 != nil }) else { return }
    for index in samples.indices {
      samples[index] = cascade(samples[index], channel: channel, biquads: biquads, state: &state)
    }
  }

  // Frame i of the channel sits at sample `offset + i * stride` of the buffer. Int16 samples enter as
  // s / 32768 and leave through pcm16. No allocation: safe on the real-time thread.
  static func equalize(_ buffer: UnsafeMutableRawPointer, format: SampleFormat, frames: Int, stride: Int, offset: Int,
                       channel: Int, biquads: [Biquad?], state: inout EqState) {
    guard frames > 0, channel >= 0, channel < state.channels, biquads.contains(where: { $0 != nil }) else { return }
    switch format {
    case .float32:
      let samples = buffer.assumingMemoryBound(to: Float.self)
      for frame in 0..<frames {
        let index = offset + frame * stride
        samples[index] = cascade(samples[index], channel: channel, biquads: biquads, state: &state)
      }
    case .int16:
      let samples = buffer.assumingMemoryBound(to: Int16.self)
      for frame in 0..<frames {
        let index = offset + frame * stride
        let input = Float(Double(samples[index]) / 32768)
        samples[index] = pcm16(Double(cascade(input, channel: channel, biquads: biquads, state: &state)))
      }
    }
  }

  // The duck envelope at plan time `time` (SPEC audio-duck 4.5). A time that is not finite is 1.
  static func duckGain(_ points: [DuckPoint], at time: Double) -> Double {
    guard time.isFinite, let first = points.first, let last = points.last else { return 1 }
    let g: Double
    if time <= first.t {
      g = first.g
    } else if time >= last.t {
      g = last.g
    } else {
      // The largest k with t_k <= time; here 0 <= k < n - 1.
      var low = 0
      var high = points.count - 1
      while high - low > 1 {
        let middle = (low + high) / 2
        if points[middle].t <= time { low = middle } else { high = middle }
      }
      let a = points[low]
      let b = points[low + 1]
      let u = (time - a.t) / (b.t - a.t)
      g = a.g + (b.g - a.g) * u
    }
    return min(1, max(0, g))
  }

  // Whether a track needs the tap: one entry with EQ, ducking or pan is enough.
  static func needsTap(_ entries: [TapEntry]) -> Bool {
    entries.contains { $0.eq != nil || $0.duck != nil || $0.pan != nil }
  }

  // EQ, then the duck gain rounded to Float, then independent stereo pan. Frame i sits at
  // `firstTime + Double(i) * timeStep`. Never touches `state` without an EQ.
  @inline(__always)
  private static func processSample(_ sample: Float, frame: Int, channel: Int, equalizes: Bool, biquads: [Biquad?],
                             state: inout EqState, duck: [DuckPoint], firstTime: Double, timeStep: Double, panGain: Double?) -> Float {
    var value = equalizes ? cascade(sample, channel: channel, biquads: biquads, state: &state) : sample
    if !duck.isEmpty {
      let gain = duckGain(duck, at: firstTime + Double(frame) * timeStep)
      if gain != 1 { value = Float(Double(value) * gain) }
    }
    guard let panGain else { return value }
    let panned = (value.isFinite ? Double(value) : 0) * panGain
    let output = Float(min(max(panned, -floatMax), floatMax))
    return output == 0 ? 0 : output
  }

  // One channel in place, carrying `state`.
  static func process(_ samples: inout [Float], channel: Int, biquads: [Biquad?], state: inout EqState,
                      duck: [DuckPoint], firstTime: Double, timeStep: Double, panGain: Double? = nil) {
    let equalizes = channel >= 0 && channel < state.channels && biquads.contains(where: { $0 != nil })
    guard equalizes || !duck.isEmpty || panGain != nil else { return }
    for index in samples.indices {
      samples[index] = processSample(samples[index], frame: index, channel: channel, equalizes: equalizes, biquads: biquads,
                              state: &state, duck: duck, firstTime: firstTime, timeStep: timeStep, panGain: panGain)
    }
  }

  // The buffer layout of the pointer `equalize`. Int16 is quantised once, after pan. Without duck or pan this
  // is the pointer `equalize`. No allocation: safe on the real-time thread.
  static func process(_ buffer: UnsafeMutableRawPointer, format: SampleFormat, frames: Int, stride: Int, offset: Int,
                      channel: Int, biquads: [Biquad?], state: inout EqState,
                      duck: [DuckPoint], firstTime: Double, timeStep: Double, panGain: Double? = nil) {
    let equalizes = channel >= 0 && channel < state.channels && biquads.contains(where: { $0 != nil })
    guard frames > 0, equalizes || !duck.isEmpty || panGain != nil else { return }
    switch format {
    case .float32:
      let samples = buffer.assumingMemoryBound(to: Float.self)
      for frame in 0..<frames {
        let index = offset + frame * stride
        samples[index] = processSample(samples[index], frame: frame, channel: channel, equalizes: equalizes, biquads: biquads,
                                state: &state, duck: duck, firstTime: firstTime, timeStep: timeStep, panGain: panGain)
      }
    case .int16:
      let samples = buffer.assumingMemoryBound(to: Int16.self)
      for frame in 0..<frames {
        let index = offset + frame * stride
        let input = Float(Double(samples[index]) / 32768)
        samples[index] = pcm16(Double(processSample(input, frame: frame, channel: channel, equalizes: equalizes,
                                             biquads: biquads, state: &state, duck: duck, firstTime: firstTime,
                                             timeStep: timeStep, panGain: panGain)))
      }
    }
  }

  // Linear gain on plan time (SPEC 4.3).
  static func fadeGain(_ fade: AudioFade, at time: Double) -> Double {
    let gainIn = fade.inSec > 0 ? (time - fade.start) / fade.inSec : 1
    let gainOut = fade.outSec > 0 ? (fade.end - time) / fade.outSec : 1
    let gain = min(1, gainIn, gainOut)
    return gain > 0 ? gain : 0
  }

  // [from, to) split at the knees strictly inside it (SPEC 4.6).
  static func fadeRamps(_ fade: AudioFade, from: Double, to: Double) -> [FadeRamp] {
    guard from < to else { return [] }
    var points = [from]
    var knees: [Double] = []
    let inKnee = fade.start + fade.inSec
    let outKnee = fade.end - fade.outSec
    if fade.inSec > 0 { knees.append(inKnee) }
    if fade.outSec > 0 { knees.append(outKnee) }
    for knee in knees.sorted() where knee > from && knee < to && knee != points.last {
      points.append(knee)
    }
    points.append(to)
    // Gain at a ramp endpoint, judged against the knees themselves: once `t` reaches a knee the
    // ramp it closes is done, even if `knee - start` (or `end - knee`) rounds a ULP off `inSec`.
    func clamp01(_ g: Double) -> Double { g > 0 ? (g < 1 ? g : 1) : 0 }
    func gainAt(_ t: Double) -> Double {
      let gainIn = fade.inSec > 0 && t < inKnee ? clamp01((t - fade.start) / fade.inSec) : 1
      let gainOut = fade.outSec > 0 && t > outKnee ? clamp01((fade.end - t) / fade.outSec) : 1
      return min(gainIn, gainOut)
    }
    return zip(points, points.dropFirst()).map { start, end in
      FadeRamp(start: start, end: end, startGain: gainAt(start), endGain: gainAt(end))
    }
  }

  // Whether the equalizer state carries from `previous` into `current` (SPEC 4.4).
  static func continuesRun(previous: Segment?, current: Segment) -> Bool {
    guard let previous, let before = previous.eq, let now = current.eq else { return false }
    return before.lowDb == now.lowDb && before.midDb == now.midDb && before.highDb == now.highDb
      && previous.end == current.start
  }

  // The entry whose half-open range holds `atUs`. Entries are ascending and disjoint.
  static func entryIndex(_ entries: [TapEntry], atUs: Int64) -> Int? {
    var low = 0
    var high = entries.count
    while low < high {
      let middle = (low + high) / 2
      if entries[middle].startUs <= atUs { low = middle + 1 } else { high = middle }
    }
    guard low > 0, atUs < entries[low - 1].endUs else { return nil }
    return low - 1
  }

  // SPEC 4.5: round half up, saturate, non-finite is 0.
  static func pcm16(_ value: Double) -> Int16 {
    guard value.isFinite else { return 0 }
    let rounded = (value * 32768 + 0.5).rounded(.down)
    return Int16(min(max(rounded, -32768), 32767))
  }
}
