import CoreMedia
import Foundation

enum TimeMap {
  static func sourceTime(_ segments: [Segment], at time: Double) -> Double? {
    segments.first { $0.start <= time && time < $0.end }.map {
      $0.sourceIn + (time - $0.start) * $0.speed
    }
  }

  static func frameCount(duration: Double, fps: Int) -> Int64 {
    Int64((duration * Double(fps)).rounded())
  }

  static func microseconds(_ seconds: Double) -> Int64 {
    Int64((seconds * 1_000_000).rounded())
  }

  static func clip(_ segment: Segment, to duration: Double) -> Segment? {
    let end = min(segment.end, duration)
    guard end > segment.start else { return nil }
    let sourceOut = min(segment.sourceOut, segment.sourceIn + (end - segment.start) * segment.speed)
    return Segment(uri: segment.uri, start: segment.start, end: end, sourceIn: segment.sourceIn,
                   sourceOut: sourceOut, speed: segment.speed, gain: segment.gain, geom: segment.geom,
                   look: segment.look, opacity: segment.opacity, freezeAt: segment.freezeAt,
                   transform: segment.transform, transitionIn: segment.transitionIn, eq: segment.eq,
                   fade: segment.fade, chroma: segment.chroma, duck: segment.duck, blend: segment.blend,
                   masks: segment.masks, polyMasks: segment.polyMasks, blur: segment.blur, pan: segment.pan)
  }

  struct InsertRange: Equatable {
    let sourceInUs: Int64
    let sourceOutUs: Int64
    let outputStartUs: Int64
    let outputUs: Int64
  }

  // Clipping at either track boundary leaves a gap at that end of the planned output span.
  // Nil skips a range before the track starts or a span that rounds to 0 µs.
  static func insertRange(_ segment: Segment, availableStartUs: Int64, availableEndUs: Int64) throws -> InsertRange? {
    let plannedStartUs = microseconds(segment.start)
    let outputUs = microseconds(segment.end) - plannedStartUs
    guard outputUs > 0 else { return nil }
    let requestedInUs = microseconds(segment.sourceIn)
    let requestedOutUs = microseconds(segment.sourceOut)
    guard requestedInUs < availableEndUs else {
      throw ExportFailure("E_INPUT_UNREADABLE", "Range starts at or past the end of \(segment.uri)")
    }
    guard requestedOutUs > availableStartUs else { return nil }
    let sourceInUs = max(requestedInUs, availableStartUs)
    let sourceOutUs = min(requestedOutUs, availableEndUs)
    guard sourceOutUs > sourceInUs else { return nil }
    guard sourceInUs > requestedInUs || sourceOutUs < requestedOutUs else {
      return InsertRange(sourceInUs: sourceInUs, sourceOutUs: sourceOutUs,
                         outputStartUs: plannedStartUs, outputUs: outputUs)
    }
    let delayUs = (Double(sourceInUs - requestedInUs) / segment.speed).rounded()
    guard delayUs < Double(outputUs) else { return nil }
    let outputStartUs = plannedStartUs + Int64(delayUs)
    let remainingUs = outputUs - Int64(delayUs)
    let clippedUs = (Double(sourceOutUs - sourceInUs) / segment.speed).rounded()
    let shortenedUs = clippedUs < Double(remainingUs) ? Int64(clippedUs) : remainingUs
    guard shortenedUs > 0 else { return nil }
    return InsertRange(sourceInUs: sourceInUs, sourceOutUs: sourceOutUs,
                       outputStartUs: outputStartUs, outputUs: shortenedUs)
  }

  static func eofHoldRange(_ segment: Segment, inserted: InsertRange,
                           nextStart: Double?, duration: Double) -> Range<Int64>? {
    guard inserted.sourceOutUs < microseconds(segment.sourceOut) else { return nil }
    let start = inserted.outputStartUs + inserted.outputUs
    let end = microseconds(min(segment.end, nextStart ?? duration, duration))
    return start < end ? start..<end : nil
  }

  static func eofHoldSourceRange(_ available: CMTimeRange) -> CMTimeRange? {
    guard available.start.isNumeric, available.end.isNumeric, available.duration > .zero else { return nil }
    // The end is exclusive. A short source slice keeps the hold on the normal video track.
    let start = max(available.start, available.end - CMTime(value: 1, timescale: 1_000_000))
    return CMTimeRange(start: start, end: available.end)
  }
}
