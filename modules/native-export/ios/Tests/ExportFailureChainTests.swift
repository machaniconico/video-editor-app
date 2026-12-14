import XCTest
@testable import NativeExportHelpers

final class ExportFailureChainTests: XCTestCase {
  private func avError(underlying: Any?) -> NSError {
    var info: [String: Any] = [:]
    if let underlying { info[NSUnderlyingErrorKey] = underlying }
    return NSError(domain: "AVFoundationErrorDomain", code: -11800, userInfo: info)
  }

  func testFindsFailureAsDirectError() {
    XCTAssertEqual(ExportFailure.find(in: ExportFailure("E_ENCODER", "blend"))?.code, "E_ENCODER")
  }

  func testFindsFailureUnderOneLevel() {
    let found = ExportFailure.find(in: avError(underlying: ExportFailure("E_ENCODER", "blend failed")))
    XCTAssertEqual(found?.code, "E_ENCODER")
    XCTAssertEqual(found?.message, "blend failed")
  }

  func testFindsFailureUnderTwoLevels() {
    let inner = avError(underlying: ExportFailure("E_ENCODER", "deep"))
    XCTAssertEqual(ExportFailure.find(in: avError(underlying: inner))?.code, "E_ENCODER")
  }

  func testFindsFailureBridgedToNSError() {
    let bridged = ExportFailure("E_ENCODER", "bridged") as NSError
    XCTAssertEqual(ExportFailure.find(in: avError(underlying: bridged))?.code, "E_ENCODER")
  }

  func testFindsFailureUnderFortyLevels() {
    var chain: Any = ExportFailure("E_ENCODER", "bottom")
    for _ in 0..<40 { chain = avError(underlying: chain) }
    XCTAssertEqual(ExportFailure.find(in: chain as? Error)?.message, "bottom")
  }

  func testCyclicChainTerminatesWithNil() {
    let errA = NSError(domain: "CycleA", code: 1)
    let errB = NSError(domain: "CycleB", code: 2, userInfo: [NSUnderlyingErrorKey: errA])
    NSError.setUserInfoValueProvider(forDomain: "CycleA") { _, key in key == NSUnderlyingErrorKey ? errB : nil }
    defer { NSError.setUserInfoValueProvider(forDomain: "CycleA", provider: nil) }
    XCTAssertNil(ExportFailure.find(in: errB))
  }

  func testPlainErrorChainYieldsNil() {
    XCTAssertNil(ExportFailure.find(in: avError(underlying: NSError(domain: NSPOSIXErrorDomain, code: 2))))
    XCTAssertNil(ExportFailure.find(in: nil))
  }
}
