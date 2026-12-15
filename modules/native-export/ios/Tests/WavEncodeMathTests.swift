import XCTest
@testable import NativeExportHelpers

final class WavEncodeMathTests: XCTestCase {
  private func u32(_ data: Data, _ offset: Int) -> UInt32 {
    data[offset..<(offset + 4)].enumerated().reduce(0) { $0 | UInt32($1.element) << (8 * UInt32($1.offset)) }
  }

  private func u16(_ data: Data, _ offset: Int) -> UInt16 {
    UInt16(data[offset]) | UInt16(data[offset + 1]) << 8
  }

  private func ascii(_ data: Data, _ offset: Int) -> String {
    String(decoding: data[offset..<(offset + 4)], as: UTF8.self)
  }

  private func code(_ block: () throws -> Any) -> String? {
    do {
      _ = try block()
      return nil
    } catch {
      return (error as? ExportFailure)?.code
    }
  }

  // MARK: - Header

  func testHeaderFieldsForKnownDataSize() {
    let header = WavEncodeMath.header(dataBytes: 32_000, sampleRate: 16_000)
    XCTAssertEqual(header.count, 44)
    XCTAssertEqual(ascii(header, 0), "RIFF")
    XCTAssertEqual(u32(header, 4), 36 + 32_000)
    XCTAssertEqual(ascii(header, 8), "WAVE")
    XCTAssertEqual(ascii(header, 12), "fmt ")
    XCTAssertEqual(u32(header, 16), 16)
    XCTAssertEqual(u16(header, 20), 1)
    XCTAssertEqual(u16(header, 22), 1)
    XCTAssertEqual(u32(header, 24), 16_000)
    XCTAssertEqual(u32(header, 28), 32_000)
    XCTAssertEqual(u16(header, 32), 2)
    XCTAssertEqual(u16(header, 34), 16)
    XCTAssertEqual(ascii(header, 36), "data")
    XCTAssertEqual(u32(header, 40), 32_000)
  }

  func testHeaderExactBytesLittleEndian() {
    let header = WavEncodeMath.header(dataBytes: 0x0102_0304, sampleRate: 48_000)
    let expected: [UInt8] = [
      0x52, 0x49, 0x46, 0x46, 0x28, 0x03, 0x02, 0x01, // RIFF, 36 + data
      0x57, 0x41, 0x56, 0x45, 0x66, 0x6D, 0x74, 0x20, // WAVE, "fmt "
      0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, // 16, PCM, mono
      0x80, 0xBB, 0x00, 0x00, 0x00, 0x77, 0x01, 0x00, // 48000, 96000
      0x02, 0x00, 0x10, 0x00, 0x64, 0x61, 0x74, 0x61, // align 2, 16 bits, "data"
      0x04, 0x03, 0x02, 0x01,
    ]
    XCTAssertEqual(Array(header), expected)
  }

  func testEmptyDataHeader() {
    let header = WavEncodeMath.header(dataBytes: 0, sampleRate: 8000)
    XCTAssertEqual(u32(header, 4), 36)
    XCTAssertEqual(u32(header, 40), 0)
  }

  // MARK: - Validation

  func testSampleRateBoundaries() {
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: 7999) }, "E_PLAN_INVALID")
    XCTAssertNil(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: 8000) })
    XCTAssertNil(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: 48000) })
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: 48001) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: .nan) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: .infinity) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1, sampleRate: 16000.5) }, "E_PLAN_INVALID")
  }

  func testTimeBoundaries() {
    XCTAssertNil(code { try WavEncodeMath.validate(startSec: 0, endSec: 0.001, sampleRate: 16000) })
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: -0.001, endSec: 1, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 2, endSec: 2, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 3, endSec: 2, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: .nan, endSec: 1, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: .infinity, endSec: .infinity, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: .nan, sampleRate: 16000) }, "E_PLAN_INVALID")
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: .infinity, sampleRate: 16000) }, "E_PLAN_INVALID")
  }

  func testValidRequest() throws {
    let request = try WavEncodeMath.validate(startSec: 1.5, endSec: 2.5, sampleRate: 16000)
    XCTAssertEqual(request.sampleRate, 16000)
    XCTAssertEqual(request.expectedBytes, 44 + 32_000)
    // Fractional frames round up.
    XCTAssertEqual(try WavEncodeMath.validate(startSec: 0, endSec: 0.00001, sampleRate: 16000).expectedBytes, 46)
  }

  // MARK: - Cap

  func testCapBoundary() throws {
    // 8000 Hz: (cap - 44) / 2 = 16_777_194 frames fit exactly.
    let fitting = (Double(WavEncodeMath.maxWavBytes - 44) / 2) / 8000
    XCTAssertEqual(try WavEncodeMath.validate(startSec: 0, endSec: fitting, sampleRate: 8000).expectedBytes,
                   WavEncodeMath.maxWavBytes)
    let over = (Double(WavEncodeMath.maxWavBytes - 44) / 2 + 1) / 8000
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: over, sampleRate: 8000) }, "E_PLAN_INVALID")
    // Huge spans are rejected without trapping on Int conversion.
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: 0, endSec: 1e300, sampleRate: 48000) }, "E_PLAN_INVALID")
  }

  func testExact32MiBBoundaryWithFloatError() throws {
    // 16_777_194 frames at 16 kHz = 33_554_432 bytes with header; the double product is
    // 16777194.000000004, which a bare ceil would round up to 16_777_195.
    let start = 0.0005625
    let end = 1048.5751875
    XCTAssertEqual(try WavEncodeMath.validate(startSec: start, endSec: end, sampleRate: 16000).expectedBytes,
                   WavEncodeMath.maxWavBytes)
    XCTAssertEqual(code { try WavEncodeMath.validate(startSec: start, endSec: end + 1.0 / 16000.0, sampleRate: 16000) },
                   "E_PLAN_INVALID")
  }

  func testStreamingCap() {
    let room = WavEncodeMath.maxWavBytes - 44
    XCTAssertTrue(WavEncodeMath.fitsCap(written: 0, adding: room))
    XCTAssertFalse(WavEncodeMath.fitsCap(written: 0, adding: room + 1))
    XCTAssertTrue(WavEncodeMath.fitsCap(written: room - 2, adding: 2))
    XCTAssertFalse(WavEncodeMath.fitsCap(written: room - 2, adding: 4))
    XCTAssertFalse(WavEncodeMath.fitsCap(written: 0, adding: -1))
  }

  // MARK: - Silence gaps

  func testSilenceFramesBefore() {
    func pad(_ pts: Double, start: Double = 0, emitted: Int64) -> Int64 {
      WavEncodeMath.silenceFramesBefore(bufferPtsSec: pts, startSec: start, emittedFrames: emitted, sampleRate: 16000)
    }
    // (a) leading offset
    XCTAssertEqual(pad(2.0, emitted: 0), 32_000)
    // (b) internal gap
    XCTAssertEqual(pad(1.5, emitted: 16_000), 8_000)
    // (c) jitter
    XCTAssertEqual(pad(16001.0 / 16000.0, emitted: 16_000), 0)
    XCTAssertEqual(pad(1.0, emitted: 16_000), 0)
    XCTAssertEqual(pad(15999.0 / 16000.0, emitted: 16_000), 0)
    // (d) exact 1-frame leading offset
    XCTAssertEqual(pad(1.0 / 16000.0, emitted: 0), 1)
    // two frames of internal gap is real
    XCTAssertEqual(pad(16002.0 / 16000.0, emitted: 16_000), 2)
    // (e) non-finite
    XCTAssertEqual(pad(.nan, emitted: 0), 0)
    XCTAssertEqual(pad(.infinity, emitted: 0), 0)
    XCTAssertEqual(pad(-.infinity, emitted: 0), 0)
    XCTAssertEqual(pad(1.0, start: .nan, emitted: 0), 0)
    XCTAssertEqual(WavEncodeMath.silenceFramesBefore(bufferPtsSec: 1, startSec: 0, emittedFrames: 0, sampleRate: 0), 0)
    // (f) nonzero start
    XCTAssertEqual(pad(3.25, start: 3.0, emitted: 0), 4_000)
    // pts before start never pads
    XCTAssertEqual(pad(2.9, start: 3.0, emitted: 0), 0)
    // huge gap is clamped, not trapped, and exceeds the cap
    let huge = pad(1e300, emitted: 0)
    XCTAssertGreaterThan(huge * 2, Int64(WavEncodeMath.maxWavBytes))
  }

  // MARK: - Samples

  func testClampToInt16() {
    XCTAssertEqual(WavEncodeMath.clampToInt16(0), 0)
    XCTAssertEqual(WavEncodeMath.clampToInt16(1.5), 2)
    XCTAssertEqual(WavEncodeMath.clampToInt16(-1.4), -1)
    XCTAssertEqual(WavEncodeMath.clampToInt16(32767), 32767)
    XCTAssertEqual(WavEncodeMath.clampToInt16(40000), 32767)
    XCTAssertEqual(WavEncodeMath.clampToInt16(-32768), -32768)
    XCTAssertEqual(WavEncodeMath.clampToInt16(-40000), -32768)
    XCTAssertEqual(WavEncodeMath.clampToInt16(.infinity), 32767)
    XCTAssertEqual(WavEncodeMath.clampToInt16(-.infinity), -32768)
    XCTAssertEqual(WavEncodeMath.clampToInt16(.nan), 0)
  }

  func testDownmix() {
    let stereo: [Int16] = [100, 300, -32768, -32768, 32767, 32767, 1, 2, 7]
    let mono = stereo.withUnsafeBufferPointer { WavEncodeMath.downmix($0, channels: 2) }
    // The trailing partial frame (7) is dropped; 1.5 rounds away from zero.
    XCTAssertEqual(mono, [200, -32768, 32767, 2])
    let single: [Int16] = [5, -6]
    XCTAssertEqual(single.withUnsafeBufferPointer { WavEncodeMath.downmix($0, channels: 1) }, [5, -6])
    let three: [Int16] = [3, 6, 9]
    XCTAssertEqual(three.withUnsafeBufferPointer { WavEncodeMath.downmix($0, channels: 3) }, [6])
  }

  // MARK: - Paths

  func testResolvePath() {
    XCTAssertEqual(WavEncodeMath.resolvePath("file:///var/mobile/Caches/caption%20audio_1.wav"),
                   "/var/mobile/Caches/caption audio_1.wav")
    XCTAssertEqual(WavEncodeMath.resolvePath("file:///tmp/%E9%9F%B3%E5%A3%B0.wav"), "/tmp/音声.wav")
    XCTAssertEqual(WavEncodeMath.resolvePath("/tmp/out.wav"), "/tmp/out.wav")
    XCTAssertNil(WavEncodeMath.resolvePath("http://example.com/out.wav"))
    XCTAssertNil(WavEncodeMath.resolvePath("content://media/1"))
    XCTAssertNil(WavEncodeMath.resolvePath("relative/out.wav"))
    XCTAssertNil(WavEncodeMath.resolvePath(""))
  }

  func testResolvePathRejectsNonLocalFileAuthority() {
    XCTAssertNil(WavEncodeMath.resolvePath("file://remote.example/tmp/out.wav"))
    XCTAssertEqual(WavEncodeMath.resolvePath("file://localhost/tmp/out.wav"), "/tmp/out.wav")
    XCTAssertEqual(WavEncodeMath.resolvePath("file://LocalHost/tmp/out.wav"), "/tmp/out.wav")
    XCTAssertNil(WavEncodeMath.resolvePath("file://user@localhost/tmp/out.wav"))
    XCTAssertNil(WavEncodeMath.resolvePath("file://user:pw@localhost/tmp/out.wav"))
    XCTAssertNil(WavEncodeMath.resolvePath("file://localhost:8080/tmp/out.wav"))
  }

  func testIsSameFile() {
    XCTAssertTrue(WavEncodeMath.isSameFile("file:///tmp/a.mp4", "/tmp/a.mp4"))
    XCTAssertTrue(WavEncodeMath.isSameFile("/tmp/x/../a.mp4", "/tmp/a.mp4"))
    XCTAssertTrue(WavEncodeMath.isSameFile("file:///tmp/caption%20a.mp4", "/tmp/caption a.mp4"))
    XCTAssertFalse(WavEncodeMath.isSameFile("/tmp/a.mp4", "/tmp/a.wav"))
    XCTAssertFalse(WavEncodeMath.isSameFile("/tmp/a.mp4", "relative/a.mp4"))
    XCTAssertFalse(WavEncodeMath.isSameFile("http://x/a.mp4", "http://x/a.mp4"))
  }

  // MARK: - Track selection

  func testFirstUsableTrackIndexPicksFirstUsable() {
    XCTAssertEqual(WavEncodeMath.firstUsableTrackIndex(usable: [false, true, true]), 1)
    XCTAssertEqual(WavEncodeMath.firstUsableTrackIndex(usable: [true, true]), 0)
  }

  func testFirstUsableTrackIndexIsNilWhenNoneUsable() {
    XCTAssertNil(WavEncodeMath.firstUsableTrackIndex(usable: []))
    XCTAssertNil(WavEncodeMath.firstUsableTrackIndex(usable: [false, false]))
  }

  func testNoUsableTrackFailureIsUnreadableWhenEnabledTrackCannotDecode() {
    let failure = WavEncodeMath.noUsableTrackFailure(enabled: [true], decodable: [false])
    XCTAssertEqual(failure.code, "E_INPUT_UNREADABLE")
    XCTAssertEqual(failure.message, "Cannot decode audio track")
    // A disabled track alongside an enabled undecodable one still counts as unreadable.
    XCTAssertEqual(WavEncodeMath.noUsableTrackFailure(enabled: [false, true], decodable: [true, false]).code, "E_INPUT_UNREADABLE")
  }

  func testNoUsableTrackFailureIsNoAudioWhenAllTracksDisabledOrAbsent() {
    XCTAssertEqual(WavEncodeMath.noUsableTrackFailure(enabled: [false, false], decodable: [true, false]).code, "E_NO_AUDIO")
    XCTAssertEqual(WavEncodeMath.noUsableTrackFailure(enabled: [], decodable: []).code, "E_NO_AUDIO")
    XCTAssertEqual(WavEncodeMath.noUsableTrackFailure(enabled: [], decodable: []).message, "No audio track found")
  }
}
