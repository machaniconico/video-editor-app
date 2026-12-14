import AVFoundation
import ExpoModulesCore
import Foundation

// Realtime GPU preview (SPEC realtime-gpu-preview-3a sections 6 and 8).
// Everything in this file runs on the main thread. A build (plan parse + MediaComposition) runs in a
// cancellable Task and comes back to main, where PreviewSessionMath.reducePhase decides what to keep.

/// Event sink of the module: (sessionId, generation, type, extra fields).
typealias PreviewEventSink = (String, Int, String, [String: Any]) -> Void

final class PreviewSessionManager {
  static let shared = PreviewSessionManager()

  var emit: PreviewEventSink?
  private(set) var session: PreviewSession?
  private let views = NSHashTable<NativePreviewView>.weakObjects()
  fileprivate var liveBuilds = 0
  fileprivate var livePlayers = 0
  // Highest generation of a released session per id: a load that was queued before the release
  // must not bring the session back (JS reuses the id, but always with a newer generation).
  private var releasedThrough: [String: Int] = [:]
  // Ids released by a runtime reload / module teardown: their runtime is gone, so no load is accepted.
  private var closedIds = Set<String>()

  static let scratchRoot = FileManager.default.temporaryDirectory.appendingPathComponent("NativePreview", isDirectory: true)

  private init() {}

  // MARK: bridge entry points (main thread)

  func load(sessionId: String, generation: Int, json: String, startSec: Double, promise: Promise) {
    dispatchPrecondition(condition: .onQueue(.main))
    if closedIds.contains(sessionId) || generation <= (releasedThrough[sessionId] ?? 0) {
      return promise.reject(PreviewSessionMath.cancelledCode, "Preview session released")
    }
    if let current = session, current.id != sessionId {
      // Only one live session: a different session id replaces the existing one.
      releaseSession()
    }
    let target: PreviewSession
    if let current = session {
      target = current
    } else {
      target = PreviewSession(id: sessionId, manager: self)
      session = target
      bindViews()
    }
    target.load(generation: generation, json: json, startSec: startSec, promise: promise)
  }

  func play(sessionId: String, generation: Int, promise: Promise) {
    guard let session, session.id == sessionId else { return promise.resolve(nil) }
    session.play(generation: generation, promise: promise)
  }

  func pause(sessionId: String, generation: Int, promise: Promise) {
    guard let session, session.id == sessionId else { return promise.resolve(nil) }
    session.pause(generation: generation, promise: promise)
  }

  func seek(sessionId: String, generation: Int, timeSec: Double, promise: Promise) {
    guard let session, session.id == sessionId else {
      return promise.resolve(["timeSec": max(0, timeSec.isFinite ? timeSec : 0), "applied": false])
    }
    session.seek(generation: generation, timeSec: timeSec, promise: promise)
  }

  func setVolume(sessionId: String, volume: Double) {
    guard let session, session.id == sessionId else { return }
    session.setVolume(volume)
  }

  /// Runs after every previewLoad queued before it (both hop controller.queue → main in call order).
  func release(sessionId: String) {
    guard let session, session.id == sessionId else { return }
    releaseSession()
  }

  /// Export / reverse render started: free the decoders and tell JS (SPEC 6).
  func releaseForExport() {
    guard let current = session else { return }
    let generation = current.eventGeneration
    let id = current.id
    releaseSession()
    emit?(id, generation, "interrupted", ["reason": "export"])
  }

  func enterBackground() {
    session?.interruptForBackground()
  }

  func releaseAll() {
    if let current = session { closedIds.insert(current.id) }
    releaseSession()
  }

  func debugStats() -> [String: Int] {
    let scratch = (try? FileManager.default.contentsOfDirectory(at: Self.scratchRoot, includingPropertiesForKeys: nil))?.count ?? 0
    return ["sessions": session == nil ? 0 : 1, "players": livePlayers, "builds": liveBuilds, "scratch": scratch]
  }

  // MARK: views

  func register(_ view: NativePreviewView) {
    views.add(view)
    view.attach(player: session.flatMap { $0.id == view.sessionId ? $0.player : nil })
    session?.displayAttachmentChanged()
  }

  func unregister(_ view: NativePreviewView) {
    views.remove(view)
    session?.displayAttachmentChanged()
  }

  fileprivate func displayLayers(for player: AVPlayer) -> [AVPlayerLayer] {
    views.allObjects.filter { $0.window != nil && $0.playerLayer.player === player }.map(\.playerLayer)
  }

  private func bindViews() {
    for view in views.allObjects {
      view.attach(player: session.flatMap { $0.id == view.sessionId ? $0.player : nil })
    }
  }

  private func releaseSession() {
    guard let current = session else { return }
    releasedThrough[current.id] = max(releasedThrough[current.id] ?? 0, current.latestRequestedGeneration)
    session = nil
    current.release()
    bindViews()
  }
}

final class PreviewSession {
  private typealias Math = PreviewSessionMath

  let id: String
  let player: AVPlayer
  private weak var manager: PreviewSessionManager?

  private struct Build {
    let generation: Int
    let scratch: URL
    let task: Task<Void, Never>
  }

  private final class Loaded {
    let generation: Int
    let item: AVPlayerItem
    let composition: MediaComposition
    let scratch: URL
    let durationUs: Int64
    let fps: Int
    var statusObservation: NSKeyValueObservation?
    var displayObservations: [NSKeyValueObservation] = []
    var endObserver: NSObjectProtocol?
    var failObserver: NSObjectProtocol?
    var pendingLoad: Promise?
    var startUs: Int64 = 0
    var startSeekIssued = false
    var startSeekFinished = false

    init(generation: Int, item: AVPlayerItem, composition: MediaComposition, scratch: URL, durationUs: Int64, fps: Int) {
      self.generation = generation
      self.item = item
      self.composition = composition
      self.scratch = scratch
      self.durationUs = durationUs
      self.fps = fps
    }
  }

  private var phase = Math.Phase()
  private var build: Build?
  private var loaded: Loaded?
  // The previously committed generation between `commit` and its `disposeLoaded` output.
  private var retiring: Loaded?
  private var startByGeneration: [Int: Double] = [:]
  private var loadPromises: [Int: Promise] = [:]
  private var seeks = Math.SeekQueue()
  private var inFlightSeekPromises: [Promise] = []
  private var pendingSeekPromise: Promise?
  private var timeObserver: Any?
  private var wantsPlaying = false
  private var released = false

  /// The newest generation JS may be waiting on: an in-flight build wins over the loaded one, so an
  /// interruption during a generation switch reaches the JS model (which is already on the new generation).
  var latestRequestedGeneration: Int { phase.current }

  var eventGeneration: Int { max(phase.loaded ?? phase.current, phase.building ?? 0) }

  init(id: String, manager: PreviewSessionManager) {
    self.id = id
    self.manager = manager
    player = AVPlayer()
    player.actionAtItemEnd = .none
    player.automaticallyWaitsToMinimizeStalling = false
    manager.livePlayers += 1
  }

  deinit {
    manager?.livePlayers -= 1
  }

  // MARK: load

  func load(generation: Int, json: String, startSec: Double, promise: Promise) {
    guard !released else { return promise.reject("E_CANCELLED", "Preview session released") }
    // A duplicate or older generation never replaces a pending promise: settle the incoming call now.
    guard generation > phase.current else {
      return promise.reject(Math.cancelledCode, "Preview load superseded")
    }
    if let old = loaded { cancelPendingLoad(old) }
    loadPromises[generation] = promise
    startByGeneration[generation] = startSec
    apply(Math.reducePhase(phase, .load(generation)), json: json)
  }

  private func apply(_ result: (phase: Math.Phase, outputs: [Math.Output]), json: String? = nil,
                     built: (MediaComposition, URL)? = nil) {
    phase = result.phase
    for output in result.outputs {
      switch output {
      case .startBuild(let g):
        if let json { startBuild(generation: g, json: json) }
      case .cancelBuild(let g):
        if let current = build, current.generation == g {
          current.task.cancel()
          build = nil
          manager?.liveBuilds -= 1
          Self.removeScratch(current.scratch)
        }
      case .rejectLoad(let g, let code):
        startByGeneration.removeValue(forKey: g)
        loadPromises.removeValue(forKey: g)?.reject(code, code == Math.cancelledCode ? "Preview load superseded" : "Preview load failed")
      case .pausePlayer:
        wantsPlaying = false
        player.pause()
      case .commit(let g):
        if let built { commit(generation: g, composition: built.0, scratch: built.1) }
      case .discardBuilt:
        if let built { Self.removeScratch(built.1) }
      case .disposeLoaded(let g):
        if let old = retiring, old.generation == g {
          retiring = nil
          dispose(old)
        } else if let old = loaded, old.generation == g {
          dispose(old)
        }
      case .runCommand, .dropCommand:
        break
      }
    }
  }

  private func startBuild(generation: Int, json: String) {
    let scratch = PreviewSessionManager.scratchRoot.appendingPathComponent(UUID().uuidString, isDirectory: true)
    manager?.liveBuilds += 1
    let task = Task.detached(priority: .userInitiated) { [weak self] in
      let outcome: Result<MediaComposition, Error>
      do {
        try FileManager.default.createDirectory(at: PreviewSessionManager.scratchRoot, withIntermediateDirectories: true)
        let plan = try PlanParser.parse(json)
        try Task.checkCancellation()
        outcome = .success(try await MediaComposition.build(plan, scratch: scratch, audioMode: .playback))
      } catch {
        outcome = .failure(error)
      }
      let result = outcome
      DispatchQueue.main.async {
        guard let self else {
          Self.removeScratch(scratch)
          return
        }
        self.finishBuild(generation: generation, scratch: scratch, result: result)
      }
    }
    build = Build(generation: generation, scratch: scratch, task: task)
  }

  private func finishBuild(generation: Int, scratch: URL, result: Result<MediaComposition, Error>) {
    if let current = build, current.generation == generation {
      build = nil
      manager?.liveBuilds -= 1
    }
    switch result {
    case .success(let composition):
      let step = Math.reducePhase(phase, .buildFinished(generation, ok: true, code: nil))
      if released || step.outputs.contains(.discardBuilt(generation)) {
        Self.removeScratch(scratch)
        phase = step.phase
        return
      }
      apply(step, built: (composition, scratch))
    case .failure(let error):
      Self.removeScratch(scratch)
      let code = Self.code(error)
      apply(Math.reducePhase(phase, .buildFinished(generation, ok: false, code: code)))
    }
  }

  // MARK: commit / dispose

  private func commit(generation: Int, composition: MediaComposition, scratch: URL) {
    resetSeeks()
    let item = AVPlayerItem(asset: composition.asset)
    item.videoComposition = composition.video
    item.audioMix = composition.audio
    item.audioTimePitchAlgorithm = .spectral
    let durationUs = composition.duration.convertScale(1_000_000, method: .roundHalfAwayFromZero).value
    let fps = max(1, Int(composition.video.frameDuration.timescale) / max(1, Int(composition.video.frameDuration.value)))
    let next = Loaded(generation: generation, item: item, composition: composition, scratch: scratch, durationUs: durationUs, fps: fps)
    next.pendingLoad = loadPromises.removeValue(forKey: generation)
    let startSec = startByGeneration.removeValue(forKey: generation) ?? 0
    next.startUs = Math.clampTimeUs(startSec, durationUs: durationUs, fps: fps)
    retiring = loaded
    loaded = next
    wantsPlaying = false
    player.pause()
    player.replaceCurrentItem(with: item)
    installTimeObserver()

    next.statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self, weak next] item, _ in
      DispatchQueue.main.async {
        guard let self, let next, self.loaded === next else { return }
        switch item.status {
        case .readyToPlay:
          self.finishLoadIfNeeded(next)
        case .failed:
          self.fail(next, code: Self.code(item.error ?? ExportFailure("E_ENCODER", "Preview item failed")))
        default:
          break
        }
      }
    }
    next.endObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
    ) { [weak self, weak next] _ in
      guard let self, let next, self.loaded === next, self.wantsPlaying else { return }
      // Loop like the expo player (`loop = true`): back to the start and keep playing.
      // Goes through SeekQueue; a user seek in flight or pending wins and the loop is skipped.
      let looped = self.seekInternally(toUs: 0, loaded: next) { [weak self, weak next] in
        guard let self, let next, self.loaded === next, self.wantsPlaying else { return }
        self.player.play()
      }
      if looped {
        self.manager?.emit?(self.id, next.generation, "loop", [:])
      } else {
        // The user's seek moves the playhead; keep the rate so playback resumes from its target.
        self.player.play()
      }
    }
    next.failObserver = NotificationCenter.default.addObserver(
      forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main
    ) { [weak self, weak next] note in
      guard let self, let next, self.loaded === next else { return }
      let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
      self.fail(next, code: Self.code(error ?? ExportFailure("E_ENCODER", "Preview playback failed")))
    }
  }

  /// First readyToPlay: seek with zero tolerance, then wait for the attached display.
  private func finishLoadIfNeeded(_ next: Loaded) {
    guard next.pendingLoad != nil, !next.startSeekIssued else { return }
    next.startSeekIssued = true
    seekToStart(next, attempt: 0)
  }

  private func seekToStart(_ next: Loaded, attempt: Int) {
    let start = CMTime(value: next.startUs, timescale: 1_000_000)
    player.seek(to: start, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak next] finished in
      DispatchQueue.main.async {
        guard let self, let next, self.loaded === next, !self.released, next.pendingLoad != nil else { return }
        guard finished else {
          if attempt < Self.startSeekRetries {
            self.seekToStart(next, attempt: attempt + 1)
          } else {
            // §6 contract code (same as other playback failures). fail() releases before rejecting.
            self.fail(next, code: "E_ENCODER", message: "Preview start seek did not finish")
          }
          return
        }
        next.startSeekFinished = true
        self.displayAttachmentChanged()
      }
    }
  }

  fileprivate func displayAttachmentChanged() {
    guard let next = loaded, next.startSeekFinished, let promise = next.pendingLoad else { return }
    let layers = manager?.displayLayers(for: player) ?? []
    stopObservingDisplay(next)
    if !layers.isEmpty, !layers.contains(where: \.isReadyForDisplay) {
      next.displayObservations = layers.map {
        $0.observe(\.isReadyForDisplay, options: [.initial, .new]) { [weak self, weak next] layer, _ in
          guard layer.isReadyForDisplay else { return }
          DispatchQueue.main.async {
            guard let self, let next, self.loaded === next else { return }
            self.displayAttachmentChanged()
          }
        }
      }
      return
    }
    next.pendingLoad = nil
    promise.resolve([
      "generation": next.generation,
      "durationSec": Double(next.durationUs) / 1e6,
      "width": Int(next.composition.video.renderSize.width),
      "height": Int(next.composition.video.renderSize.height),
    ])
  }

  private func stopObservingDisplay(_ target: Loaded) {
    for observation in target.displayObservations { observation.invalidate() }
    target.displayObservations.removeAll()
  }

  private func cancelPendingLoad(_ target: Loaded) {
    stopObservingDisplay(target)
    let promise = target.pendingLoad
    target.pendingLoad = nil
    promise?.reject(Math.cancelledCode, "Preview load superseded")
  }

  private func fail(_ target: Loaded, code: String, message: String = "Preview item failed") {
    if let promise = target.pendingLoad {
      target.pendingLoad = nil
      if let manager {
        manager.release(sessionId: id)
      } else {
        release()
      }
      promise.reject(code, message)
      return
    }
    wantsPlaying = false
    player.pause()
    manager?.emit?(id, target.generation, "error", ["code": code])
  }

  private func dispose(_ target: Loaded) {
    cancelPendingLoad(target)
    target.statusObservation?.invalidate()
    target.statusObservation = nil
    if let observer = target.endObserver { NotificationCenter.default.removeObserver(observer) }
    if let observer = target.failObserver { NotificationCenter.default.removeObserver(observer) }
    target.endObserver = nil
    target.failObserver = nil
    if player.currentItem === target.item { player.replaceCurrentItem(with: nil) }
    Self.removeScratch(target.scratch)
    if loaded === target { loaded = nil }
  }

  // MARK: transport

  func play(generation: Int, promise: Promise) {
    guard command(generation), let current = loaded, current.pendingLoad == nil else { return promise.resolve(nil) }
    let positionUs = player.currentTime().convertScale(1_000_000, method: .roundHalfAwayFromZero).value
    wantsPlaying = true
    if Math.isAtEnd(positionUs: positionUs, durationUs: current.durationUs, fps: current.fps) {
      _ = seekInternally(toUs: 0, loaded: current)
    }
    player.rate = 1.0
    promise.resolve(nil)
  }

  func pause(generation: Int, promise: Promise) {
    guard command(generation) else { return promise.resolve(nil) }
    wantsPlaying = false
    player.pause()
    promise.resolve(nil)
  }

  func seek(generation: Int, timeSec: Double, promise: Promise) {
    // §6: seeks are accepted only after load has resolved. While the initial start seek (which runs
    // outside SeekQueue and may retry) is pending, a user seek could race it and be overwritten.
    guard command(generation), let current = loaded, current.pendingLoad == nil else {
      return promise.resolve(["timeSec": max(0, timeSec.isFinite ? timeSec : 0), "applied": false])
    }
    let target = Math.clampTimeUs(timeSec, durationUs: current.durationUs, fps: current.fps)
    let flightBefore = seeks.inFlight
    if let start = seeks.request(target) {
      inFlightSeekPromises = [promise]
      runSeek(start, loaded: current)
    } else if flightBefore == target && seeks.pending == nil {
      inFlightSeekPromises.append(promise)
    } else {
      pendingSeekPromise?.resolve(["timeSec": timeSec, "applied": false])
      pendingSeekPromise = promise
    }
  }

  /// Seek started by the session itself (loop / play at end). Goes through SeekQueue but never
  /// overrides a user seek: if one is in flight (or pending), nothing is issued and false is returned.
  @discardableResult
  private func seekInternally(toUs us: Int64, loaded current: Loaded, then: (() -> Void)? = nil) -> Bool {
    guard seeks.inFlight == nil, let start = seeks.request(us) else { return false }
    inFlightSeekPromises = []
    runSeek(start, loaded: current, then: then)
    return true
  }

  private func runSeek(_ us: Int64, loaded current: Loaded, then: (() -> Void)? = nil) {
    player.seek(to: CMTime(value: us, timescale: 1_000_000), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak current] finished in
      DispatchQueue.main.async {
        guard let self, let current, self.loaded === current, self.seeks.inFlight == us else { return }
        let done = self.inFlightSeekPromises
        self.inFlightSeekPromises = []
        for promise in done { promise.resolve(["timeSec": Double(us) / 1e6, "applied": finished]) }
        if finished { then?() }
        if let next = self.seeks.finished() {
          self.inFlightSeekPromises = self.pendingSeekPromise.map { [$0] } ?? []
          self.pendingSeekPromise = nil
          self.runSeek(next, loaded: current)
        }
      }
    }
  }

  private func resetSeeks() {
    seeks.reset()
    let waiting = inFlightSeekPromises + (pendingSeekPromise.map { [$0] } ?? [])
    inFlightSeekPromises = []
    pendingSeekPromise = nil
    for promise in waiting { promise.resolve(["timeSec": 0.0, "applied": false]) }
  }

  func setVolume(_ volume: Double) {
    player.volume = Float(min(1, max(0, volume.isFinite ? volume : 1)))
  }

  /// Stale generations do nothing (SPEC 6).
  private func command(_ generation: Int) -> Bool {
    let step = Math.reducePhase(phase, .command(generation))
    return step.outputs == [.runCommand]
  }

  /// Also reported while a load is in flight, so JS drops its play intent before that load resolves.
  func interruptForBackground() {
    guard !released, loaded != nil || build != nil else { return }
    wantsPlaying = false
    player.pause()
    manager?.emit?(id, eventGeneration, "interrupted", ["reason": "background"])
  }

  // MARK: time

  private func installTimeObserver() {
    guard timeObserver == nil else { return }
    timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 10), queue: .main) { [weak self] time in
      guard let self, let current = self.loaded, self.wantsPlaying, self.player.rate != 0 else { return }
      if current.composition.audioFx.contains(where: \.failed) {
        self.fail(current, code: "E_ENCODER")
        return
      }
      let seconds = time.seconds
      guard seconds.isFinite else { return }
      self.manager?.emit?(self.id, current.generation, "time", ["timeSec": seconds])
    }
  }

  // MARK: release

  func release() {
    guard !released else { return }
    released = true
    // Order (SPEC 8.3): observers → pause → detach item → cancel build → drop taps → scratch.
    if let observer = timeObserver {
      player.removeTimeObserver(observer)
      timeObserver = nil
    }
    let step = Math.reducePhase(phase, .release)
    wantsPlaying = false
    player.pause()
    resetSeeks()
    apply(step)
    player.replaceCurrentItem(with: nil)
    if let current = build {
      current.task.cancel()
      build = nil
      manager?.liveBuilds -= 1
      Self.removeScratch(current.scratch)
    }
    for (_, promise) in loadPromises { promise.reject(Math.cancelledCode, "Preview session released") }
    loadPromises = [:]
    startByGeneration = [:]
  }

  // MARK: helpers

  private static let startSeekRetries = 2

  fileprivate static func removeScratch(_ url: URL) {
    try? FileManager.default.removeItem(at: url)
  }

  static func code(_ error: Error) -> String {
    if error is CancellationError { return Math.cancelledCode }
    if let failure = error as? ExportFailure {
      return failure.code == "E_PLAN_VERSION" ? "E_UNSUPPORTED_VERSION" : failure.code
    }
    return MediaPipeline.failure(error).code
  }
}
