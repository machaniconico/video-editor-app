import CoreMedia
import XCTest
@testable import NativeExportHelpers

final class PlanParserTests: XCTestCase {
  private let plan = """
  {
    "version": 1,
    "output": {"width":1280,"height":720,"fps":30,"videoCodec":"h264","videoBitrate":4000000,
      "audioBitrate":128000,"audioSampleRate":48000,"audioChannels":2,"durationSec":6.5,"background":[0,0,0,1]},
    "videoLayers": [{"segments":[{"uri":"file:///a.mp4","start":5,"end":6.5,"sourceIn":0,"sourceOut":3,"speed":2}]}],
    "audioLayers": [],
    "texts": []
  }
  """

  func test_version1_parses() throws {
    let result = try PlanParser.parse(plan)
    XCTAssertEqual(result.output.width, 1280)
    XCTAssertEqual(result.output.durationSec, 6.5)
    XCTAssertEqual(result.video.first?.speed, 2)
  }

  func test_versionMissing_2_string1_throwPlanVersion() {
    for version in ["", "\"version\": 2,", "\"version\": \"1\",", "\"version\": true,"] {
      assertCode("E_PLAN_VERSION", plan.replacingOccurrences(of: "\"version\": 1,", with: version))
    }
  }

  func test_malformedJson_throwsPlanInvalid() {
    assertCode("E_PLAN_INVALID", "{\"version\":")
    assertCode("E_PLAN_INVALID", "{\"version\":1,}")
    assertCode("E_PLAN_INVALID", plan.replacingOccurrences(of: "\"texts\": []", with: "\"texts\": [null,]"))
  }

  func test_oddWidth_fps25_durationZero_speedZero_endBeforeStart_overlap_twoLayers_throwPlanInvalid() {
    for (original, replacement) in [
      ("1280", "1279"), ("1280", "0"), ("\"fps\":30", "\"fps\":25"),
      ("\"durationSec\":6.5", "\"durationSec\":0"), ("\"speed\":2", "\"speed\":0"),
      ("\"end\":6.5", "\"end\":4"),
      ("{\"uri\"", "{\"uri\":\"b\",\"start\":0,\"end\":6,\"sourceIn\":0,\"sourceOut\":6,\"speed\":1},{\"uri\""),
      ("]}],", " ]},{\"segments\":[]}],")
    ] {
      assertCode("E_PLAN_INVALID", plan.replacingOccurrences(of: original, with: replacement))
    }
  }

  func test_invalidTimelineRejectedDuringPlanParsing() {
    for duration in ["1e-9", "4"] {
      assertCode("E_PLAN_INVALID",
        plan.replacingOccurrences(of: #""durationSec":6.5"#, with: "\"durationSec\":\(duration)"))
    }
  }

  func test_timestampsBoundedTo24Hours() throws {
    let limit = plan.replacingOccurrences(of: #""durationSec":6.5"#, with: #""durationSec":86400"#)
    XCTAssertEqual(try PlanParser.parse(limit).output.durationSec, 86_400)
    assertCode("E_PLAN_INVALID",
      limit.replacingOccurrences(of: #""durationSec":86400"#, with: #""durationSec":86400.000001"#))
    assertCode("E_PLAN_INVALID", plan.replacingOccurrences(of: #""sourceIn":0,"sourceOut":3"#,
      with: #""sourceIn":1e20,"sourceOut":2e20"#))
  }

  func test_unknownFields_ignored() throws {
    let extended = plan.replacingOccurrences(of: "\"speed\":2", with: #""speed":2,"look":{"lut33":",]}" }"#)
    XCTAssertEqual(try PlanParser.parse(extended).video, try PlanParser.parse(plan).video)
  }

  private func assertCode(_ code: String, _ json: String, line: UInt = #line) {
    XCTAssertThrowsError(try PlanParser.parse(json), line: line) {
      XCTAssertEqual(($0 as? ExportFailure)?.code, code, line: line)
    }
  }
}

final class TimeMapTests: XCTestCase {
  private let segment = Segment(uri: "a", start: 5, end: 6.5, sourceIn: 0, sourceOut: 3, speed: 2, gain: 1)

  func test_eofHoldSourceRange_usesFinalMicrosecondOfTrackWithDelayedStart() throws {
    let available = CMTimeRange(start: CMTime(value: 12, timescale: 30),
                                duration: CMTime(value: 31, timescale: 30))
    let range = try XCTUnwrap(TimeMap.eofHoldSourceRange(available))
    XCTAssertEqual(range.end, available.end)
    XCTAssertEqual(range.duration, CMTime(value: 1, timescale: 1_000_000))
    XCTAssertGreaterThan(range.start, available.start)
  }

  func test_eofHoldSourceRange_keepsSubMicrosecondTrackWithinBounds() {
    let available = CMTimeRange(start: CMTime(value: 1, timescale: 1),
                                duration: CMTime(value: 1, timescale: 2_000_000))
    XCTAssertEqual(TimeMap.eofHoldSourceRange(available), available)
  }

  func test_eofHoldSourceRange_rejectsEmptyOrInvalidTrack() {
    XCTAssertNil(TimeMap.eofHoldSourceRange(CMTimeRange(start: .zero, duration: .zero)))
    XCTAssertNil(TimeMap.eofHoldSourceRange(.invalid))
  }

  func test_speed2_sourceTime() {
    XCTAssertEqual(TimeMap.sourceTime([segment], at: 5), 0)
    XCTAssertEqual(TimeMap.sourceTime([segment], at: 5.75), 1.5)
  }

  func test_gap_returnsNil() {
    XCTAssertNil(TimeMap.sourceTime([segment], at: 4.5))
    XCTAssertNil(TimeMap.sourceTime([segment], at: 6.5))
  }

  func test_frameCount_6_5s_30fps_is195() {
    XCTAssertEqual(TimeMap.frameCount(duration: 6.5, fps: 30), 195)
  }

  // A 4.0 s source track.
  private func range(_ start: Double, _ end: Double, _ sourceIn: Double, _ sourceOut: Double,
                     speed: Double) throws -> TimeMap.InsertRange? {
    try TimeMap.insertRange(Segment(uri: "a", start: start, end: end, sourceIn: sourceIn, sourceOut: sourceOut,
                                    speed: speed, gain: 1), availableStartUs: 0, availableEndUs: 4_000_000)
  }

  func test_insertRange_sourceEndPastEof_shortensOutputInsteadOfStretching() throws {
    XCTAssertEqual(try range(0, 2, 3, 5, speed: 1),
                   TimeMap.InsertRange(sourceInUs: 3_000_000, sourceOutUs: 4_000_000,
                                       outputStartUs: 0, outputUs: 1_000_000))
    XCTAssertEqual(try range(10, 11, 3, 5, speed: 2),
                   TimeMap.InsertRange(sourceInUs: 3_000_000, sourceOutUs: 4_000_000,
                                       outputStartUs: 10_000_000, outputUs: 500_000))
    XCTAssertEqual(try range(0, 2, 1, 3, speed: 1),
                   TimeMap.InsertRange(sourceInUs: 1_000_000, sourceOutUs: 3_000_000,
                                       outputStartUs: 0, outputUs: 2_000_000))
  }

  func test_insertRange_delayedAudioPreservesLeadingSilenceAndSpeed() throws {
    let audio = Segment(uri: "audio-layer.mp4", start: 0, end: 4, sourceIn: 0, sourceOut: 4, speed: 1, gain: 1)
    let inserted = try XCTUnwrap(TimeMap.insertRange(audio, availableStartUs: 1_000_000, availableEndUs: 4_000_000))
    XCTAssertEqual(inserted.sourceInUs, 1_000_000)
    XCTAssertEqual(inserted.sourceOutUs, 4_000_000)
    XCTAssertEqual(inserted.outputStartUs, 1_000_000)
    XCTAssertEqual(inserted.outputUs, 3_000_000)

    let fast = Segment(uri: audio.uri, start: 5, end: 7, sourceIn: 0, sourceOut: 4, speed: 2, gain: 1)
    let fastRange = try XCTUnwrap(TimeMap.insertRange(fast, availableStartUs: 1_000_000, availableEndUs: 4_000_000))
    XCTAssertEqual(fastRange.outputStartUs, 5_500_000)
    XCTAssertEqual(fastRange.outputUs, 1_500_000)
  }

  func test_insertRange_sourceEndsBeforeAudioStarts_isSkipped() throws {
    let audio = Segment(uri: "audio-layer.mp4", start: 0, end: 0.8, sourceIn: 0, sourceOut: 0.8, speed: 1, gain: 1)
    XCTAssertNil(try TimeMap.insertRange(audio, availableStartUs: 1_000_000, availableEndUs: 4_000_000))
  }

  func test_insertRange_sourceEndsAtAudioStart_isSkipped() throws {
    let audio = Segment(uri: "audio-layer.mp4", start: 0, end: 1, sourceIn: 0, sourceOut: 1, speed: 1, gain: 1)
    XCTAssertNil(try TimeMap.insertRange(audio, availableStartUs: 1_000_000, availableEndUs: 4_000_000))
  }

  func test_insertRange_sourceStartAtOrPastEof_throwsInputUnreadable() {
    for sourceIn in [4.0, 4.5] {
      XCTAssertThrowsError(try range(0, 1, sourceIn, sourceIn + 1, speed: 1)) {
        XCTAssertEqual(($0 as? ExportFailure)?.code, "E_INPUT_UNREADABLE")
      }
    }
  }

  func test_insertRange_sourceStartsAtEofOfRoundedEmptyTrack_throwsInputUnreadable() {
    let audio = Segment(uri: "audio-layer.mp4", start: 0, end: 1, sourceIn: 1, sourceOut: 1.0000004,
                        speed: 0.0000004, gain: 1)
    XCTAssertThrowsError(try TimeMap.insertRange(audio, availableStartUs: 1_000_000, availableEndUs: 1_000_000)) {
      XCTAssertEqual(($0 as? ExportFailure)?.code, "E_INPUT_UNREADABLE")
    }
  }

  func test_insertRange_extremeSpeedClippedSpanRoundingToZero_isSkipped() throws {
    XCTAssertNil(try range(0, 2, 3, 3 + 2e7, speed: 1e7))
    XCTAssertEqual(try range(0, 2, 3, 3 + 2e5, speed: 1e5)?.outputUs, 10)
  }

  func test_insertRange_outputSpanRoundingToZero_isSkippedForAudio() throws {
    XCTAssertNil(try range(1, 1.0000004, 0, 0.0000004, speed: 1))
    XCTAssertNil(try range(1, 1.0000004, 4.5, 5, speed: 1))
  }

  private func hold(_ segment: Segment, availableStartUs: Int64 = 0, availableEndUs: Int64 = 4_000_000,
                    nextStart: Double? = nil, duration: Double = 10) throws -> Range<Int64>? {
    let inserted = try XCTUnwrap(TimeMap.insertRange(segment, availableStartUs: availableStartUs,
                                                     availableEndUs: availableEndUs))
    return TimeMap.eofHoldRange(segment, inserted: inserted, nextStart: nextStart, duration: duration)
  }

  private let eofSegment = Segment(uri: "a", start: 1, end: 6, sourceIn: 0, sourceOut: 5, speed: 1, gain: 1)

  func test_eofHoldRange_fillsOnlyTheTrailingShortfall() throws {
    XCTAssertEqual(try hold(eofSegment, nextStart: 7), 5_000_000..<6_000_000)
  }

  func test_eofHoldRange_exactEndAndLeadingOnlyShortfallDoNotHold() throws {
    XCTAssertNil(try hold(segment, availableEndUs: 3_000_000))
    XCTAssertNil(try hold(segment, availableStartUs: 1_000_000, availableEndUs: 3_000_000))
  }

  func test_eofHoldRange_capsAtNextSegmentStart() throws {
    XCTAssertEqual(try hold(eofSegment, nextStart: 5.5), 5_000_000..<5_500_000)
  }

  func test_eofHoldRange_capsAtOutputDuration() throws {
    XCTAssertEqual(try hold(eofSegment, duration: 5.25), 5_000_000..<5_250_000)
  }

  func test_eofHoldRange_speedTwoWithDelayedStart() throws {
    XCTAssertEqual(try hold(segment, availableStartUs: 1_000_000, availableEndUs: 2_000_000),
                   6_000_000..<6_500_000)
  }

  func test_eofHoldRange_roundedShortfallOfZeroDoesNotHold() throws {
    let fast = Segment(uri: "a", start: 0, end: 1, sourceIn: 0, sourceOut: 3, speed: 3, gain: 1)
    XCTAssertNil(try hold(fast, availableEndUs: 2_999_999))
  }
}

final class AspectFitTests: XCTestCase {
  func test_landscapeSame() {
    XCTAssertEqual(AspectFit.calculate(width: 1920, height: 1080, outWidth: 1920, outHeight: 1080),
                   CGRect(x: 0, y: 0, width: 1920, height: 1080))
  }

  func test_portraitIntoLandscape() {
    XCTAssertEqual(AspectFit.calculate(width: 1080, height: 1920, outWidth: 1280, outHeight: 720),
                   CGRect(x: 437.5, y: 0, width: 405, height: 720))
  }

  func test_rotation90_swapsDims() {
    XCTAssertEqual(AspectFit.calculate(width: 1920, height: 1080, outWidth: 1280, outHeight: 720, rotation: 90),
                   CGRect(x: 437.5, y: 0, width: 405, height: 720))
  }
}

final class TextWindowTests: XCTestCase {
  func test_halfOpen() {
    let window = TextWindow(start: 1, end: 2)
    XCTAssertFalse(window.contains(999_999))
    XCTAssertTrue(window.contains(1_000_000))
    XCTAssertTrue(window.contains(1_999_999))
    XCTAssertFalse(window.contains(2_000_000))
  }
}

final class TextBoxTests: XCTestCase {
  func test_rotate90_aroundCenter() {
    let point = TextBox(width: 100, height: 40).rotate(x: 0, y: 0, degrees: 90)
    XCTAssertEqual(point.x, 70, accuracy: 0.001)
    XCTAssertEqual(point.y, -30, accuracy: 0.001)
  }

  func test_padding() {
    XCTAssertEqual(TextBox.padded(width: 100, height: 40, padH: 12, padV: 8),
                   TextBox(width: 124, height: 56))
  }

  func test_bitmapMaxSide4096() {
    XCTAssertEqual(TextBox(width: 8192, height: 100).bitmapScale, 0.5)
    XCTAssertEqual(TextBox(width: 100, height: 100).bitmapScale, 1)
  }

  func test_crlfCrLfSplitWithoutControlCharacters() {
    for separator in ["\r\n", "\r", "\n"] {
      XCTAssertEqual(TextBox.lines("1行目\(separator)2行目").map(String.init), ["1行目", "2行目"])
    }
    XCTAssertEqual(TextBox.lines("\r1行目\r\n\n").map(String.init), ["", "1行目", "", ""])
  }

  func test_emptyText_skipped() {
    XCTAssertFalse(TextBox.hasText(""))
    XCTAssertFalse(TextBox.hasText(" \n\t"))
    XCTAssertTrue(TextBox.hasText("字幕"))
  }
}

final class ProgressTrackerTests: XCTestCase {
  func test_monotonic() {
    let tracker = ProgressTracker()
    XCTAssertEqual(tracker.update(0.4, now: 100), 0.4)
    XCTAssertNil(tracker.update(0.2, now: 200))
    XCTAssertEqual(tracker.update(0.6, now: 300), 0.6)
  }

  func test_cappedAt0_99_untilFinish() {
    XCTAssertEqual(ProgressTracker().update(1, now: 0), 0.99)
  }

  func test_finishEmits1Once() {
    let tracker = ProgressTracker()
    XCTAssertEqual(tracker.finish(), 1)
    XCTAssertNil(tracker.finish())
  }

  func test_throttle100ms() {
    let tracker = ProgressTracker()
    XCTAssertEqual(tracker.update(0, now: 0), 0)
    XCTAssertNil(tracker.update(0.5, now: 99))
    XCTAssertEqual(tracker.update(0.5, now: 100), 0.5)
  }

  func test_silentAfterCancel() {
    let tracker = ProgressTracker()
    tracker.cancel()
    XCTAssertNil(tracker.update(0.5, now: 100))
    XCTAssertNil(tracker.finish())
  }
}

final class JobGateTests: XCTestCase {
  private let cancellation = ExportFailure("E_CANCELLED", "Cancelled")

  func test_secondStart_busy() {
    let gate = JobGate()
    XCTAssertNotNil(gate.start("first"))
    XCTAssertNil(gate.start("second"))
  }

  func test_settleOnce() throws {
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("first"))
    var calls = 0
    gate.settle(ticket) { _ in calls += 1 }
    gate.settle(ticket) { _ in calls += 1 }
    XCTAssertEqual(calls, 1)
  }

  func test_cancelWrongJobId_noop() throws {
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("first"))
    XCTAssertNil(gate.cancel("second", failure: cancellation))
    XCTAssertNil(ticket.cancellation)
  }

  func test_cancelIdle_noop() {
    XCTAssertNil(JobGate().cancel("first", failure: cancellation))
  }

  func test_idleBeforeSettleCallback() throws {
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("first"))
    gate.settle(ticket) { _ in XCTAssertNotNil(gate.start("second")) }
  }

  func test_cancelBeforePublication_preventsRename() throws {
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("first"))
    XCTAssertNotNil(gate.cancel("first", failure: cancellation))
    XCTAssertThrowsError(try gate.publish(ticket) { XCTFail("Renamed after cancel") })
  }

  func test_cancelAfterPublication_keepsSuccess() throws {
    let gate = JobGate()
    let ticket = try XCTUnwrap(gate.start("first"))
    try gate.publish(ticket) {}
    XCTAssertNil(gate.cancel("first", failure: cancellation))
    gate.settle(ticket) { XCTAssertNil($0) }
  }

  func test_cancelledExportCanRetryAndStaleSettlementKeepsRetryActive() throws {
    let gate = JobGate()
    let cancelledTicket = try XCTUnwrap(gate.start("first"))
    XCTAssertTrue(gate.cancel("first", failure: cancellation) === cancelledTicket)
    gate.settle(cancelledTicket) { XCTAssertEqual($0?.code, "E_CANCELLED") }

    let retry = try XCTUnwrap(gate.start("retry"))
    gate.settle(cancelledTicket) { _ in XCTFail("Cancelled job settled twice") }
    XCTAssertNil(gate.cancel("first", failure: cancellation))
    XCTAssertNil(gate.start("third"))
    try gate.publish(retry) {}
    gate.settle(retry) { XCTAssertNil($0) }
  }
}
