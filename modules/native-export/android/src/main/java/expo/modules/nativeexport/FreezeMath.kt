package expo.modules.nativeexport

import kotlin.math.roundToLong

// Time arithmetic of RenderPlan v2 `freeze`, in the rounded microseconds of TimeMap.
internal object FreezeMath {
  // `sourceUs` is the source instant whose frame is held.
  data class Timing(val holdStartUs: Long, val holdEndUs: Long, val sourceUs: Long)

  data class SourceRange(val startUs: Long, val endUs: Long)

  // The timestamps that one video item's effects see for its source frames. Media3 adds the item's
  // position in the sequence, `offsetUs`, to each frame's time within the clip. The speed effect then
  // keeps the first of these, that of `firstFrameUs`, and scales every distance from it.
  class ItemClock(
    private val offsetUs: Long, private val clipStartUs: Long, private val firstFrameUs: Long, speed: Double
  ) {
    // The speed effect takes a Float.
    private val speed = speed.toFloat().toDouble()

    fun ptsUs(sourceUs: Long): Long =
      offsetUs + (firstFrameUs - clipStartUs) + ((sourceUs - firstFrameUs) / speed).roundToLong()
  }

  // Null when the segment has no freeze, or when nothing of it is left to hold inside the output.
  fun timing(segment: Segment, duration: Double): Timing? {
    val at = segment.freezeAt ?: return null
    val holdStartUs = maxOf(TimeMap.us(at), TimeMap.us(segment.start))
    val holdEndUs = TimeMap.us(minOf(segment.end, duration))
    if (holdEndUs <= holdStartUs) return null
    return Timing(holdStartUs, holdEndUs, TimeMap.us(segment.sourceIn + (at - segment.start) * segment.speed))
  }

  // What a segment plays ahead of its hold, as TimeMap.videoRange has it, or null when the hold covers
  // all of it. The hold never starts before the segment. One that starts even a microsecond into it
  // leaves a played part: a still alone would put that microsecond of background ahead of itself. A
  // covered segment reads no range, so one at or past the end of the source holds its last frame.
  fun playedRange(segment: Segment, timing: Timing?, availableStartUs: Long, availableEndUs: Long): TimeMap.VideoRange? {
    if (timing != null && timing.holdStartUs <= TimeMap.us(segment.start)) return null
    return TimeMap.videoRange(segment, availableStartUs, availableEndUs)
  }

  // The 1 µs of source showing the frame that is on screen at `sourceUs`, within the track's
  // [start, end). At or past the end that is the last frame. Null before the track starts, or when the
  // track is empty.
  fun sourceRange(sourceUs: Long, availableStartUs: Long, availableEndUs: Long): SourceRange? {
    if (sourceUs < availableStartUs || availableEndUs <= availableStartUs) return null
    val start = minOf(sourceUs, availableEndUs - 1)
    return SourceRange(start, start + 1)
  }

  // The timestamp from which a playing item shows the held frame instead: the hold start, less a
  // microsecond for a start that sits on a frame boundary. A source frame after the held one must never
  // show, so when trim and speed bring the next one earlier than that, the switch is halfway to it.
  fun switchUs(holdStartUs: Long, heldPtsUs: Long, nextPtsUs: Long?): Long {
    val atHoldStart = holdStartUs - 1
    return if (nextPtsUs == null) atHoldStart else minOf(atHoldStart, heldPtsUs + (nextPtsUs - heldPtsUs) / 2)
  }

  // The frames HoldFrameEffect can add where the timing effects deliver none. Their slots are one output
  // frame apart, counted from the hold start, so none is before it. `endUs` is where the video item ends.
  class HoldSlots(private val holdStartUs: Long, private val endUs: Long, private val fps: Int) {
    private val frameUs = 1_000_000L / fps

    // The first slot that can follow a frame at `lastUs`, or null when the item has no room for it.
    // Timestamps are rounded, so a slot keeps three quarters of a frame from the frame before it and
    // more than half a frame from the end.
    fun next(lastUs: Long?): Long? {
      val earliestUs = if (lastUs == null) holdStartUs else maxOf(holdStartUs, lastUs + frameUs * 3 / 4)
      val index = ((earliestUs - holdStartUs) * fps + 999_999) / 1_000_000
      return (holdStartUs + index * 1_000_000 / fps).takeIf { it < endUs - frameUs / 2 }
    }

    // Whether a last frame at `lastUs`, staying on screen as long as the one at `previousUs` did,
    // reaches the end of the item. The microsecond allows for rounded timestamps.
    fun cadenceReachesEnd(previousUs: Long, lastUs: Long): Boolean =
      lastUs + (lastUs - previousUs) >= endUs - 1

    // The held picture must be on screen two output frames after the hold starts. When the first held
    // frame, at `ptsUs`, comes later than that, this is the slot to fill ahead of it.
    fun beforeLate(ptsUs: Long, lastUs: Long?): Long? =
      if (ptsUs <= holdStartUs + 2_000_000L / fps) null else next(lastUs)
  }
}
