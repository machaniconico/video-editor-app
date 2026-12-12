enum ReverseMath {
  static let version = 1
  static let maxWindowUs: Int64 = 60_000_000
  static let maxSourceUs: Int64 = 86_400_000_000
  static let maxLongEdge = 1920
  static let maxShortEdge = 1080
  static let ptsToleranceUs: Int64 = 1_000

  struct Window: Equatable {
    let inUs: Int64
    let outUs: Int64
    var length: Int64 { outUs - inUs }
  }

  struct Frame: Equatable {
    let sourcePtsUs: Int64
    let ptsUs: Int64
    let durationUs: Int64
  }

  struct AudioRange: Equatable {
    let first: Int64
    let count: Int64
  }

  static func window(inUs: Double, outUs: Double) throws -> Window {
    guard inUs >= 0, outUs > inUs, outUs <= Double(maxSourceUs),
          outUs - inUs <= Double(maxWindowUs), inUs.rounded(.towardZero) == inUs,
          outUs.rounded(.towardZero) == outUs else {
      throw ExportFailure("E_PLAN_INVALID", "Invalid reverse window")
    }
    return Window(inUs: Int64(inUs), outUs: Int64(outUs))
  }

  static func frameMap(ptsUs: [Int64], window: Window) throws -> [Frame] {
    let sorted = ptsUs.sorted()
    guard let last = sorted.lastIndex(where: { $0 < window.outUs }),
          !zip(sorted, sorted.dropFirst()).contains(where: { $0 == $1 }) else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Missing or duplicate decoded frame timestamps")
    }
    let first = sorted.lastIndex(where: { $0 <= window.inUs }) ?? 0
    return (first...last).reversed().map { index in
      let end = index == last ? window.outUs : sorted[index + 1]
      let start = index == first ? window.inUs : sorted[index]
      return Frame(sourcePtsUs: sorted[index], ptsUs: window.outUs - end, durationUs: end - start)
    }
  }

  static func audioFrames(window: Window, sampleRate: Int) -> AudioRange {
    func nearestFrame(_ us: Int64) -> Int64 {
      (us * Int64(sampleRate) + 500_000) / 1_000_000
    }
    let first = nearestFrame(window.inUs)
    return AudioRange(first: first, count: nearestFrame(window.outUs) - first)
  }

  static func sourceAllowed(width: Int, height: Int) -> Bool {
    min(width, height) > 0 && max(width, height) <= maxLongEdge && min(width, height) <= maxShortEdge
  }

  static func videoBitrate(width: Int, height: Int) -> Int {
    min(max(width * height * 20, 4_000_000), 48_000_000)
  }

  static func requiredBytes(window: Window, width: Int, height: Int) -> Int64 {
    let bits = window.length * Int64(videoBitrate(width: width, height: height))
    return 33_554_432 + (bits + 3_999_999) / 4_000_000
  }

  static func outputMatches(_ frames: [Frame], writtenPtsUs: [Int64]) -> Bool {
    frames.count == writtenPtsUs.count &&
      zip(writtenPtsUs, writtenPtsUs.dropFirst()).allSatisfy { $0 < $1 } &&
      zip(frames, writtenPtsUs).allSatisfy { frame, pts in
        (frame.ptsUs - ptsToleranceUs...frame.ptsUs + ptsToleranceUs).contains(pts)
      }
  }
}
