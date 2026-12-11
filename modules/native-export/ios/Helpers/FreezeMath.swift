// Time arithmetic of RenderPlan v2 `freeze`, in the rounded microseconds of TimeMap.
enum FreezeMath {
  struct Timing: Equatable {
    let holdStartUs: Int64
    let holdEndUs: Int64
    // The source instant whose frame is held.
    let sourceUs: Int64
  }

  struct SourceRange: Equatable {
    let startUs: Int64
    let endUs: Int64
  }

  // Nil when the segment has no freeze, or when nothing of it is left to hold inside the output.
  static func timing(_ segment: Segment, _ duration: Double) -> Timing? {
    guard let at = segment.freezeAt else { return nil }
    let holdStartUs = max(TimeMap.microseconds(at), TimeMap.microseconds(segment.start))
    let holdEndUs = TimeMap.microseconds(min(segment.end, duration))
    guard holdEndUs > holdStartUs else { return nil }
    let sourceUs = TimeMap.microseconds(segment.sourceIn + (at - segment.start) * segment.speed)
    return Timing(holdStartUs: holdStartUs, holdEndUs: holdEndUs, sourceUs: sourceUs)
  }

  // The 1 µs of source showing the frame that is on screen at `sourceUs`, within the track's
  // [start, end). At or past the end that is the last frame. Nil before the track starts, or when the
  // track is empty.
  static func sourceRange(_ sourceUs: Int64, _ availableStartUs: Int64, _ availableEndUs: Int64) -> SourceRange? {
    guard sourceUs >= availableStartUs, availableEndUs > availableStartUs else { return nil }
    let start = min(sourceUs, availableEndUs - 1)
    return SourceRange(startUs: start, endUs: start + 1)
  }
}
