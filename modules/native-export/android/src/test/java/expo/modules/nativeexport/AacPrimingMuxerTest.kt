package expo.modules.nativeexport

import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.Metadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.muxer.BufferInfo
import androidx.media3.muxer.Muxer
import androidx.media3.muxer.MuxerException
import com.google.common.collect.ImmutableList
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer

// AP-J-11..28: AacPrimingMuxer and AacPrimingMuxerFactory.
// Source of truth: .omc/plans/android-aac-priming-spec.md (sections 4, 6, 7 and 9.2).
// Defaults: sdkInt 36, media3Version "1.8.0", encoder c2.android.aac.encoder, audio audio/mp4a-latm 48000 Hz 2 ch
// (delayUs 42667), video video/avc.
@UnstableApi
class AacPrimingMuxerTest {
  private companion object {
    const val AAC_ENCODER = "c2.android.aac.encoder"
    const val DELAY_US = 42667L
    const val KEY = C.BUFFER_FLAG_KEY_FRAME
    const val EOS = C.BUFFER_FLAG_END_OF_STREAM
    const val CODEC_CONFIG = 2 // MediaCodec.BUFFER_FLAG_CODEC_CONFIG

    // The whole backing content, read through a duplicate so that the buffer under test is never touched.
    fun wholeBuffer(buffer: ByteBuffer): ByteArray {
      val copy = buffer.duplicate()
      copy.clear()
      return ByteArray(copy.capacity()).also { copy.get(it) }
    }
  }

  // ---- test doubles -------------------------------------------------------------------------------------------

  private class Write(val trackId: Int, val buffer: ByteBuffer, val info: BufferInfo)

  private class Resolved(val encoderName: String?, val sampleRate: Int, val primingSamples: Int, val delayUs: Long)

  private class FakeMuxer(ids: List<Int> = listOf(0, 1, 2, 3)) : Muxer {
    private val idQueue = ArrayDeque(ids)
    val addedFormats = mutableListOf<Format>()
    val writes = mutableListOf<Write>()
    val metadata = mutableListOf<Metadata.Entry>()
    val events = mutableListOf<String>()
    var closeCount = 0
    var addTrackFailure: Throwable? = null
    var writeFailure: Throwable? = null
    var closeFailure: Throwable? = null

    override fun addTrack(format: Format): Int {
      addTrackFailure?.let { throw it }
      addedFormats.add(format)
      events.add("addTrack")
      return idQueue.removeFirst()
    }

    override fun writeSampleData(trackId: Int, byteBuffer: ByteBuffer, bufferInfo: BufferInfo) {
      writes.add(Write(trackId, byteBuffer, bufferInfo))
      events.add("write")
      writeFailure?.let { throw it }
    }

    override fun addMetadataEntry(metadataEntry: Metadata.Entry) {
      metadata.add(metadataEntry)
      events.add("metadata")
    }

    override fun close() {
      closeCount++
      events.add("close")
      closeFailure?.let { throw it }
    }
  }

  private class FakeFactory(private val muxers: List<FakeMuxer>) : Muxer.Factory {
    val paths = mutableListOf<String>()
    var createFailure: Throwable? = null
    var negativeTimestamps = false
    val videoTypes: ImmutableList<String> = ImmutableList.of("video/avc")
    val audioTypes: ImmutableList<String> = ImmutableList.of("audio/mp4a-latm")
    private var created = 0

    override fun create(path: String): Muxer {
      paths.add(path)
      createFailure?.let { throw it }
      return muxers[created++]
    }

    override fun getSupportedSampleMimeTypes(trackType: Int): ImmutableList<String> = when (trackType) {
      C.TRACK_TYPE_VIDEO -> videoTypes
      C.TRACK_TYPE_AUDIO -> audioTypes
      else -> ImmutableList.of()
    }

    override fun supportsWritingNegativeTimestampsInEditList(): Boolean = negativeTimestamps
  }

  // A muxer under test plus everything that observes it.
  private class Rig(
    sdkInt: Int = 36,
    media3Version: String? = "1.8.0",
    ids: List<Int> = listOf(0, 1, 2, 3),
    encoderName: () -> String? = { AAC_ENCODER }
  ) {
    val delegate = FakeMuxer(ids)
    val resolved = mutableListOf<Resolved>()
    val muxer = AacPrimingMuxer(delegate, sdkInt, media3Version, encoderName) { name, rate, samples, delay ->
      resolved.add(Resolved(name, rate, samples, delay))
    }
  }

  // One input call: the buffer sits at position 3 with limit 3 + size so that any touch of it would show.
  private class Input(val buffer: ByteBuffer, val info: BufferInfo) {
    val position = buffer.position()
    val limit = buffer.limit()
    val content: ByteArray = wholeBuffer(buffer)

    fun assertBufferUntouched() {
      assertEquals("position", position, buffer.position())
      assertEquals("limit", limit, buffer.limit())
      assertArrayEquals("content", content, wholeBuffer(buffer))
    }
  }

  private fun input(pts: Long, size: Int = 8, flags: Int = 0, seed: Int = 1): Input {
    val buffer = ByteBuffer.wrap(ByteArray(32) { (seed * 31 + it).toByte() })
    buffer.position(3)
    buffer.limit(3 + size)
    return Input(buffer, BufferInfo(pts, size, flags))
  }

  private fun audioFormat(mime: String = "audio/mp4a-latm", sampleRate: Int = 48000, codecs: String? = null): Format =
    Format.Builder().setSampleMimeType(mime).setSampleRate(sampleRate).setChannelCount(2).setCodecs(codecs).build()

  private fun videoFormat(): Format =
    Format.Builder().setSampleMimeType("video/avc").setWidth(1080).setHeight(1920).build()

  private fun write(muxer: Muxer, trackId: Int, input: Input) =
    muxer.writeSampleData(trackId, input.buffer, input.info)

  private fun captured(block: () -> Unit): Throwable? = try {
    block()
    null
  } catch (t: Throwable) {
    t
  }

  private fun assertPassedThrough(label: String, trackId: Int, input: Input, actual: Write) {
    assertEquals("$label trackId", trackId, actual.trackId)
    assertSame("$label buffer", input.buffer, actual.buffer)
    assertSame("$label info", input.info, actual.info)
  }

  private fun assertShifted(label: String, trackId: Int, input: Input, expectedPts: Long, actual: Write) {
    assertEquals("$label trackId", trackId, actual.trackId)
    assertSame("$label buffer", input.buffer, actual.buffer)
    assertEquals("$label pts", expectedPts, actual.info.presentationTimeUs)
    assertEquals("$label size", input.info.size, actual.info.size)
    assertEquals("$label flags", input.info.flags, actual.info.flags)
  }

  // ---- AP-J-11 .. AP-J-15: the PTS rules ------------------------------------------------------------------------

  @Test fun ap_j_11_videoPtsIsUntouched() {
    val rig = Rig(ids = listOf(0, 1))
    val video = rig.muxer.addTrack(videoFormat())
    val audio = rig.muxer.addTrack(audioFormat())
    val steps = listOf(
      video to input(0, flags = KEY, seed = 1),
      audio to input(0, seed = 2),
      video to input(33333, flags = 0, seed = 3),
      audio to input(21333, seed = 4),
      video to input(66666, flags = KEY, seed = 5),
      audio to input(42667, seed = 6),
      video to input(100000, flags = 0, seed = 7)
    )
    for ((id, sample) in steps) write(rig.muxer, id, sample)

    assertEquals(steps.size, rig.delegate.writes.size)
    steps.forEachIndexed { index, (id, sample) ->
      if (id == video) assertPassedThrough("video #$index", video, sample, rig.delegate.writes[index])
    }
  }

  @Test fun ap_j_12_audioPtsMovesByAConstant() {
    val rig = Rig()
    val audio = rig.muxer.addTrack(audioFormat())
    val inputPts = listOf(0L, 21333L, 42667L, 64000L)
    val expectedPts = listOf(-42667L, -21334L, 0L, 21333L)
    val samples = listOf(
      input(inputPts[0], size = 5, flags = KEY, seed = 1),
      input(inputPts[1], size = 6, flags = 0, seed = 2),
      input(inputPts[2], size = 7, flags = KEY, seed = 3),
      input(inputPts[3], size = 8, flags = 0, seed = 4)
    )
    for (sample in samples) write(rig.muxer, audio, sample)

    assertEquals(samples.size, rig.delegate.writes.size)
    samples.forEachIndexed { index, sample ->
      assertShifted("audio #$index", audio, sample, expectedPts[index], rig.delegate.writes[index])
      sample.assertBufferUntouched()
    }
    val delivered = rig.delegate.writes.map { it.info.presentationTimeUs }
    assertEquals(inputPts.zipWithNext { a, b -> b - a }, delivered.zipWithNext { a, b -> b - a })
  }

  @Test fun ap_j_13_everyWriteIsDelegatedOnceInOrderWhileTheCallIsRunning() {
    val rig = Rig(ids = listOf(0, 1))
    val video = rig.muxer.addTrack(videoFormat())
    val audio = rig.muxer.addTrack(audioFormat())
    val order = listOf(audio, video, audio, audio, video, audio, video, video, audio)
    val samples = order.indices.map { index -> input(index * 10_000L, seed = index) }

    order.forEachIndexed { index, id ->
      val before = rig.delegate.writes.size
      write(rig.muxer, id, samples[index])
      // The delegate was called exactly once, and before write() returned: no buffering, no reordering, no drop.
      assertEquals("delegate calls after input #$index", before + 1, rig.delegate.writes.size)
      assertEquals("trackId of delegate call #$index", id, rig.delegate.writes[index].trackId)
      assertSame("buffer of delegate call #$index", samples[index].buffer, rig.delegate.writes[index].buffer)
    }
    assertEquals(order, rig.delegate.writes.map { it.trackId })
    // No write happens as a side effect of anything else.
    assertEquals(order.size, rig.delegate.events.count { it == "write" })
  }

  @Test fun ap_j_14_codecConfigSamplesAreForwardedAndNeverDecideCompensation() {
    val rig = Rig()
    val audio = rig.muxer.addTrack(audioFormat())

    // A codec-config sample whose PTS is negative must not count as the first normal sample.
    val config = input(-5000, size = 4, flags = CODEC_CONFIG, seed = 1)
    write(rig.muxer, audio, config)
    assertPassedThrough("config", audio, config, rig.delegate.writes[0])

    val first = input(0, seed = 2)
    write(rig.muxer, audio, first)
    assertShifted("first normal", audio, first, -42667L, rig.delegate.writes[1])

    // A codec-config sample in the middle of the stream is forwarded as-is too (including CONFIG | KEY).
    val midConfig = input(21333, size = 4, flags = CODEC_CONFIG, seed = 3)
    write(rig.muxer, audio, midConfig)
    assertPassedThrough("mid config", audio, midConfig, rig.delegate.writes[2])
    val midConfigKey = input(30000, size = 4, flags = CODEC_CONFIG or KEY, seed = 4)
    write(rig.muxer, audio, midConfigKey)
    assertPassedThrough("mid config + key", audio, midConfigKey, rig.delegate.writes[3])

    val second = input(21333, seed = 5)
    write(rig.muxer, audio, second)
    assertShifted("second normal", audio, second, -21334L, rig.delegate.writes[4])
  }

  @Test fun ap_j_15_endOfStreamAudioIsShiftedAndFlagsAreKept() {
    val rig = Rig(ids = listOf(0, 1))
    val audio = rig.muxer.addTrack(audioFormat())
    val video = rig.muxer.addTrack(videoFormat())

    val first = input(0, seed = 1)
    val eosWithData = input(64000, size = 6, flags = EOS or KEY, seed = 2)
    val eosEmpty = input(85333, size = 0, flags = EOS, seed = 3)
    write(rig.muxer, audio, first)
    write(rig.muxer, audio, eosWithData)
    write(rig.muxer, audio, eosEmpty)

    assertShifted("first", audio, first, -42667L, rig.delegate.writes[0])
    assertShifted("EOS with data", audio, eosWithData, 21333L, rig.delegate.writes[1])
    assertEquals(6, rig.delegate.writes[1].info.size)
    assertEquals(EOS or KEY, rig.delegate.writes[1].info.flags)
    assertShifted("EOS empty", audio, eosEmpty, 42666L, rig.delegate.writes[2])
    assertEquals(0, rig.delegate.writes[2].info.size)
    assertEquals(EOS, rig.delegate.writes[2].info.flags)

    val videoEos = input(100000, size = 0, flags = EOS, seed = 4)
    write(rig.muxer, video, videoEos)
    assertPassedThrough("video EOS", video, videoEos, rig.delegate.writes[3])
    val videoEosData = input(133333, size = 5, flags = EOS or KEY, seed = 5)
    write(rig.muxer, video, videoEosData)
    assertPassedThrough("video EOS with data", video, videoEosData, rig.delegate.writes[4])
  }

  // ---- AP-J-16 .. AP-J-18: when compensation is off --------------------------------------------------------------

  @Test fun ap_j_16_sdk29NeverCreatesNegativePts() {
    val rig = Rig(sdkInt = 29)
    val audio = rig.muxer.addTrack(audioFormat())
    val samples = listOf(0L, 21333L, 42667L, 64000L).mapIndexed { index, pts -> input(pts, flags = KEY, seed = index) }
    for (sample in samples) write(rig.muxer, audio, sample)

    samples.forEachIndexed { index, sample -> assertPassedThrough("audio #$index", audio, sample, rig.delegate.writes[index]) }
    assertTrue("no negative PTS reaches the delegate", rig.delegate.writes.none { it.info.presentationTimeUs < 0 })
  }

  @Test fun ap_j_17_ineligibleAudioTracksPassThrough() {
    class Case(
      val label: String,
      val sdkInt: Int = 36,
      val version: String? = "1.8.0",
      val mime: String = "audio/mp4a-latm",
      val codecs: String? = null,
      val sampleRate: Int = 48000,
      val encoder: String? = AAC_ENCODER
    )

    val cases = listOf(
      Case("(a) audio/3gpp", mime = "audio/3gpp"),
      Case("(b) codecs mp4a.40.5", codecs = "mp4a.40.5"),
      Case("(c) encoder null", encoder = null),
      Case("(d) encoder OMX.google.aac.encoder", encoder = "OMX.google.aac.encoder"),
      Case("(e) media3 1.9.0", version = "1.9.0"),
      Case("(f) media3 null", version = null),
      Case("(g) sampleRate 0", sampleRate = 0)
    )
    for (case in cases) {
      val rig = Rig(sdkInt = case.sdkInt, media3Version = case.version, ids = listOf(0)) { case.encoder }
      val audio = rig.muxer.addTrack(audioFormat(case.mime, case.sampleRate, case.codecs))
      val samples = listOf(0L, 21333L, 42667L).mapIndexed { index, pts -> input(pts, flags = KEY, seed = index) }
      for (sample in samples) write(rig.muxer, audio, sample)

      samples.forEachIndexed { index, sample ->
        assertPassedThrough("${case.label} #$index", audio, sample, rig.delegate.writes[index])
      }
      assertTrue(case.label, rig.delegate.writes.none { it.info.presentationTimeUs < 0 })
    }
  }

  @Test fun ap_j_18_alreadyCompensatedTrackIsLeftAlone() {
    val rig = Rig()
    val audio = rig.muxer.addTrack(audioFormat())
    val samples = listOf(-1L, 21333L, 42667L).mapIndexed { index, pts -> input(pts, flags = KEY, seed = index) }
    for (sample in samples) write(rig.muxer, audio, sample)

    samples.forEachIndexed { index, sample -> assertPassedThrough("audio #$index", audio, sample, rig.delegate.writes[index]) }
  }

  // ---- AP-J-19 .. AP-J-20: odd streams --------------------------------------------------------------------------

  @Test fun ap_j_19_nonMonotonicPtsIsShiftedByTheSameConstant() {
    val rig = Rig()
    val audio = rig.muxer.addTrack(audioFormat())
    val samples = listOf(0L, 42667L, 21333L).mapIndexed { index, pts -> input(pts, seed = index) }
    for (sample in samples) write(rig.muxer, audio, sample) // must not throw

    assertEquals(listOf(-42667L, 0L, -21334L), rig.delegate.writes.map { it.info.presentationTimeUs })
    assertEquals(3, rig.delegate.writes.size)
  }

  @Test fun ap_j_20_emptyAudioSampleIsNotDropped() {
    val rig = Rig()
    val audio = rig.muxer.addTrack(audioFormat())
    val first = input(0, seed = 1)
    val empty = input(42667, size = 0, flags = 0, seed = 2)
    write(rig.muxer, audio, first)
    write(rig.muxer, audio, empty)

    assertEquals(2, rig.delegate.writes.size)
    assertShifted("empty", audio, empty, 0L, rig.delegate.writes[1])
    assertEquals(0, rig.delegate.writes[1].info.size)
    assertEquals(0, rig.delegate.writes[1].info.flags)
  }

  // ---- AP-J-21 .. AP-J-22: which track is which -----------------------------------------------------------------

  @Test fun ap_j_21_tracksAreIdentifiedByTheDelegateIds() {
    // (a) the delegate hands out 7 for video and 3 for audio.
    run {
      val rig = Rig(ids = listOf(7, 3))
      val video = rig.muxer.addTrack(videoFormat())
      val audio = rig.muxer.addTrack(audioFormat())
      assertEquals(7, video)
      assertEquals(3, audio)
      val v = input(0, flags = KEY, seed = 1)
      val a = input(0, seed = 2)
      write(rig.muxer, video, v)
      write(rig.muxer, audio, a)
      assertPassedThrough("(a) video", 7, v, rig.delegate.writes[0])
      assertShifted("(a) audio", 3, a, -42667L, rig.delegate.writes[1])
    }

    // (b) audio added first.
    run {
      val rig = Rig(ids = listOf(5, 2))
      val audio = rig.muxer.addTrack(audioFormat())
      val video = rig.muxer.addTrack(videoFormat())
      assertEquals(5, audio)
      assertEquals(2, video)
      val a = input(0, seed = 1)
      val v = input(0, flags = KEY, seed = 2)
      write(rig.muxer, audio, a)
      write(rig.muxer, video, v)
      assertShifted("(b) audio", 5, a, -42667L, rig.delegate.writes[0])
      assertPassedThrough("(b) video", 2, v, rig.delegate.writes[1])
    }

    // (c) two audio tracks are judged independently, in both orders.
    run {
      val rig = Rig(ids = listOf(4, 9))
      val aac = rig.muxer.addTrack(audioFormat())
      val amr = rig.muxer.addTrack(audioFormat(mime = "audio/3gpp"))
      val a = input(0, seed = 1)
      val b = input(0, seed = 2)
      write(rig.muxer, aac, a)
      write(rig.muxer, amr, b)
      assertShifted("(c) aac", 4, a, -42667L, rig.delegate.writes[0])
      assertPassedThrough("(c) 3gpp", 9, b, rig.delegate.writes[1])
    }
    run {
      val rig = Rig(ids = listOf(9, 4))
      val amr = rig.muxer.addTrack(audioFormat(mime = "audio/3gpp"))
      val aac = rig.muxer.addTrack(audioFormat())
      val a = input(0, seed = 1)
      val b = input(0, seed = 2)
      write(rig.muxer, amr, a)
      write(rig.muxer, aac, b)
      assertPassedThrough("(c') 3gpp", 9, a, rig.delegate.writes[0])
      assertShifted("(c') aac", 4, b, -42667L, rig.delegate.writes[1])
    }

    // (d) a track id that was never added goes through untouched, before and after real tracks exist.
    run {
      val rig = Rig(ids = listOf(3))
      val stray = input(0, seed = 1)
      write(rig.muxer, 99, stray)
      val audio = rig.muxer.addTrack(audioFormat())
      val a = input(0, seed = 2)
      write(rig.muxer, audio, a)
      val stray2 = input(21333, seed = 3)
      write(rig.muxer, 99, stray2)
      assertPassedThrough("(d) stray before", 99, stray, rig.delegate.writes[0])
      assertShifted("(d) audio", 3, a, -42667L, rig.delegate.writes[1])
      assertPassedThrough("(d) stray after", 99, stray2, rig.delegate.writes[2])
    }
  }

  @Test fun ap_j_22_audioOnlyIsCompensatedAndVideoOnlyIsPassThrough() {
    // Audio only: the same conversion as AP-J-12.
    val audioOnly = Rig(ids = listOf(0))
    val audio = audioOnly.muxer.addTrack(audioFormat())
    val inputPts = listOf(0L, 21333L, 42667L, 64000L)
    val samples = inputPts.mapIndexed { index, pts -> input(pts, size = 5 + index, flags = KEY, seed = index) }
    for (sample in samples) write(audioOnly.muxer, audio, sample)
    val expected = listOf(-42667L, -21334L, 0L, 21333L)
    samples.forEachIndexed { index, sample ->
      assertShifted("audio-only #$index", audio, sample, expected[index], audioOnly.delegate.writes[index])
      sample.assertBufferUntouched()
    }

    // Video only: everything passes through and the encoder name is never asked for.
    var nameCalls = 0
    val videoOnly = Rig(ids = listOf(0)) {
      nameCalls++
      AAC_ENCODER
    }
    val video = videoOnly.muxer.addTrack(videoFormat())
    val frames = listOf(0L, 33333L, 66666L).mapIndexed { index, pts -> input(pts, flags = if (index == 0) KEY else 0, seed = index) }
    for (frame in frames) write(videoOnly.muxer, video, frame)
    frames.forEachIndexed { index, frame -> assertPassedThrough("video-only #$index", video, frame, videoOnly.delegate.writes[index]) }
    videoOnly.muxer.addMetadataEntry(object : Metadata.Entry {})
    videoOnly.muxer.close()
    assertEquals("audioEncoderName must not be called for a video-only export", 0, nameCalls)
    assertTrue(videoOnly.resolved.isEmpty())
  }

  // ---- AP-J-23 .. AP-J-26: delegation ---------------------------------------------------------------------------

  @Test fun ap_j_23_addTrackDelegation() {
    // (a) the same Format instance goes down, the delegate's id comes back.
    val rig = Rig(ids = listOf(11, 12))
    val video = videoFormat()
    val audio = audioFormat()
    assertEquals(11, rig.muxer.addTrack(video))
    assertEquals(12, rig.muxer.addTrack(audio))
    assertEquals(2, rig.delegate.addedFormats.size)
    assertSame(video, rig.delegate.addedFormats[0])
    assertSame(audio, rig.delegate.addedFormats[1])

    // (b) audioEncoderName is read at addTrack time, once per audio track, and never at construction.
    var calls = 0
    var name: String? = null // not known yet when the muxer is built
    val late = Rig(ids = listOf(0, 1, 2)) {
      calls++
      name
    }
    assertEquals("not called at construction", 0, calls)
    name = AAC_ENCODER // the encoder is created before the audio track is added
    val lateAudio = late.muxer.addTrack(audioFormat())
    assertEquals("called once for the audio addTrack", 1, calls)
    late.muxer.addTrack(videoFormat())
    assertEquals("video addTrack does not ask for the name", 1, calls)
    val sample = input(0, seed = 1)
    write(late.muxer, lateAudio, sample)
    assertShifted("late name enables compensation", lateAudio, sample, -42667L, late.delegate.writes[0])
    late.muxer.addTrack(audioFormat())
    assertEquals("called once more for a second audio addTrack", 2, calls)

    // (c) a failing delegate.addTrack propagates the same instance and resolves nothing.
    val failing = Rig()
    val failure = MuxerException("addTrack failed", RuntimeException("cause"))
    failing.delegate.addTrackFailure = failure
    assertSame(failure, captured { failing.muxer.addTrack(audioFormat()) })
    assertSame(failure, captured { failing.muxer.addTrack(videoFormat()) })
    assertTrue("onResolved must not be called", failing.resolved.isEmpty())
  }

  @Test fun ap_j_24_writeFailuresPropagateTheSameInstance() {
    val rig = Rig(ids = listOf(0, 1))
    val video = rig.muxer.addTrack(videoFormat())
    val audio = rig.muxer.addTrack(audioFormat())

    val muxerFailure = MuxerException("write failed", RuntimeException("cause"))
    rig.delegate.writeFailure = muxerFailure
    assertSame("video MuxerException", muxerFailure, captured { write(rig.muxer, video, input(0, flags = KEY)) })
    assertSame("audio MuxerException", muxerFailure, captured { write(rig.muxer, audio, input(0)) })

    val stateFailure = IllegalStateException("muxer is not started")
    rig.delegate.writeFailure = stateFailure
    assertSame("video IllegalStateException", stateFailure, captured { write(rig.muxer, video, input(33333)) })
    assertSame("audio IllegalStateException", stateFailure, captured { write(rig.muxer, audio, input(21333)) })
  }

  @Test fun ap_j_25_closeDelegatesExactlyOnce() {
    // (a) + (b): one close() is one delegate.close(), and no write happens during it.
    val rig = Rig(ids = listOf(0, 1))
    val video = rig.muxer.addTrack(videoFormat())
    val audio = rig.muxer.addTrack(audioFormat())
    write(rig.muxer, video, input(0, flags = KEY, seed = 1))
    write(rig.muxer, audio, input(0, seed = 2))
    val writesBefore = rig.delegate.writes.size
    rig.muxer.close()
    assertEquals(1, rig.delegate.closeCount)
    assertEquals("no writeSampleData during close", writesBefore, rig.delegate.writes.size)
    assertEquals(listOf("close"), rig.delegate.events.takeLastWhile { it != "write" })

    // (c) the cancellation message survives: same instance out.
    val cancelled = Rig()
    cancelled.muxer.addTrack(audioFormat())
    val failure = MuxerException("Failed to stop the MediaMuxer", RuntimeException("stop"))
    cancelled.delegate.closeFailure = failure
    val thrown = captured { cancelled.muxer.close() }
    assertSame(failure, thrown)
    assertEquals("Failed to stop the MediaMuxer", (thrown as MuxerException).message)
    assertEquals(1, cancelled.delegate.closeCount)

    // (d) close() with nothing written is still delegated.
    val empty = Rig()
    empty.muxer.close()
    assertEquals(1, empty.delegate.closeCount)
    assertTrue(empty.delegate.writes.isEmpty())
  }

  @Test fun ap_j_26_metadataEntryIsDelegatedOnce() {
    val rig = Rig()
    val entry = object : Metadata.Entry {}
    rig.muxer.addMetadataEntry(entry)
    assertEquals(1, rig.delegate.metadata.size)
    assertSame(entry, rig.delegate.metadata[0])
  }

  // ---- AP-J-27: the factory --------------------------------------------------------------------------------------

  @Test fun ap_j_27_factory() {
    // (a) create(path) uses the same path and wraps the delegate's muxer in a new AacPrimingMuxer.
    val first = FakeMuxer(listOf(0, 1))
    val second = FakeMuxer(listOf(0, 1))
    val fake = FakeFactory(listOf(first, second))
    val factory = AacPrimingMuxerFactory(fake, 36, "1.8.0", { AAC_ENCODER }) { _, _, _, _ -> }
    val wrapperOne = factory.create("/tmp/out-one.mp4")
    assertEquals(listOf("/tmp/out-one.mp4"), fake.paths)
    assertTrue(wrapperOne is AacPrimingMuxer)

    // (b) two creates wrap two different delegates and share no state.
    val wrapperTwo = factory.create("/tmp/out-two.mp4")
    assertEquals(listOf("/tmp/out-one.mp4", "/tmp/out-two.mp4"), fake.paths)
    assertTrue(wrapperTwo is AacPrimingMuxer)
    val audioOne = wrapperOne.addTrack(audioFormat())
    val audioTwo = wrapperTwo.addTrack(audioFormat())
    // wrapper one meets an already compensated track (first PTS negative): its compensation is off for good.
    val disabling = input(-1, seed = 1)
    write(wrapperOne, audioOne, disabling)
    // wrapper two is not affected by that and still compensates.
    val normal = input(0, seed = 2)
    write(wrapperTwo, audioTwo, normal)
    val laterOne = input(21333, seed = 3)
    write(wrapperOne, audioOne, laterOne)
    assertEquals(2, first.writes.size)
    assertEquals(1, second.writes.size)
    assertPassedThrough("wrapper one disabling", audioOne, disabling, first.writes[0])
    assertPassedThrough("wrapper one later", audioOne, laterOne, first.writes[1])
    assertShifted("wrapper two", audioTwo, normal, -42667L, second.writes[0])

    // (c) a create failure is the same instance.
    val failingFake = FakeFactory(emptyList())
    val failure = MuxerException("create failed", RuntimeException("cause"))
    failingFake.createFailure = failure
    val failingFactory = AacPrimingMuxerFactory(failingFake, 36, "1.8.0", { AAC_ENCODER }) { _, _, _, _ -> }
    assertSame(failure, captured { failingFactory.create("/tmp/out.mp4") })
    assertEquals(listOf("/tmp/out.mp4"), failingFake.paths)

    // (d) supported mime types are the delegate's own instances.
    assertSame(fake.videoTypes, factory.getSupportedSampleMimeTypes(C.TRACK_TYPE_VIDEO))
    assertSame(fake.audioTypes, factory.getSupportedSampleMimeTypes(C.TRACK_TYPE_AUDIO))

    // (e) negative timestamps in the edit list follow the delegate, in both directions.
    fake.negativeTimestamps = true
    assertTrue(factory.supportsWritingNegativeTimestampsInEditList())
    fake.negativeTimestamps = false
    assertFalse(factory.supportsWritingNegativeTimestampsInEditList())
  }

  // ---- AP-J-28: onResolved --------------------------------------------------------------------------------------

  @Test fun ap_j_28_onResolvedReportsEveryAudioTrackOnce() {
    val rig = Rig(ids = listOf(0, 1, 2))
    rig.muxer.addTrack(videoFormat())
    assertTrue("a video addTrack does not resolve", rig.resolved.isEmpty())

    rig.muxer.addTrack(audioFormat())
    assertEquals(1, rig.resolved.size)
    assertEquals(AAC_ENCODER, rig.resolved[0].encoderName)
    assertEquals(48000, rig.resolved[0].sampleRate)
    assertEquals(2048, rig.resolved[0].primingSamples)
    assertEquals(DELAY_US, rig.resolved[0].delayUs)

    rig.muxer.addTrack(audioFormat())
    assertEquals("once per audio addTrack", 2, rig.resolved.size)
    assertEquals(AAC_ENCODER, rig.resolved[1].encoderName)
    assertEquals(DELAY_US, rig.resolved[1].delayUs)

    // A zero delay is reported too.
    val noCompensation = Rig(sdkInt = 29, ids = listOf(0, 1))
    noCompensation.muxer.addTrack(videoFormat())
    assertTrue(noCompensation.resolved.isEmpty())
    noCompensation.muxer.addTrack(audioFormat())
    assertEquals(1, noCompensation.resolved.size)
    assertEquals(48000, noCompensation.resolved[0].sampleRate)
    assertEquals(0, noCompensation.resolved[0].primingSamples)
    assertEquals(0L, noCompensation.resolved[0].delayUs)

    // An unknown encoder is reported with the name that was observed, and as zero.
    val unknown = Rig(ids = listOf(0)) { null }
    unknown.muxer.addTrack(audioFormat())
    assertEquals(1, unknown.resolved.size)
    assertNull(unknown.resolved[0].encoderName)
    assertEquals(0, unknown.resolved[0].primingSamples)
    assertEquals(0L, unknown.resolved[0].delayUs)
  }
}
