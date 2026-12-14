import Foundation

// Pure helpers for the realtime preview session (SPEC realtime-gpu-preview-3a sections 7 and 8.1).
// The same shared vectors (test-vectors/preview-session-v1.json) check the JS reference and the Kotlin port.
enum PreviewSessionMath {
  static let cancelledCode = "E_CANCELLED"

  // MARK: time (7.1)

  private static func frameUs(_ fps: Int) -> Int64 { Int64(1_000_000 / max(1, fps)) }

  private static func maxUs(_ durationUs: Int64, _ fps: Int) -> Int64 { max(0, durationUs - frameUs(fps)) }

  /// NaN, negative values, -inf and 0 give 0; +inf and anything past the last frame give the last frame; otherwise round.
  static func clampTimeUs(_ timeSec: Double, durationUs: Int64, fps: Int) -> Int64 {
    if !(timeSec > 0) { return 0 }
    let us = timeSec * 1e6
    let limit = maxUs(durationUs, fps)
    if !(us < Double(limit)) { return limit }
    return Int64(us.rounded())
  }

  static func isAtEnd(positionUs: Int64, durationUs: Int64, fps: Int) -> Bool {
    positionUs >= maxUs(durationUs, fps)
  }

  // MARK: phase reducer (7.2)

  struct Phase: Equatable {
    var current: Int
    var building: Int?
    var loaded: Int?

    init(current: Int = 0, building: Int? = nil, loaded: Int? = nil) {
      self.current = current
      self.building = building
      self.loaded = loaded
    }
  }

  enum Action: Equatable {
    case load(Int)
    case buildFinished(Int, ok: Bool, code: String?)
    case command(Int)
    case release
  }

  enum Output: Equatable {
    case startBuild(Int)
    case cancelBuild(Int)
    case rejectLoad(Int, code: String)
    case pausePlayer
    case commit(Int)
    case discardBuilt(Int)
    case disposeLoaded(Int)
    case runCommand
    case dropCommand
  }

  static func reducePhase(_ phase: Phase, _ action: Action) -> (phase: Phase, outputs: [Output]) {
    var next = phase
    var outputs: [Output] = []
    switch action {
    case .load(let g):
      if g <= next.current {
        outputs.append(.rejectLoad(g, code: cancelledCode))
        break
      }
      if let b = next.building {
        outputs.append(.cancelBuild(b))
        outputs.append(.rejectLoad(b, code: cancelledCode))
      }
      if next.loaded != nil { outputs.append(.pausePlayer) }
      outputs.append(.startBuild(g))
      next.current = g
      next.building = g
    case .buildFinished(let g, let ok, let code):
      if ok {
        if g == next.building {
          outputs.append(.commit(g))
          if let l = next.loaded { outputs.append(.disposeLoaded(l)) }
          next.building = nil
          next.loaded = g
        } else {
          outputs.append(.discardBuilt(g))
        }
      } else if g == next.building {
        outputs.append(.rejectLoad(g, code: code ?? ""))
        next.building = nil
      }
    case .command(let g):
      outputs.append(g == next.loaded ? .runCommand : .dropCommand)
    case .release:
      if let b = next.building {
        outputs.append(.cancelBuild(b))
        outputs.append(.rejectLoad(b, code: cancelledCode))
      }
      if let l = next.loaded { outputs.append(.disposeLoaded(l)) }
      next.building = nil
      next.loaded = nil
    }
    return (next, outputs)
  }

  // MARK: seek queue (7.3)

  /// One seek runs at a time; the latest request wins.
  struct SeekQueue {
    private(set) var inFlight: Int64?
    private(set) var pending: Int64?

    init() {}

    /// Returns the value to start now, or nil (a duplicate, or queued as pending).
    mutating func request(_ t: Int64) -> Int64? {
      guard let flight = inFlight else {
        inFlight = t
        return t
      }
      if t == flight && pending == nil { return nil }
      pending = t
      return nil
    }

    /// The running seek finished. Returns the pending value to start next, if any.
    mutating func finished() -> Int64? {
      inFlight = pending
      pending = nil
      return inFlight
    }

    mutating func reset() {
      inFlight = nil
      pending = nil
    }
  }

  // MARK: capabilities (8.1)

  /// Plan capabilities minus the sticker overlay (drawn by RN), plus the two preview features. Ascending, no duplicates.
  static func previewCapabilities(from planCapabilities: [String]) -> [String] {
    var names = Set(planCapabilities)
    names.remove("overlay.sticker")
    names.insert("preview.base")
    names.insert("preview.speed")
    return names.sorted()
  }
}
