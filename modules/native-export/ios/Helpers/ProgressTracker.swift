final class ProgressTracker {
  private var lastProgress = 0.0
  private var lastAt: Int64?
  private var ended = false

  func update(_ progress: Double, now: Int64) -> Double? {
    guard !ended, progress.isFinite, remainingDelay(now) == 0 else { return nil }
    let capped = min(0.99, max(0, progress))
    guard capped >= lastProgress else { return nil }
    lastProgress = capped
    lastAt = now
    return capped
  }

  func remainingDelay(_ now: Int64) -> Int {
    guard let lastAt else { return 0 }
    return Int(max(0, 100 - (now - lastAt)))
  }

  func finish() -> Double? {
    guard !ended else { return nil }
    ended = true
    return 1
  }

  func cancel() {
    ended = true
  }
}
