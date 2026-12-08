import Combine
import ExpoModulesCore

public final class NativeExportModule: Module {
  private let owner = UUID()
  private var reloadObserver: AnyCancellable?

  public func definition() -> ModuleDefinition {
    let controller = ExportController.shared
    let owner = self.owner
    Name("NativeExport")
    Events("onProgress")

    OnCreate { [weak self] in
      // React Native can reload the runtime while the Expo context still exists.
      self?.reloadObserver = NotificationCenter.default
        .publisher(for: Notification.Name("RCTTriggerReloadCommandNotification"))
        .sink { _ in
          controller.queue.async { controller.cancel(id: nil, owner: owner, failure: .cancelled) }
        }
    }

    AsyncFunction("export") { [weak self] (json: String, uri: String, jobId: String, promise: Promise) in
      controller.start(json: json, uri: uri, id: jobId, owner: owner, promise: promise) { progress in
        self?.sendEvent("onProgress", ["jobId": jobId, "progress": progress])
      }
    }.runOnQueue(controller.queue)

    AsyncFunction("cancel") { (jobId: String) in
      controller.cancel(id: jobId, owner: owner, failure: .cancelled)
    }.runOnQueue(controller.queue)

    OnAppEntersBackground {
      controller.queue.async { controller.cancel(id: nil, owner: owner, failure: .interrupted) }
    }

    OnAppContextDestroys {
      controller.queue.async { controller.cancel(id: nil, owner: owner, failure: .cancelled) }
    }

    OnDestroy {
      controller.queue.async { controller.cancel(id: nil, owner: owner, failure: .cancelled) }
    }
  }
}
