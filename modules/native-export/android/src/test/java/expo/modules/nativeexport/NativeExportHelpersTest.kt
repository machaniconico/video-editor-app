package expo.modules.nativeexport

import java.io.IOException
import org.junit.Assert.*
import org.junit.Test
import org.junit.Rule
import org.junit.rules.TemporaryFolder

class ExportFilesTest {
  @get:Rule val folder = TemporaryFolder()

  @Test fun unsupportedRenamePublishesPartial() {
    val partial = folder.newFile("out.partial.mp4").apply { writeText("export") }
    val output = partial.resolveSibling("out.mp4")

    publishWithFallback(
      renameExclusive = { RENAME_EXCLUSIVE_UNSUPPORTED },
      destinationExists = { output.exists() },
      rename = { assertTrue(partial.renameTo(output)) }
    )

    assertFalse(partial.exists())
    assertEquals("export", output.readText())
  }

  @Test fun unsupportedRenamePreservesDestinationCreatedDuringEncode() {
    val partial = folder.newFile("out.partial.mp4").apply { writeText("export") }
    val output = folder.newFile("out.mp4").apply { writeText("existing") }

    assertThrows(IOException::class.java) {
      publishWithFallback(
        renameExclusive = { RENAME_EXCLUSIVE_UNSUPPORTED },
        destinationExists = { output.exists() },
        rename = { fail("An occupied destination must never be renamed over") }
      )
    }

    assertEquals("existing", output.readText())
    assertEquals("export", partial.readText())
  }
}

class PlanParserTest {
  private val segment = """{"uri":"file:///a.mp4","start":0,"end":1,"sourceIn":0,"sourceOut":1,"speed":1}"""
  private val layer = """{"segments":[$segment]}"""
  private val valid = """{"version":1,"output":{"width":1280,"height":720,"fps":30,"durationSec":1,
    "videoCodec":"h264","videoBitrate":4000000,"audioBitrate":128000,"audioSampleRate":48000,
    "audioChannels":2,"background":[0,0,0,1]},"videoLayers":[$layer],"audioLayers":[],"texts":[]}"""

  private fun rejects(json: String, code: String) {
    assertEquals(code, assertThrows(ExportFailure::class.java) { PlanParser.parse(json) }.code)
  }

  @Test fun version1_parses() {
    val plan = PlanParser.parse(valid)
    assertEquals(1280, plan.output.width)
    assertEquals(1.0, plan.output.duration, 0.0)
    assertEquals("file:///a.mp4", plan.video.single().uri)
  }

  @Test fun versionMissing_2_string1_throwPlanVersion() {
    listOf("{}", """{"version":2}""", """{"version":"1"}""").forEach { rejects(it, "E_PLAN_VERSION") }
  }

  @Test fun malformedJson_throwsPlanInvalid() {
    listOf("{", "{version:1}", valid + " true").forEach { rejects(it, "E_PLAN_INVALID") }
  }

  @Test fun oddWidth_fps25_durationZero_speedZero_endBeforeStart_overlap_twoLayers_throwPlanInvalid() {
    val bad = listOf(
      valid.replace("1280", "1281"),
      valid.replace("\"fps\":30", "\"fps\":25"),
      valid.replace("\"durationSec\":1", "\"durationSec\":0"),
      valid.replace("\"durationSec\":1", "\"durationSec\":1e999"),
      valid.replace("\"speed\":1", "\"speed\":0"),
      valid.replace("\"end\":1", "\"end\":-1"),
      valid.replace(segment, "$segment,$segment"),
      valid.replace(layer, "$layer,$layer")
    )
    bad.forEach { rejects(it, "E_PLAN_INVALID") }
  }

  @Test fun overflowingSourceTimes_throwPlanInvalid() {
    rejects(valid.replace("\"sourceIn\":0,\"sourceOut\":1", "\"sourceIn\":1e20,\"sourceOut\":2e20"),
      "E_PLAN_INVALID")
  }

  @Test fun timestampsBoundedTo24Hours() {
    assertEquals(86400.0, PlanParser.parse(valid.replace("\"durationSec\":1", "\"durationSec\":86400"))
      .output.duration, 0.0)
    rejects(valid.replace("\"durationSec\":1", "\"durationSec\":86400.000001"), "E_PLAN_INVALID")
  }

  @Test fun durationRoundingToZeroMicroseconds_throwsPlanInvalid() =
    rejects(valid.replace("\"durationSec\":1", "\"durationSec\":1e-9"), "E_PLAN_INVALID")

  @Test fun noVideoSegmentInsideDuration_throwsPlanInvalid() {
    // The module parses before it checks outputUri (for example "http://bad") or any input.
    val late = """{"uri":"file:///a.mp4","start":5,"end":6.5,"sourceIn":0,"sourceOut":1.5,"speed":1}"""
    rejects(valid.replace("\"durationSec\":1", "\"durationSec\":4").replace(segment, late), "E_PLAN_INVALID")
  }

  @Test fun backgroundMissingOrNotFourFiniteNumbers_throwsPlanInvalid() {
    // iOS rejects these in the parser, before the output check ("http://bad" would give E_OUTPUT_UNWRITABLE).
    val background = "\"background\":[0,0,0,1]"
    listOf("\"background\":false", "\"background\":\"black\"", "\"background\":[0,0,0]",
      "\"background\":[0,0,0,1,1]", "\"background\":[0,0,0,\"1\"]", "\"background\":[0,0,0,true]",
      "\"background\":[0,0,0,1e999]", "\"background\":null", "\"unused\":0"
    ).forEach { rejects(valid.replace(background, it), "E_PLAN_INVALID") }
    PlanParser.parse(valid.replace(background, "\"background\":[2,-1,0.5,1]"))
  }

  @Test fun unknownFields_ignored() {
    assertEquals(PlanParser.parse(valid), PlanParser.parse(
      valid.replace("{\"version\":1", "{\"version\":1,\"future\":{}")
        .replace("\"speed\":1", "\"speed\":1,\"look\":[true]")
    ))
  }
}

class TimeMapTest {
  private val segments = listOf(Segment("file:///b.mp4", 5.0, 6.5, 0.0, 3.0, 2.0))

  @Test fun speed2_sourceTime() {
    assertEquals(0.0, TimeMap.sourceTime(segments, 5.0)!!, 0.0)
    assertEquals(1.5, TimeMap.sourceTime(segments, 5.75)!!, 0.0)
  }
  @Test fun gap_returnsNil() = assertNull(TimeMap.sourceTime(segments, 4.5))
  @Test fun frameCount_6_5s_30fps_is195() = assertEquals(195L, TimeMap.frameCount(6.5, 30))

  @Test fun sourceStartRoundingToEof_isUnavailable() {
    val late = Segment("file:///a.mp4", 0.0, 1.0, 3.9999999, 4.9999999, 1.0)
    assertNull(TimeMap.limitToSource(late, 4_000_000 / 1_000_000.0))
    assertNull(TimeMap.limitToSource(late.copy(sourceIn = 4.0, sourceOut = 5.0), 4.0))
  }

  @Test fun sourcePastEofClipsInsideFile() {
    val segment = Segment("file:///a.mp4", 1.0, 2.0, 3.0, 5.0, 2.0)
    assertEquals(segment.copy(end = 1.5, sourceOut = 4.0), TimeMap.limitToSource(segment, 4.0))
    val inside = segment.copy(sourceOut = 4.0000001)
    assertSame(inside, TimeMap.limitToSource(inside, 4.0))
  }

  private fun unreadable(block: () -> Unit) =
    assertEquals("E_INPUT_UNREADABLE", assertThrows(ExportFailure::class.java) { block() }.code)

  @Test fun outputSpanRoundingToZero_isSkippedBeforeEofCheck() {
    // Astra: [1, 1.0000004) at sourceIn 4 of a 4 s file is 0 µs long; iOS skips it.
    val ok = Segment("file:///a.mp4", 0.0, 1.0, 0.0, 1.0, 1.0)
    val sliver = Segment("file:///a.mp4", 1.0, 1.0000004, 4.0, 4.0000004, 1.0)
    assertEquals(listOf(ok), TimeMap.layer(listOf(ok, sliver)) { TimeMap.limitToSource(it, 4.0) })
    // Carbon: output 4 s, the second segment clips to [3.9999999, 4), which is 0 µs. Not stretched to 1 µs either.
    val first = Segment("file:///a.mp4", 0.0, 3.9999999, 0.0, 3.9999999, 1.0)
    listOf(4.0 to 5.0000001, 0.0 to 1.0000001).forEach { (sourceIn, sourceOut) ->
      val second = Segment("file:///a.mp4", 3.9999999, 5.0, sourceIn, sourceOut, 1.0)
      val clipped = listOf(first, second).mapNotNull { TimeMap.clipAudio(it, 4.0) }
      assertEquals(listOf(first), TimeMap.layer(clipped) { TimeMap.limitToSource(it, 4.0) })
    }
  }

  @Test fun sourceRangeRoundingToZero_throwsInputUnreadable() {
    // Astra: output [0, 0.98 µs) rounds to 1 µs, both source ends round to 1_000_001 µs.
    val segment = Segment("file:///a.mp4", 0.0, 0.00000098, 1.00000051, 1.00000149, 1.0)
    assertTrue(TimeMap.hasSpan(segment))
    unreadable { TimeMap.sourceRangeUs(segment) }
    unreadable { TimeMap.layer(listOf(segment)) { TimeMap.limitToSource(it, 4.0) } }
  }

  @Test fun extremeSpeedSourceEndStaysInsideFile() {
    // Astra: output 86400 s, start 86399, speed 1e7 used to produce a source end of 4_000_008 µs.
    listOf(1e3, 1e4, 1e5, 1e6, 1e7).forEach { speed ->
      val raw = Segment("file:///a.mp4", 86399.0, 86400.0, 3.0, 5.0, speed)
      val limited = TimeMap.limitToSource(TimeMap.clipAudio(raw, 86400.0)!!, 4.0)!!
      assertTrue(limited.sourceOut <= 4.0)
      if (TimeMap.hasSpan(limited)) assertTrue(TimeMap.sourceRangeUs(limited).second <= 4_000_000)
      TimeMap.layer(listOf(raw)) { TimeMap.limitToSource(it, 4.0) }
        .forEach { assertTrue(TimeMap.sourceRangeUs(it).second <= 4_000_000) }
    }
  }

  @Test fun audioStartPastEof_throwsInputUnreadable() {
    // Carbon: a.mp4 (4 s video and audio) or bgm.m4a (4 s audio only) at sourceIn 5.
    val late = Segment("file:///bgm.m4a", 0.0, 1.0, 5.0, 6.0, 1.0)
    unreadable { TimeMap.layer(listOf(late)) { TimeMap.limitAudio(it, 4.0, null) } }
    unreadable { TimeMap.layer(listOf(late)) { TimeMap.limitAudio(it, 4.0, 4.0) } }
  }

  @Test fun audioLayerUsesItsTrackDurationWhenVideoEndsEarlier() {
    val outputDuration = 6.0
    val audio = Segment("file:///audio-layer.mp4", 0.0, 6.0, 0.0, 6.0, 1.0)
    val clipped = listOfNotNull(TimeMap.clipAudio(audio, outputDuration))
    val placed = TimeMap.layer(clipped) { TimeMap.limitAudio(it, audioDuration = 6.0, videoDuration = 4.0) }
    assertEquals(listOf(audio), placed)
    assertEquals(0L to 6_000_000L, TimeMap.sourceRangeUs(placed.single()))

    val tail = audio.copy(start = 4.0, sourceIn = 4.0)
    assertEquals(listOf(tail), TimeMap.layer(listOf(tail)) { TimeMap.limitAudio(it, 6.0, 4.0) })
  }

  @Test fun audioOnlyClipKeepsLaterSegmentsAtPlannedStart() {
    // Carbon: bgm.m4a is 4 s. The first segment runs out at 1 s; the second must still start at 3 s.
    val segments = listOf(
      Segment("file:///bgm.m4a", 0.0, 3.0, 3.0, 6.0, 1.0),
      Segment("file:///bgm.m4a", 3.0, 4.0, 0.0, 1.0, 1.0)
    )
    val placed = TimeMap.layer(segments) { TimeMap.limitAudio(it, 4.0, null) }
    assertEquals(listOf(segments[0].copy(end = 1.0, sourceOut = 4.0), segments[1]), placed)
    assertEquals(listOf(0L, 2_000_000L), TimeMap.gapsUs(placed))
    // A skipped (0 µs) segment also leaves a gap rather than pulling the next one earlier.
    val skipped = listOf(segments[1].copy(start = 0.0, end = 0.0000004), segments[1])
    assertEquals(listOf(3_000_000L), TimeMap.gapsUs(TimeMap.layer(skipped) { TimeMap.limitAudio(it, 4.0, null) }))
  }

  @Test fun audioClipsSourceAtOutputEnd() {
    assertEquals(2.0, TimeMap.clipAudio(segments.single(), 6.0)!!.sourceOut, 0.0)
    assertNull(TimeMap.clipAudio(segments.single(), 5.0))
  }
}

class EofHoldRangeTest {
  private val eof = Segment("a", 1.0, 6.0, 0.0, 5.0, 1.0)
  private val fast = Segment("a", 5.0, 6.5, 0.0, 3.0, 2.0)

  private fun hold(
    segment: Segment, availableStartUs: Long = 0, availableEndUs: Long = 4_000_000,
    nextStart: Double? = null, duration: Double = 10.0
  ): LongRange? {
    val inserted = requireNotNull(TimeMap.videoRange(segment, availableStartUs, availableEndUs))
    return TimeMap.eofHoldRange(segment, inserted, nextStart, duration)
  }

  @Test fun fillsOnlyTheTrailingShortfall() {
    assertEquals(5_000_000L until 6_000_000L, hold(eof, nextStart = 7.0))
  }

  @Test fun exactEndAndLeadingOnlyShortfallDoNotHold() {
    assertNull(hold(fast, availableEndUs = 3_000_000))
    assertNull(hold(fast, availableStartUs = 1_000_000, availableEndUs = 3_000_000))
  }

  @Test fun capsAtNextSegmentStart() {
    assertEquals(5_000_000L until 5_500_000L, hold(eof, nextStart = 5.5))
  }

  @Test fun capsAtOutputDuration() {
    assertEquals(5_000_000L until 5_250_000L, hold(eof, duration = 5.25))
  }

  @Test fun speedTwoWithDelayedStart() {
    val range = TimeMap.videoRange(fast, 1_000_000, 2_000_000)
    assertEquals(TimeMap.VideoRange(1_000_000, 2_000_000, 5_500_000, 500_000), range)
    assertEquals(6_000_000L until 6_500_000L,
      hold(fast, availableStartUs = 1_000_000, availableEndUs = 2_000_000))
  }

  @Test fun roundedShortfallOfZeroDoesNotHold() {
    val triple = Segment("a", 0.0, 1.0, 0.0, 3.0, 3.0)
    assertNull(hold(triple, availableEndUs = 2_999_999))
  }

  @Test fun delayedVariableFrameRateTrackUsesTheEditedEnd() {
    // The two sample timestamps are 400,000 and 1,360,000 µs. The final sample lasts 40,000 µs.
    val segment = Segment("a", 0.0, 2.0, 0.0, 2.0, 1.0)
    val range = TimeMap.videoRange(segment, 400_000, 1_400_000)!!
    assertEquals(TimeMap.VideoRange(400_000, 1_400_000, 400_000, 1_000_000), range)
    assertEquals(1_400_000L until 2_000_000L, TimeMap.eofHoldRange(segment, range, null, 2.0))
  }
}

class AspectFitTest {
  @Test fun landscapeSame() =
    assertEquals(AspectFit(0.0, 0.0, 1280.0, 720.0), AspectFit.calculate(1280, 720, 1280, 720))

  @Test fun portraitIntoLandscape() =
    assertEquals(AspectFit(437.5, 0.0, 405.0, 720.0), AspectFit.calculate(1080, 1920, 1280, 720))

  @Test fun rotation90_swapsDims() =
    assertEquals(AspectFit(437.5, 0.0, 405.0, 720.0), AspectFit.calculate(1920, 1080, 1280, 720, 90))
}

class TextWindowTest {
  @Test fun halfOpen() {
    val window = TextWindow(1.0, 2.0)
    assertFalse(window.contains(999_999))
    assertTrue(window.contains(1_000_000))
    assertTrue(window.contains(1_999_999))
    assertFalse(window.contains(2_000_000))
  }
}

class TextBoxTest {
  @Test fun rotate90_aroundCenter() {
    val box = TextBox(100f, 40f)
    val (x, y) = box.rotate(100f, 20f, 90f)
    assertEquals(50f, x, 0.0001f)
    assertEquals(70f, y, 0.0001f)
  }

  @Test fun padding() = assertEquals(TextBox(120f, 48f), TextBox.padded(100f, 40f, 10f, 4f))
  @Test fun bitmapMaxSide4096() = assertEquals(0.5f, TextBox(8192f, 500f).bitmapScale, 0f)
  @Test fun crlfCrLfSplitWithoutControlCharacters() {
    for (separator in listOf("\r\n", "\r", "\n")) {
      assertEquals(listOf("1行目", "2行目"), TextBox.lines("1行目${separator}2行目"))
    }
    assertEquals(listOf("", "1行目", "", ""), TextBox.lines("\r1行目\r\n\n"))
  }

  @Test fun emptyText_skipped() {
    assertFalse(TextBox.hasText("\n \t"))
    assertTrue(TextBox.hasText("日本語"))
  }
}

class ProgressTrackerTest {
  private val progress = ProgressTracker()
  @Test fun monotonic() {
    assertEquals(0.4, progress.update(0.4, 0)!!, 0.0)
    assertNull(progress.update(0.3, 125))
    assertEquals(0.6, progress.update(0.6, 250)!!, 0.0)
  }

  @Test fun cappedAt0_99_untilFinish() = assertEquals(0.99, progress.update(1.0, 0)!!, 0.0)
  @Test fun finishEmits1Once() {
    assertEquals(1.0, progress.finish()!!, 0.0)
    assertNull(progress.finish())
    assertNull(progress.update(0.99, 200))
  }

  @Test fun throttle100ms() {
    progress.update(0.0, 0)
    assertNull(progress.update(0.1, 99))
    assertEquals(1L, progress.remainingDelay(99))
    assertEquals(0.1, progress.update(0.1, 100)!!, 0.0)
  }

  @Test fun silentAfterCancel() {
    progress.cancel()
    assertNull(progress.finish())
    assertNull(progress.update(0.99, 200))
  }
}

class JobGateTest {
  private val gate = JobGate()
  private val cancelled = ExportFailure("E_CANCELLED", "Cancelled")

  @Test fun secondStart_busy() {
    assertNotNull(gate.start("first"))
    assertNull(gate.start("second"))
  }

  @Test fun settleOnce() {
    val ticket = gate.start("first")!!
    var count = 0
    repeat(2) { gate.settle(ticket) { count++ } }
    assertEquals(1, count)
  }

  @Test fun cancelWrongJobId_noop() {
    val ticket = gate.start("first")!!
    assertNull(gate.cancel("second", cancelled))
    assertNull(ticket.cancellation)
  }

  @Test fun cancelIdle_noop() = assertNull(gate.cancel("first", cancelled))

  @Test fun idleBeforeSettleCallback() {
    val ticket = gate.start("first")!!
    gate.settle(ticket) { assertNotNull(gate.start("second")) }
  }

  @Test fun cancelBeforeRenamePreventsPublish() {
    val ticket = gate.start("first")!!
    assertSame(ticket, gate.cancel("first", cancelled))
    assertSame(cancelled, assertThrows(ExportFailure::class.java) { gate.publish(ticket) { fail() } })
    gate.settle(ticket) { assertSame(cancelled, it) }
  }

  @Test fun cancelAfterRenamePreservesSuccess() {
    val ticket = gate.start("first")!!
    gate.publish(ticket) {}
    assertNull(gate.cancel("first", cancelled))
    gate.settle(ticket) { assertNull(it) }
  }

  @Test fun cancelledExportCanRetryAndStaleSettlementKeepsRetryActive() {
    val cancelledTicket = gate.start("first")!!
    assertSame(cancelledTicket, gate.cancel("first", cancelled))
    gate.settle(cancelledTicket) { assertSame(cancelled, it) }

    val retry = gate.start("retry")!!
    gate.settle(cancelledTicket) { fail("Cancelled job settled twice") }
    assertNull(gate.cancel("first", cancelled))
    assertNull(gate.start("third"))
    gate.publish(retry) {}
    gate.settle(retry) { assertNull(it) }
  }
}
