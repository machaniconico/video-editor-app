import XCTest
@testable import NativeExportHelpers

// LM-DV-13 / LM-DV-14 / LM-DF-4: layer 0 cuts (or fades) from a B-frame H.264 clip to one without
// B-frames under an overlay. On one composition track iOS AVAssetReader kept decoding the first clip,
// so the export showed A where the fade's half mix belonged. Each reordering kind gets its own track.
final class LayerTrackSlotsTests: XCTestCase {
  func testBaseFadeUnderOverlay_reorderingAndNonReorderingSourcesGetSeparateTracks() {
    // A = layer-base.mp4 (reordered), B = chroma.mp4 (not reordered).
    XCTAssertEqual(LayerMath.trackSlots([true, false]), [0, 1])
    XCTAssertEqual(LayerMath.trackSlots([false, true]), [0, 1])
  }

  func testSameKindSharesOneTrackAndEachKindKeepsItsSlot() {
    XCTAssertEqual(LayerMath.trackSlots([]), [])
    XCTAssertEqual(LayerMath.trackSlots([true]), [0])
    XCTAssertEqual(LayerMath.trackSlots([false, false, false]), [0, 0, 0])
    XCTAssertEqual(LayerMath.trackSlots([true, false, true, false]), [0, 1, 0, 1])
  }
}
