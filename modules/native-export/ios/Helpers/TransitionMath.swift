enum TransitionMath {
  enum Prior: Equatable {
    case background
    case held(index: Int, at: Double)
  }

  static func progress(start: Double, durationSec: Double, at time: Double) -> Double {
    let elapsed = time - start
    if elapsed <= 0 { return 0 }
    if elapsed >= durationSec { return 1 }
    return elapsed / durationSec
  }

  static func mix(prior: Double, current: Double, progress: Double) -> Double {
    if progress <= 0 { return prior }
    if progress >= 1 { return current }
    return prior + (current - prior) * progress
  }

  static func prior(_ video: [Segment], index: Int) -> Prior? {
    let segment = video[index]
    guard segment.transitionIn != nil else { return nil }
    if index > 0, TimeMap.microseconds(video[index - 1].end) == TimeMap.microseconds(segment.start) {
      return .held(index: index - 1, at: video[index - 1].end)
    }
    return .background
  }

  static func heldSourceUs(_ segment: Segment) -> Int64 {
    if let at = segment.freezeAt {
      return TimeMap.microseconds(segment.sourceIn + (at - segment.start) * segment.speed)
    }
    let end = min(segment.sourceOut, segment.sourceIn + (segment.end - segment.start) * segment.speed)
    return TimeMap.microseconds(end) - 1
  }

  static func windowUs(_ segment: Segment, duration: Double) -> Range<Int64>? {
    guard let transition = segment.transitionIn else { return nil }
    let start = TimeMap.microseconds(segment.start)
    let end = min(TimeMap.microseconds(segment.start + transition.durationSec),
                  TimeMap.microseconds(min(segment.end, duration)))
    return start < end ? start..<end : nil
  }
}
