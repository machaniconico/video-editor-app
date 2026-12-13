import Combine
import ExpoModulesCore
import Foundation

public final class NativeExportModule: Module {
  private let owner = UUID()
  private var reloadObserver: AnyCancellable?
  // Waveform jobs started by this module. Cancelled on reload/destroy so a stale decode neither
  // keeps running nor holds up the serial waveform queue for later requests.
  private let waveforms = WaveformPeaks.Scope()

  public func definition() -> ModuleDefinition {
    let controller = ExportController.shared
    let owner = self.owner
    let waveforms = self.waveforms
    Name("NativeExport")
    Events("onProgress")
    // Plan features this build renders. The JS runner refuses a plan that needs more.
    Constants(["capabilities": PlanParser.capabilities, "renderFrameVersion": 1, "reverseVersion": ReverseMath.version])

    OnCreate { [weak self] in
      // React Native can reload the runtime while the Expo context still exists.
      self?.reloadObserver = NotificationCenter.default
        .publisher(for: Notification.Name("RCTTriggerReloadCommandNotification"))
        .sink { _ in
          // Not routed through controller.queue: that queue may be busy with an export.
          waveforms.cancelAll()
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

    OnAppEntersBackground {
      controller.queue.async {
        controller.frames.cancel(owner: owner, failure: .interrupted)
        controller.cancel(id: nil, owner: owner, failure: .interrupted)
      }
    }

    OnAppContextDestroys {
      waveforms.cancelAll()
      controller.queue.async {
        controller.frames.cancel(owner: owner, failure: .cancelled)
        controller.cancel(id: nil, owner: owner, failure: .cancelled)
      }
    }

    OnDestroy {
      waveforms.cancelAll()
      controller.queue.async {
        controller.frames.cancel(owner: owner, failure: .cancelled)
        controller.cancel(id: nil, owner: owner, failure: .cancelled)
      }
    }
  }
}
