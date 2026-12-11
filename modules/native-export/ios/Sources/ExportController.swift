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
    let plan: RenderPlan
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

    init(ticket: JobGate.Ticket, owner: UUID, uri: String, plan: RenderPlan,
         destination: ExportDestination, promise: Promise, emit: @escaping (Double) -> Void) {
      self.ticket = ticket
      self.owner = owner
      self.uri = uri
      self.plan = plan
      self.destination = destination
      self.promise = promise
      self.emit = emit
    }
  }

  private let gate = JobGate()
  private var current: Job?
  let frames = FrameRenderer()
  var isExporting: Bool { current != nil }

  private init() {}

  // The Expo entry points and all mutation of the current job run on queue.
  func start(json: String, uri: String, id: String, owner: UUID, promise: Promise,
             emit: @escaping (Double) -> Void) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let ticket = gate.start(id) else {
      promise.reject("E_BUSY", "An export is already running")
      return
    }
    frames.cancel(failure: .cancelled)
    do {
      let plan = try PlanParser.parse(json)
      let destination = try ExportDestination(uri)
      let job = Job(ticket: ticket, owner: owner, uri: uri, plan: plan,
                    destination: destination, promise: promise, emit: emit)
      ExportScratch.sweep(in: job.scratch.deletingLastPathComponent(), keeping: job.scratch)
      current = job
      beginBackgroundTask(for: job)
    } catch {
      let failure = exportFailure(error)
      gate.settle(ticket) { _ in promise.reject(failure.code, failure.message) }
    }
  }

  func cancel(id: String?, owner: UUID, failure: ExportFailure) {
    dispatchPrecondition(condition: .onQueue(queue))
    guard let job = current, job.owner == owner else { return }
    cancel(job, id: id, failure: failure)
  }

  private func cancel(_ job: Job, id: String?, failure: ExportFailure) {
    guard current === job, gate.cancel(id, failure: failure) != nil else { return }
    job.progress.cancel()
    if let preparation = job.preparation {
      preparation.cancel()
    } else {
      stop(job, failure: failure)
    }
  }

  private func beginBackgroundTask(for job: Job) {
    DispatchQueue.main.async {
      let application = UIApplication.shared
      let identifier = application.beginBackgroundTask(withName: "NativeExport") { [weak job] in
        guard let job else { return }
        self.queue.async { self.cancel(job, id: nil, failure: .interrupted) }
      }
      let interrupted = application.applicationState == .background || identifier == .invalid
      self.queue.async {
        guard self.current === job else {
          self.endBackgroundTask(identifier)
          return
        }
        job.backgroundTask = identifier
        if interrupted {
          self.cancel(job, id: nil, failure: .interrupted)
        } else {
          self.prepare(job)
        }
      }
    }
  }

  private func prepare(_ job: Job) {
    let plan = job.plan
    let scratch = job.scratch
    job.preparation = Task.detached(priority: .userInitiated) {
      let result: Result<MediaComposition, Error>
      do {
        result = .success(try await MediaComposition.build(plan, scratch: scratch))
      } catch {
        result = .failure(error)
      }
      self.queue.async { self.prepared(job, result: result) }
    }
  }

  private func prepared(_ job: Job, result: Result<MediaComposition, Error>) {
    guard current === job else { return }
    job.preparation = nil
    if let failure = job.ticket.cancellation {
      stop(job, failure: failure)
      return
    }

    do {
      let pipeline = try MediaPipeline(composition: result.get(), output: job.plan.output,
                                       partial: job.destination.partial, scratch: job.scratch)
      job.pipeline = pipeline
      try pipeline.start(partial: job.destination.partial, onProgress: { [weak job] progress in
        self.queue.async {
          guard let job, self.current === job, !job.stopping else { return }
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
      guard let job, self.current === job, !job.stopping else { return }
      // A failed writer can stop invoking its input callbacks altogether.
      if let failure = job.pipeline?.terminalFailure {
        self.stop(job, failure: failure)
      } else {
        self.watchPipeline(job)
      }
    }
  }

  private func streamEnded(_ job: Job, failure: ExportFailure?) {
    guard current === job, !job.stopping else { return }
    if let failure {
      stop(job, failure: failure)
      return
    }
    job.streamsRemaining -= 1
    guard job.streamsRemaining == 0 else { return }
    job.pipeline?.finish { [weak job] error in
      self.queue.async {
        guard let job, self.current === job, !job.stopping else { return }
        if let error {
          self.stop(job, failure: error)
        } else {
          self.publish(job)
        }
      }
    }
  }

  private func publish(_ job: Job) {
    guard current === job, !job.stopping else { return }
    let delay = job.progress.remainingDelay(uptimeMilliseconds)
    if delay > 0 {
      queue.asyncAfter(deadline: .now() + .milliseconds(delay)) { self.publish(job) }
      return
    }
    do {
      try gate.publish(job.ticket) { try job.destination.publish() }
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
    guard current === job else { return }
    if failure != nil, job.pipeline?.ownsPartial == true {
      try? FileManager.default.removeItem(at: job.destination.partial)
    }
    try? FileManager.default.removeItem(at: job.scratch)
    endBackgroundTask(job.backgroundTask)
    current = nil
    gate.settle(job.ticket) { cancellation in
      if let failure = cancellation ?? failure {
        job.promise.reject(failure.code, failure.message)
      } else {
        if let value = job.progress.finish() { job.emit(value) }
        job.promise.resolve(["uri": job.uri, "durationSec": job.plan.output.durationSec])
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
