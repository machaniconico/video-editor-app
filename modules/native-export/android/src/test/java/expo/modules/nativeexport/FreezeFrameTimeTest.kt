package expo.modules.nativeexport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

// How a freeze meets the rest of a composition: the time opacity keys see for a frame HoldFrameEffect
// moved to 0, and the range a segment covered by its hold reads.
class FreezeFrameTimeTest {
  private val fadeIn = listOf(OpacityKey(0.0, 0.0, "linear"), OpacityKey(0.15, 1.0, "linear"))

  @Test fun frameOpacity_movedOpeningFrameGoesByItsOwnTime() {
    val opening = OpeningFrameTime()
    opening.movedToZero(150_000)
    assertEquals(1f, KeyMath.frameOpacity(fadeIn, 0, opening), 0f)
  }

  @Test fun frameOpacity_unmovedFramesKeepTheirTimestamp() {
    val opening = OpeningFrameTime()
    assertEquals(0f, KeyMath.frameOpacity(fadeIn, 0, opening), 0f)
    assertEquals(0.5f, KeyMath.frameOpacity(fadeIn, 75_000, opening), 1e-6f)
    opening.movedToZero(150_000)
    assertEquals(0.5f, KeyMath.frameOpacity(fadeIn, 75_000, opening), 1e-6f)
  }

  @Test fun frameOpacity_fixedTimeAndMissingKeys() {
    val opening = OpeningFrameTime()
    opening.movedToZero(150_000)
    assertEquals(0.5f, KeyMath.frameOpacity(fadeIn, 0, opening, fixedTime = 0.075), 1e-6f)
    assertEquals(1f, KeyMath.frameOpacity(null, 0, opening), 0f)
  }

  // A 1 s source frozen at its first output instant, from a source instant at its end.
  private val pastEnd = Segment("file:///a.mp4", 0.0, 1.0, 1.0, 2.0, 1.0, freezeAt = 0.0)

  @Test fun playedRange_holdCoveringTheSegmentReadsNoRangePastTheEnd() {
    val timing = FreezeMath.timing(pastEnd, 1.0)!!
    assertNull(FreezeMath.playedRange(pastEnd, timing, 0, 1_000_000))
    val held = FreezeMath.sourceRange(timing.sourceUs, 0, 1_000_000)!!
    assertEquals(999_999L, held.startUs)
    assertEquals(1_000_000L, held.endUs)
  }

  @Test fun playedRange_rangePastTheEndFailsWhenAnyOfItPlays() {
    fun failure(segment: Segment) = assertThrows(ExportFailure::class.java) {
      FreezeMath.playedRange(segment, FreezeMath.timing(segment, 1.0), 0, 1_000_000)
    }
    assertEquals("E_INPUT_UNREADABLE", failure(pastEnd.copy(freezeAt = null)).code)
    assertEquals("E_INPUT_UNREADABLE", failure(pastEnd.copy(freezeAt = 0.5)).code)
  }

  @Test fun playedRange_holdInsideTheSegmentKeepsThePlayedRange() {
    val segment = Segment("file:///a.mp4", 0.0, 1.0, 0.0, 1.0, 1.0, freezeAt = 0.5)
    val range = FreezeMath.playedRange(segment, FreezeMath.timing(segment, 1.0), 0, 1_000_000)
    assertEquals(TimeMap.VideoRange(0, 1_000_000, 0, 1_000_000), range)
  }
}
