import XCTest
@testable import NativeExportHelpers

final class SamplePullCancellationTests: XCTestCase {
  func testCancelImmediatelyAfterFinishBeginsWaitsForWriter() throws {
    let pulls = SamplePullCancellation()
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("finishing"))
    let settled = expectation(description: "cancelled export settled")
    let teardownStarted = DispatchSemaphore(value: 0)
    var finishWriting: (() -> Void)?

    pulls.finish { finishWriting = $0 }
    let complete = try XCTUnwrap(finishWriting)
    XCTAssertNotNil(gate.cancel(ticket.id, failure: .cancelled))
    pulls.cancel {
      teardownStarted.signal()
      DispatchQueue.main.async {
        gate.settle(ticket) { failure in
          XCTAssertEqual(failure?.code, "E_CANCELLED")
          settled.fulfill()
        }
      }
    }

    XCTAssertEqual(teardownStarted.wait(timeout: .now() + .milliseconds(100)), .timedOut)
    complete()
    wait(for: [settled], timeout: 2)
    gate.settle(ticket) { _ in XCTFail("Export settled twice") }
    XCTAssertNil(gate.cancel(ticket.id, failure: .cancelled))
  }

  func testCancelSetsFlagAndWaitsForBothCopies() {
    let pulls = SamplePullCancellation()
    let reader = FakeReader()
    let videoStarted = expectation(description: "video copy started")
    let audioStarted = expectation(description: "audio copy started")
    let videoExited = expectation(description: "video callback exited")
    let cancelled = expectation(description: "reader cancelled")
    let releaseVideo = DispatchSemaphore(value: 0)
    let releaseAudio = DispatchSemaphore(value: 0)
    let teardownStarted = DispatchSemaphore(value: 0)

    pulls.videoQueue.async {
      reader.copyNextSampleBuffer(started: videoStarted, release: releaseVideo)
      XCTAssertTrue(pulls.isCancelled)
      videoExited.fulfill()
    }
    pulls.audioQueue.async {
      reader.copyNextSampleBuffer(started: audioStarted, release: releaseAudio)
      XCTAssertTrue(pulls.isCancelled)
    }
    wait(for: [videoStarted, audioStarted], timeout: 2)

    pulls.cancel {
      dispatchPrecondition(condition: .onQueue(pulls.videoQueue))
      teardownStarted.signal()
      XCTAssertEqual(reader.cancelReading(), 0, "Cancelled while a copy was in flight")
      cancelled.fulfill()
    }
    XCTAssertTrue(pulls.isCancelled)

    releaseVideo.signal()
    wait(for: [videoExited], timeout: 2)
    XCTAssertEqual(teardownStarted.wait(timeout: .now() + .milliseconds(100)), .timedOut)
    releaseAudio.signal()
    wait(for: [cancelled], timeout: 2)
  }

  private final class FakeReader {
    private let lock = NSLock()
    private var copiesInFlight = 0

    func copyNextSampleBuffer(started: XCTestExpectation, release: DispatchSemaphore) {
      lock.lock()
      copiesInFlight += 1
      lock.unlock()
      started.fulfill()
      XCTAssertEqual(release.wait(timeout: .now() + 5), .success)
      lock.lock()
      copiesInFlight -= 1
      lock.unlock()
    }

    func cancelReading() -> Int {
      lock.lock()
      defer { lock.unlock() }
      return copiesInFlight
    }
  }
}
