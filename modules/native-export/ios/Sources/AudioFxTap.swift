import AVFoundation
import MediaToolbox

// audio.eq, audio.duck and audio.pan on one composition track copy: a PreEffects MTAudioProcessingTap driven by a fixed table of
// the segments inserted into that track (SPEC 7.2, configuration T). The table is immutable after
// creation. The duck gain follows the EQ here (audio-duck SPEC 8.2); the fade is a volume ramp and never passes
// through here.
//
// Ownership: clientInfo is an unretained pointer to this object. The init callback retains it into
// the tap storage and finalize releases it exactly once. If creation fails before init runs, nothing
// was retained. The created tap itself is ARC-managed (the SDK annotates the out parameter as retained). Coefficients and state are allocated in prepare; process neither allocates, locks nor logs.
final class AudioFxTap {
  let entries: [AudioFxMath.TapEntry]
  // Precompute channel gains and envelopes outside the render callback.
  private let gains: [(left: Double, right: Double)?]
  private let ducks: [[DuckPoint]]

  // Set by prepare (unsupported format) or process (no usable time range) on the tap's render thread and read
  // by MediaPipeline on another thread, so every access is a lock-free full-barrier atomic. Swift.Atomic needs
  // iOS 18 (the deployment target is 15.1), hence the Darwin OSAtomic primitives on a stable heap address.
  private let failureFlag: UnsafeMutablePointer<Int32>

  // Owned by the tap's render thread between prepare and unprepare.
  private var format: AudioFxMath.SampleFormat?
  private var interleaved = true
  private var channels = 0
  private var biquads: [[AudioFxMath.Biquad?]] = []
  private var state = AudioFxMath.EqState(channels: 0)
  private var current: Int?

  init(entries: [AudioFxMath.TapEntry]) {
    self.entries = entries
    gains = entries.map { $0.pan.flatMap(AudioFxMath.panGains) }
    ducks = entries.map { $0.duck?.points ?? [] }
    failureFlag = .allocate(capacity: 1)
    failureFlag.initialize(to: 0)
  }

  deinit {
    failureFlag.deinitialize(count: 1)
    failureFlag.deallocate()
  }

  var failed: Bool {
    OSAtomicAdd32Barrier(0, failureFlag) != 0
  }

  // Lock-free and allocation-free: safe on the render thread.
  @inline(__always)
  private func markFailed() {
    _ = OSAtomicCompareAndSwap32Barrier(0, 1, failureFlag)
  }

  // A tap for the track. The caller keeps `self` alive (MediaComposition holds it) for the failure check.
  func makeTap() throws -> MTAudioProcessingTap {
    var callbacks = MTAudioProcessingTapCallbacks(
      version: kMTAudioProcessingTapCallbacksVersion_0,
      clientInfo: UnsafeMutableRawPointer(Unmanaged.passUnretained(self).toOpaque()),
      init: audioFxTapInit,
      finalize: audioFxTapFinalize,
      prepare: audioFxTapPrepare,
      unprepare: audioFxTapUnprepare,
      process: audioFxTapProcess
    )
    var tap: MTAudioProcessingTap?
    let status = MTAudioProcessingTapCreate(kCFAllocatorDefault, &callbacks,
                                            kMTAudioProcessingTapCreationFlag_PreEffects, &tap)
    guard status == noErr, let tap else {
      throw ExportFailure("E_ENCODER", "Could not create the audio effect tap")
    }
    return tap
  }

  fileprivate func prepare(_ description: AudioStreamBasicDescription) {
    guard let detected = AudioFxTap.supportedFormat(description),
          description.mChannelsPerFrame == 2 || !entries.contains(where: { $0.pan != nil }) else {
      format = nil
      markFailed()
      return
    }
    let flags = description.mFormatFlags
    let count = Int(description.mChannelsPerFrame)
    format = detected
    interleaved = flags & kAudioFormatFlagIsNonInterleaved == 0
    channels = count
    biquads = entries.map { entry in
      entry.eq.map { AudioFxMath.biquads($0, sampleRate: description.mSampleRate) } ?? [nil, nil, nil]
    }
    state = AudioFxMath.EqState(channels: count)
    current = nil
  }

  // Only packed little-endian 16 bit signed or 32 bit float linear PCM, one frame per packet, whose frame size is
  // exactly one sample per channel (interleaved) or one sample (non-interleaved). Anything else, such as 16 bit
  // samples padded into a 32 bit container, would be walked at the wrong stride, so it fails with E_ENCODER (M5).
  static func supportedFormat(_ description: AudioStreamBasicDescription) -> AudioFxMath.SampleFormat? {
    let flags = description.mFormatFlags
    guard description.mFormatID == kAudioFormatLinearPCM,
          flags & kAudioFormatFlagIsBigEndian == 0,
          flags & kAudioFormatFlagIsAlignedHigh == 0,
          flags & kLinearPCMFormatFlagsSampleFractionMask == 0,
          flags & kAudioFormatFlagIsPacked != 0 else { return nil }
    let detected: AudioFxMath.SampleFormat
    let bytes: UInt32
    if flags & kAudioFormatFlagIsFloat != 0, description.mBitsPerChannel == 32 {
      detected = .float32
      bytes = 4
    } else if flags & kAudioFormatFlagIsFloat == 0, flags & kAudioFormatFlagIsSignedInteger != 0,
              description.mBitsPerChannel == 16 {
      detected = .int16
      bytes = 2
    } else {
      return nil
    }
    let channels = description.mChannelsPerFrame
    guard channels > 0, description.mSampleRate.isFinite, description.mSampleRate > 0 else { return nil }
    let nonInterleaved = flags & kAudioFormatFlagIsNonInterleaved != 0
    let frameBytes = bytes * (nonInterleaved ? 1 : channels)
    guard description.mFramesPerPacket == 1,
          description.mBytesPerFrame == frameBytes,
          description.mBytesPerPacket == frameBytes else { return nil }
    return detected
  }

  fileprivate func unprepare() {
    format = nil
    current = nil
  }

  fileprivate func process(_ tap: MTAudioProcessingTap, frames: CMItemCount,
                           buffers: UnsafeMutablePointer<AudioBufferList>,
                           framesOut: UnsafeMutablePointer<CMItemCount>,
                           flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>) {
    var range = CMTimeRange.zero
    let status = MTAudioProcessingTapGetSourceAudio(tap, frames, buffers, flagsOut, &range, framesOut)
    guard status == noErr else {
      markFailed()
      return
    }
    let count = Int(framesOut.pointee)
    guard let format, count > 0 else { return }
    guard range.start.isNumeric, range.duration.isNumeric else {
      markFailed()
      return
    }
    let startSec = range.start.seconds
    let durationSec = range.duration.seconds
    let list = UnsafeMutableAudioBufferListPointer(buffers)
    let bytes = format == .float32 ? 4 : 2
    if channels == 2 && (list.count < (interleaved ? 1 : 2) || list.contains(where: { $0.mData == nil })),
       entries.contains(where: { $0.pan != nil }) {
      markFailed()
      return
    }
    var frame = 0
    while frame < count {
      // Group consecutive frames that fall in the same entry (or in none).
      let index = entryAt(startSec + Double(frame) * durationSec / Double(count))
      var end = frame + 1
      while end < count, entryAt(startSec + Double(end) * durationSec / Double(count)) == index { end += 1 }
      if index != current {
        // Only entering a continuing entry straight from its predecessor keeps the state (SPEC 4.4).
        let carries = index.map { entries[$0].continues && current == $0 - 1 } ?? false
        if !carries { state.reset() }
        current = index
      }
      if let index, entries[index].eq != nil || entries[index].duck != nil || gains[index] != nil {
        let table = biquads[index]
        let duck = ducks[index]
        let span = end - frame
        // Frame times on the composition clock, as the entry lookup above sees them.
        let firstTime = startSec + Double(frame) * durationSec / Double(count)
        let timeStep = durationSec / Double(count)
        if interleaved {
          if let data = list.first?.mData {
            let base = data.advanced(by: frame * channels * bytes)
            for channel in 0..<channels {
              AudioFxMath.process(base, format: format, frames: span, stride: channels, offset: channel,
                                  channel: channel, biquads: table, state: &state,
                                  duck: duck, firstTime: firstTime, timeStep: timeStep,
                                  panGain: channel == 0 ? gains[index]?.left : gains[index]?.right)
            }
          }
        } else {
          for channel in 0..<min(channels, list.count) {
            guard let data = list[channel].mData else { continue }
            AudioFxMath.process(data.advanced(by: frame * bytes), format: format, frames: span, stride: 1, offset: 0,
                                channel: channel, biquads: table, state: &state,
                                duck: duck, firstTime: firstTime, timeStep: timeStep,
                                panGain: channel == 0 ? gains[index]?.left : gains[index]?.right)
          }
        }
      }
      frame = end
    }
  }

  @inline(__always)
  private func entryAt(_ seconds: Double) -> Int? {
    AudioFxMath.entryIndex(entries, atUs: TimeMap.microseconds(seconds))
  }
}

private func audioFxTapInit(_ tap: MTAudioProcessingTap, _ clientInfo: UnsafeMutableRawPointer?,
                            _ storageOut: UnsafeMutablePointer<UnsafeMutableRawPointer?>) {
  // makeTap always passes the context, so storage is never null for finalize.
  guard let clientInfo else { return }
  storageOut.pointee = Unmanaged<AudioFxTap>.fromOpaque(clientInfo).retain().toOpaque()
}

private func audioFxTapFinalize(_ tap: MTAudioProcessingTap) {
  let storage = MTAudioProcessingTapGetStorage(tap)
  Unmanaged<AudioFxTap>.fromOpaque(storage).release()
}

private func audioFxTapPrepare(_ tap: MTAudioProcessingTap, _ maxFrames: CMItemCount,
                               _ description: UnsafePointer<AudioStreamBasicDescription>) {
  let storage = MTAudioProcessingTapGetStorage(tap)
  Unmanaged<AudioFxTap>.fromOpaque(storage).takeUnretainedValue().prepare(description.pointee)
}

private func audioFxTapUnprepare(_ tap: MTAudioProcessingTap) {
  let storage = MTAudioProcessingTapGetStorage(tap)
  Unmanaged<AudioFxTap>.fromOpaque(storage).takeUnretainedValue().unprepare()
}

private func audioFxTapProcess(_ tap: MTAudioProcessingTap, _ frames: CMItemCount, _ flags: MTAudioProcessingTapFlags,
                               _ buffers: UnsafeMutablePointer<AudioBufferList>,
                               _ framesOut: UnsafeMutablePointer<CMItemCount>,
                               _ flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>) {
  let storage = MTAudioProcessingTapGetStorage(tap)
  Unmanaged<AudioFxTap>.fromOpaque(storage).takeUnretainedValue()
    .process(tap, frames: frames, buffers: buffers, framesOut: framesOut, flagsOut: flagsOut)
}
