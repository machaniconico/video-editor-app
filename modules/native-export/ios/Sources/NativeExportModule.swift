import Combine
import ExpoModulesCore
import Foundation

public final class NativeExportModule: Module {
  // Main owns admission and teardown. Each load carries its epoch across controller.queue.
  private final class PreviewLifetime {
    var epoch = 0
    var closed = false

    func releaseAll(_ previews: PreviewSessionManager, closing: Bool) {
      DispatchQueue.main.async {
        guard !self.closed else { return }
        self.epoch += 1
        self.closed = closing
        previews.releaseAll()
      }
    }
  }

  // Read and written on the controller queue, independently of the main-thread preview lifetime.
  private var proxyClosed = false
  private let owner = UUID()
  private let previewLifetime = PreviewLifetime()
  private var reloadObserver: AnyCancellable?
  // Waveform jobs started by this module. Cancelled on reload/destroy so a stale decode neither
  // keeps running nor holds up the serial waveform queue for later requests.
  private let waveforms = WaveformPeaks.Scope()

  public func definition() -> ModuleDefinition {
    let controller = ExportController.shared
    let owner = self.owner
    let waveforms = self.waveforms
    Name("NativeExport")
    let previews = PreviewSessionManager.shared
    let previewLifetime = self.previewLifetime
    Events("onProgress", "onPreviewEvent")
    // Plan features this build renders. The JS runner refuses a plan that needs more.
    // One Constants block: realtime preview fields (SPEC realtime-gpu-preview-3a §6 / §8.1) sit beside the export ones.
    Constants([
      "capabilities": PlanParser.capabilities,
      "renderFrameVersion": 1,
      "proxyVersion": ProxyMath.version,
      "reverseVersion": ReverseMath.version,
      "previewVersion": 1,
      "previewCapabilities": PreviewSessionMath.previewCapabilities(from: PlanParser.capabilities),
    ])

    OnCreate { [weak self] in
      previews.emit = { [weak self] sessionId, generation, type, extra in
        var body: [String: Any] = ["sessionId": sessionId, "generation": generation, "type": type]
        for (key, value) in extra { body[key] = value }
        self?.sendEvent("onPreviewEvent", body)
      }
      // An export or reverse render releases the preview first (runs on controller.queue).
      controller.willStartJob = {
        DispatchQueue.main.async { previews.releaseForExport() }
      }
      // React Native can reload the runtime while the Expo context still exists.
      self?.reloadObserver = NotificationCenter.default
        .publisher(for: Notification.Name("RCTTriggerReloadCommandNotification"))
        .sink { _ in
          // Not routed through controller.queue: that queue may be busy with an export.
          waveforms.cancelAll()
          previewLifetime.releaseAll(previews, closing: false)
          controller.queue.async {
            controller.frames.cancel(owner: owner, failure: .cancelled)
            controller.cancel(id: nil, owner: owner, failure: .cancelled)
          }
        }
    }

    AsyncFunction("export") { [weak self] (json: String, uri: String, jobId: String, promise: Promise) in
      controller.start(json: json, uri: uri, id: jobId, owner: owner, promise: promise) { progress in
        self?.sendEvent("onProgress", ["jobId": jobId, "progress": progress])
      }
    }.runOnQueue(controller.queue)

    AsyncFunction("renderReverse") { [weak self] (sourceUri: String, inUs: Double, outUs: Double,
                                                     uri: String, jobId: String, promise: Promise) in
      guard self?.appContext != nil else {
        promise.reject("E_INTERRUPTED", "Export context unavailable")
        return
      }
      controller.startReverse(sourceUri: sourceUri, inUs: inUs, outUs: outUs, uri: uri, id: jobId,
                              owner: owner, promise: promise) { progress in
        self?.sendEvent("onProgress", ["jobId": jobId, "progress": progress])
      }
    }.runOnQueue(controller.queue)

    AsyncFunction("transcodeProxy") { [weak self] (source: String, uri: String, resolution: Double,
                                                    quality: String, jobId: String, promise: Promise) in
      guard !jobId.isEmpty, ProxyMath.validateProxyParams(sourceUri: source, outputUri: uri,
              maxResolution: resolution, quality: quality) == nil else {
        promise.reject("E_PLAN_INVALID", "Invalid proxy request")
        return
      }
      guard self?.appContext != nil, self?.proxyClosed == false else {
        promise.reject("E_INTERRUPTED", "Export context unavailable")
        return
      }
      controller.startProxy(source: source, uri: uri, resolution: resolution, quality: quality, id: jobId,
                            owner: owner, promise: promise) { progress in
        self?.sendEvent("onProgress", ["jobId": jobId, "progress": progress])
      }
    }.runOnQueue(controller.queue)

    AsyncFunction("cancel") { (jobId: String) in
      controller.cancel(id: jobId, owner: owner, failure: .cancelled)
    }.runOnQueue(controller.queue)

    AsyncFunction("renderFrame") { (json: String, index: Double, uri: String, id: String, promise: Promise) in
      controller.frames.start(json: json, index: index, uri: uri, id: id, owner: owner,
                              exporting: controller.isExporting, queue: controller.queue, promise: promise)
    }.runOnQueue(controller.queue)

    AsyncFunction("cancelFrame") { (id: String) in
      controller.frames.cancel(id: id, owner: owner, failure: .cancelled)
    }.runOnQueue(controller.queue)

    // Realtime preview. Loading is refused while an export or reverse render runs (checked on
    // controller.queue, which owns that state); every player operation then runs on main.
    AsyncFunction("previewLoad") { (sessionId: String, generation: Int, planJson: String, startSec: Double, promise: Promise) in
      guard !previewLifetime.closed else {
        return promise.reject(PreviewSessionMath.cancelledCode, "Preview module closed")
      }
      let epoch = previewLifetime.epoch
      controller.queue.async {
        let isExporting = controller.isExporting
        DispatchQueue.main.async {
          guard !previewLifetime.closed, previewLifetime.epoch == epoch else {
            return promise.reject(PreviewSessionMath.cancelledCode, "Preview module released")
          }
          if isExporting {
            return promise.reject("E_BUSY", "An export is running")
          }
          previews.load(sessionId: sessionId, generation: generation, json: planJson, startSec: startSec, promise: promise)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("previewPlay") { (sessionId: String, generation: Int, promise: Promise) in
      previews.play(sessionId: sessionId, generation: generation, promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("previewPause") { (sessionId: String, generation: Int, promise: Promise) in
      previews.pause(sessionId: sessionId, generation: generation, promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("previewSeek") { (sessionId: String, generation: Int, timeSec: Double, promise: Promise) in
      previews.seek(sessionId: sessionId, generation: generation, timeSec: timeSec, promise: promise)
    }.runOnQueue(.main)

    AsyncFunction("previewSetVolume") { (sessionId: String, volume: Double) in
      previews.setVolume(sessionId: sessionId, volume: volume)
    }.runOnQueue(.main)

    // Same hop as previewLoad (controller.queue → main), so a release never overtakes a load queued
    // before it: that load runs first and is then released, instead of resurrecting the session.
    AsyncFunction("previewRelease") { (sessionId: String, promise: Promise) in
      let epoch = previewLifetime.epoch
      controller.queue.async {
        DispatchQueue.main.async {
          if !previewLifetime.closed, previewLifetime.epoch == epoch {
            previews.release(sessionId: sessionId)
          }
          promise.resolve(nil)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("previewDebugStats") { () -> [String: Int] in
      previews.debugStats()
    }.runOnQueue(.main)

    View(NativePreviewView.self) {
      Prop("sessionId") { (view: NativePreviewView, sessionId: String) in
        view.setSessionId(sessionId)
      }
    }

    // Decoding runs on WaveformPeaks' own queue, so this entry point returns immediately.
    AsyncFunction("readWaveform") { (uri: String, promise: Promise) in
      waveforms.read(uri: uri) { result in
        switch result {
        case .success(let waveform):
          promise.resolve(["duration": waveform.duration, "peaks": waveform.peaks])
        case .failure(let failure):
          promise.reject(failure.code, failure.message)
        }
      }
    }

    // Decoding runs on AudioWavExtractor's own queue, so this entry point returns immediately.
    AsyncFunction("extractAudioWav") { (uri: String, startSec: Double, endSec: Double, sampleRate: Double,
                                        outputUri: String, promise: Promise) in
      AudioWavExtractor.extract(uri: uri, startSec: startSec, endSec: endSec, sampleRate: sampleRate,
                                outputUri: outputUri) { result in
        switch result {
        case .success(let wav):
          promise.resolve(wav.dictionary)
        case .failure(let failure):
          promise.reject(failure.code, failure.message)
        }
      }
    }

    OnAppEntersBackground {
      DispatchQueue.main.async { previews.enterBackground() }
      controller.queue.async {
        controller.frames.cancel(owner: owner, failure: .interrupted)
        controller.cancel(id: nil, owner: owner, failure: .interrupted)
      }
    }

    OnAppContextDestroys { [weak self] in
      waveforms.cancelAll()
      previewLifetime.releaseAll(previews, closing: true)
      controller.queue.async { [weak self] in
        self?.proxyClosed = true
        controller.frames.cancel(owner: owner, failure: .cancelled)
        controller.cancel(id: nil, owner: owner, failure: .cancelled)
      }
    }

    OnDestroy { [weak self] in
      waveforms.cancelAll()
      previewLifetime.releaseAll(previews, closing: true)
      controller.queue.async { [weak self] in
        self?.proxyClosed = true
        controller.frames.cancel(owner: owner, failure: .cancelled)
        controller.cancel(id: nil, owner: owner, failure: .cancelled)
      }
    }
  }
}
