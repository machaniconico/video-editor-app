import Darwin
import ExpoModulesCore
import UIKit

struct ExportDestination {
  let final: URL
  let partial: URL

  init(_ uri: String) throws {
    guard uri.hasPrefix("file://"), let url = URL(string: uri), url.isFileURL,
          url.query == nil, url.fragment == nil, url.path.hasPrefix("/"),
          url.host == nil || url.host == "" || url.host == "localhost",
          !url.hasDirectoryPath, !url.lastPathComponent.isEmpty else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output must be a local file URL")
    }
    final = url.standardizedFileURL
    partial = final.deletingPathExtension().appendingPathExtension("partial.mp4")
    let directory = final.deletingLastPathComponent()
    var isDirectory: ObjCBool = false
    let files = FileManager.default
    guard files.fileExists(atPath: directory.path, isDirectory: &isDirectory), isDirectory.boolValue,
          files.isWritableFile(atPath: directory.path), !Self.exists(final), !Self.exists(partial) else {
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Output already exists or its directory is unwritable")
    }
  }

  static func exists(_ url: URL) -> Bool {
    var entry = stat()
    // Unlike fileExists, lstat also detects dangling symlinks.
    return lstat(url.path, &entry) == 0
  }

  func publish() throws {
    guard renamex_np(partial.path, final.path, UInt32(RENAME_EXCL)) == 0 else {
      let reason = String(cString: strerror(errno))
      throw ExportFailure("E_OUTPUT_UNWRITABLE", "Cannot publish the MP4: \(reason)")
    }
  }
}

// Job state is confined to queue. Other queues deliver results or immutable identifiers.
final class ExportController: @unchecked Sendable {
  static let shared = ExportController()
  let queue = DispatchQueue(label: "NativeExport.state", qos: .userInitiated)

  private final class Job: @unchecked Sendable {
    let ticket: JobGate.Ticket
    let owner: UUID
    let uri: String
    var output: Output?
    var sizeBytes = 0
    let destination: ExportDestination
    let promise: Promise
    let emit: (Double) -> Void
    let progress = ProgressTracker()
    let scratch = ExportScratch.make(in: FileManager.default.temporaryDirectory)
    var backgroundTask = UIBackgroundTaskIdentifier.invalid
    var preparation: Task<Void, Never>?
    var pipeline: MediaPipeline?
    var streamsRemaining = 2
    var stopping = false

    init(ticket: JobGate.Ticket, owner: UUID, uri: String,
         destination: ExportDestination, promise: Promise, emit: @escaping (Double) -> Void) {
      self.ticket = ticket
      self.owner = owner
      self.uri = uri
      self.destination = destination
      self.promise = promise
      self.emit = emit
    }
  }

  private final class ReverseJob: @unchecked Sendable {
    let ticket: JobGate.Ticket
    let owner: UUID
    let uri: String
    let window: ReverseMath.Window
    let destination: ExportDestination
    let promise: Promise
    let emit: (Double) -> Void
    let progress = ProgressTracker()
    let scratch = ExportScratch.make(in: FileManager.default.temporaryDirectory)
    var task: Task<Void, Never>?
    var backgroundTask = UIBackgroundTaskIdentifier.invalid

    init(ticket: JobGate.Ticket, owner: UUID, uri: String, window: ReverseMath.Window,
         destination: ExportDestination, promise: Promise, emit: @escaping (Double) -> Void) {
      self.ticket = ticket
      self.owner = owner
      self.uri = uri
      self.window = window
      self.destination = destination
      self.promise = promise
      self.emit = emit
    }
  }

  private let gate = JobGate()
  private var current: Job?
  private var proxy: Job?
  private var pipelineJob: Job? { current ?? proxy }
  private var reverse: ReverseJob?
  let frames = FrameRenderer()
  var isExporting: Bool { current != nil || reverse != nil }
  // Called on `queue` when an export or reverse render is accepted. The module releases the realtime
  // preview here so the job does not compete with it for hardware decoders (SPEC 3A §6).
  var willStartJob: (() -> Void)?

  private init() {}

  // The Expo entry points and all mutation of the current job run on queue.
  func start(json: String, uri: String, id: String, owner: UUID, promise: Promise,
             emit: @escaping (Double) -> Void) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let ticket = gate.start(id) else {
      promise.reject("E_BUSY", "An export is already running")
      return
    }
    willStartJob?()
    frames.cancel(failure: .cancelled)
    do {
      let plan = try PlanParser.parse(json)
      let destination = try ExportDestination(uri)
      let job = Job(ticket: ticket, owner: owner, uri: uri,
                    destination: destination, promise: promise, emit: emit)
      ExportScratch.sweep(in: job.scratch.deletingLastPathComponent(), keeping: job.scratch)
      current = job
      beginBackgroundTask(for: job, plan: plan)
    } catch {
      let failure = exportFailure(error)
      gate.settle(ticket) { _ in promise.reject(failure.code, failure.message) }
    }
  }

  func startProxy(source: String, uri: String, resolution: Double, quality: String, id: String,
                  owner: UUID, promise: Promise, emit: @escaping (Double) -> Void) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let ticket = gate.start(id) else {
      promise.reject("E_BUSY", "Another job is active")
      return
    }
    do {
      let destination = try ExportDestination(uri)
      guard let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first,
            destination.final.deletingLastPathComponent().resolvingSymlinksInPath().path ==
              cache.resolvingSymlinksInPath().path else {
        throw ExportFailure("E_OUTPUT_UNWRITABLE", "Proxy must be in the cache directory")
      }
      let job = Job(ticket: ticket, owner: owner, uri: uri, destination: destination, promise: promise, emit: emit)
      proxy = job
      job.preparation = Task.detached(priority: .utility) {
        let result: Result<(MediaComposition, Output), Error>
        do {
          guard await MainActor.run(body: { UIApplication.shared.applicationState != .background }) else {
            throw ExportFailure.interrupted
          }
          try Task.checkCancellation()
          let media = try await MediaComposition.proxy(source: source, resolution: resolution, quality: quality)
          try FileManager.default.createDirectory(at: job.scratch, withIntermediateDirectories: false)
          result = .success(media)
        } catch {
          result = .failure(MediaPipeline.failure(error, defaultCode: "E_INPUT_UNREADABLE"))
        }
        self.queue.async { self.prepared(job, result: result) }
      }
    } catch {
      let failure = exportFailure(error)
      gate.settle(ticket) { _ in promise.reject(failure.code, failure.message) }
    }
  }

  func startReverse(sourceUri: String, inUs: Double, outUs: Double, uri: String, id: String,
                    owner: UUID, promise: Promise, emit: @escaping (Double) -> Void) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let ticket = gate.start(id) else {
      promise.reject("E_BUSY", "An export is already running")
      return
    }
    willStartJob?()
    frames.cancel(failure: .cancelled)
    do {
      let window = try ReverseMath.window(inUs: inUs, outUs: outUs)
      let destination = try ExportDestination(uri)
      let job = ReverseJob(ticket: ticket, owner: owner, uri: uri, window: window,
                           destination: destination, promise: promise, emit: emit)
      reverse = job
      ExportScratch.sweep(in: job.scratch.deletingLastPathComponent(), keeping: job.scratch)
      DispatchQueue.main.async {
        let application = UIApplication.shared
        let identifier = application.beginBackgroundTask(withName: "NativeExport.reverse") { [weak job] in
          self.queue.async {
            guard let job, self.reverse === job else { return }
            self.cancel(id: nil, owner: job.owner, failure: .interrupted)
          }
        }
        let interrupted = application.applicationState == .background || identifier == .invalid
        self.queue.async {
          guard self.reverse === job else {
            self.endBackgroundTask(identifier)
            return
          }
          job.backgroundTask = identifier
          if interrupted {
            self.cancel(id: nil, owner: owner, failure: .interrupted)
            return
          }
          job.task = Task.detached(priority: .userInitiated) {
            let result: Result<Int, Error>
            do {
              result = .success(try await ReverseRenderer.render(sourceUri: sourceUri, window: window,
                partial: destination.partial, scratch: job.scratch) { progress in
                self.queue.async {
                  guard self.reverse === job, job.ticket.cancellation == nil else { return }
                  if let value = job.progress.update(progress, now: self.uptimeMilliseconds) { job.emit(value) }
                }
              })
            } catch {
              result = .failure(error)
            }
            self.queue.async { self.finishReverse(job, result: result) }
          }
        }
      }
    } catch {
      let failure = exportFailure(error)
      gate.settle(ticket) { _ in promise.reject(failure.code, failure.message) }
    }
  }

  private func finishReverse(_ job: ReverseJob, result: Result<Int, Error>) {
    guard reverse === job else { return }
    var result = result
    if case .success = result {
      let delay = job.progress.remainingDelay(uptimeMilliseconds)
      if job.ticket.cancellation == nil && delay > 0 {
        let verifiedResult = result
        queue.asyncAfter(deadline: .now() + .milliseconds(delay)) { self.finishReverse(job, result: verifiedResult) }
        return
      }
      do {
        try gate.publish(job.ticket) {
          try job.destination.publish()
          guard let size = try? job.destination.final.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                size > 0 else {
            try? FileManager.default.removeItem(at: job.destination.final)
            throw ExportFailure("E_ENCODER", "Published reverse MP4 is empty")
          }
        }
      } catch {
        try? FileManager.default.removeItem(at: job.destination.partial)
        result = .failure(error)
      }
    }
    try? FileManager.default.removeItem(at: job.scratch)
    endBackgroundTask(job.backgroundTask)
    reverse = nil
    gate.settle(job.ticket) { cancellation in
      switch cancellation.map({ Result<Int, Error>.failure($0) }) ?? result {
      case .success(let count):
        if let value = job.progress.finish() { job.emit(value) }
        job.promise.resolve(["uri": job.uri, "durationSec": Double(job.window.length) / 1_000_000, "frameCount": count])
      case .failure(let error):
        let failure = exportFailure(error)
        job.promise.reject(failure.code, failure.message)
      }
    }
  }

  func cancel(id: String?, owner: UUID, failure: ExportFailure) {
    dispatchPrecondition(condition: .onQueue(queue))
    if let job = reverse, job.owner == owner {
      guard gate.cancel(id, failure: failure) != nil else { return }
      job.progress.cancel()
      if let task = job.task {
        task.cancel()
      } else {
        finishReverse(job, result: .failure(failure))
      }
      return
    }
    guard let job = pipelineJob, job.owner == owner else { return }
    cancel(job, id: id, failure: failure)
  }

  private func cancel(_ job: Job, id: String?, failure: ExportFailure) {
    guard pipelineJob === job, gate.cancel(id, failure: failure) != nil else { return }
    job.progress.cancel()
    if let preparation = job.preparation {
      preparation.cancel()
    } else {
      stop(job, failure: failure)
    }
  }

  private func beginBackgroundTask(for job: Job, plan: RenderPlan) {
    DispatchQueue.main.async {
      let application = UIApplication.shared
      let identifier = application.beginBackgroundTask(withName: "NativeExport") { [weak job] in
        guard let job else { return }
        self.queue.async { self.cancel(job, id: nil, failure: .interrupted) }
      }
      let interrupted = application.applicationState == .background || identifier == .invalid
      self.queue.async {
        guard self.pipelineJob === job else {
          self.endBackgroundTask(identifier)
          return
        }
        job.backgroundTask = identifier
        if interrupted {
          self.cancel(job, id: nil, failure: .interrupted)
        } else {
          self.prepare(job, plan: plan)
        }
      }
    }
  }

  private func prepare(_ job: Job, plan: RenderPlan) {
    let scratch = job.scratch
    job.preparation = Task.detached(priority: .userInitiated) {
      let result: Result<(MediaComposition, Output), Error>
      do {
        result = .success((try await MediaComposition.build(plan, scratch: scratch), plan.output))
      } catch {
        result = .failure(error)
      }
      self.queue.async { self.prepared(job, result: result) }
    }
  }

  private func prepared(_ job: Job, result: Result<(MediaComposition, Output), Error>) {
    guard pipelineJob === job else { return }
    job.preparation = nil
    if let failure = job.ticket.cancellation {
      stop(job, failure: failure)
      return
    }

    do {
      let (composition, output) = try result.get()
      job.output = output
      let pipeline = try MediaPipeline(composition: composition, output: output,
                                       partial: job.destination.partial, scratch: job.scratch, proxy: proxy === job)
      job.pipeline = pipeline
      try pipeline.start(partial: job.destination.partial, onProgress: { [weak job] progress in
        self.queue.async {
          guard let job, self.pipelineJob === job, !job.stopping else { return }
          if let value = job.progress.update(progress, now: self.uptimeMilliseconds) { job.emit(value) }
        }
      }, onStreamEnd: { [weak job] failure in
        self.queue.async {
          guard let job else { return }
          self.streamEnded(job, failure: failure)
        }
      })
      if let value = job.progress.update(0, now: uptimeMilliseconds) { job.emit(value) }
      watchPipeline(job)
    } catch {
      stop(job, failure: exportFailure(error))
    }
  }

  private func watchPipeline(_ job: Job) {
    queue.asyncAfter(deadline: .now() + .milliseconds(100)) { [weak job] in
      guard let job, self.pipelineJob === job, !job.stopping else { return }
      // A failed writer can stop invoking its input callbacks altogether.
      if let failure = job.pipeline?.terminalFailure {
        self.stop(job, failure: failure)
      } else {
        self.watchPipeline(job)
      }
    }
  }

  private func streamEnded(_ job: Job, failure: ExportFailure?) {
    guard pipelineJob === job, !job.stopping else { return }
    if let failure {
      stop(job, failure: failure)
      return
    }
    job.streamsRemaining -= 1
    guard job.streamsRemaining == 0 else { return }
    job.pipeline?.finish { [weak job] error in
      self.queue.async {
        guard let job, self.pipelineJob === job, !job.stopping else { return }
        if let error {
          self.stop(job, failure: error)
        } else {
          self.publish(job)
        }
      }
    }
  }

  private func publish(_ job: Job) {
    guard pipelineJob === job, !job.stopping else { return }
    let delay = job.progress.remainingDelay(uptimeMilliseconds)
    if delay > 0 {
      queue.asyncAfter(deadline: .now() + .milliseconds(delay)) { self.publish(job) }
      return
    }
    do {
      try gate.publish(job.ticket) {
        try job.destination.publish()
        if proxy === job {
          guard let size = try? job.destination.final.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0 else {
            try? FileManager.default.removeItem(at: job.destination.final)
            throw ExportFailure("E_ENCODER", "Published proxy is empty")
          }
          job.sizeBytes = size
        }
      }
      settle(job, failure: nil)
    } catch {
      stop(job, failure: exportFailure(error))
    }
  }

  private func stop(_ job: Job, failure: ExportFailure) {
    guard !job.stopping else { return }
    job.stopping = true
    job.progress.cancel()
    if let pipeline = job.pipeline {
      pipeline.stop(on: queue) { self.settle(job, failure: failure) }
    } else {
      settle(job, failure: failure)
    }
  }

  private func settle(_ job: Job, failure: ExportFailure?) {
    guard pipelineJob === job else { return }
    if failure != nil, job.pipeline?.ownsPartial == true {
      try? FileManager.default.removeItem(at: job.destination.partial)
    }
    try? FileManager.default.removeItem(at: job.scratch)
    endBackgroundTask(job.backgroundTask)
    let isProxy = proxy === job
    if isProxy { proxy = nil } else { current = nil }
    gate.settle(job.ticket) { cancellation in
      if let failure = cancellation ?? failure {
        job.promise.reject(failure.code, failure.message)
      } else if let output = job.output {
        if let value = job.progress.finish() { job.emit(value) }
        var result: [String: Any] = ["uri": job.uri, "durationSec": output.durationSec]
        if isProxy {
          result["width"] = output.width
          result["height"] = output.height
          result["sizeBytes"] = job.sizeBytes
        }
        job.promise.resolve(result)
      } else {
        job.promise.reject("E_ENCODER", "Missing output metadata")
      }
    }
  }

  private func endBackgroundTask(_ identifier: UIBackgroundTaskIdentifier) {
    guard identifier != .invalid else { return }
    DispatchQueue.main.async { UIApplication.shared.endBackgroundTask(identifier) }
  }

  private var uptimeMilliseconds: Int64 {
    Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
  }

  private func exportFailure(_ error: Error) -> ExportFailure {
    (error as? ExportFailure) ?? MediaPipeline.failure(error)
  }
}
