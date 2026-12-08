import Foundation

final class SamplePullCancellation {
  let videoQueue = DispatchQueue(label: "NativeExport.video", qos: .userInitiated)
  let audioQueue = DispatchQueue(label: "NativeExport.audio", qos: .userInitiated)
  private let lock = NSLock()
  private let drained = DispatchGroup()
  private var cancelled = false

  var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  // The controller starts finish and accepts cancellation on the same queue.
  func finish(_ start: (@escaping () -> Void) -> Void) {
    drained.enter()
    start { self.drained.leave() }
  }

  func cancel(afterPulls tearDown: @escaping () -> Void) {
    lock.lock()
    cancelled = true
    lock.unlock()

    // An admitted copy can still be in flight. The sentinels run after those
    // callbacks, and later callbacks see the flag before touching the reader.
    videoQueue.async(group: drained) {}
    audioQueue.async(group: drained) {}
    drained.notify(queue: videoQueue, execute: tearDown)
  }
}
