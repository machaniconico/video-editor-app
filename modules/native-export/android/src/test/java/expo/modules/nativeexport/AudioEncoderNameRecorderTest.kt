package expo.modules.nativeexport

import android.media.metrics.LogSessionId
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.transformer.Codec
import androidx.media3.transformer.ExportException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.reflect.Proxy

// AP-J-29: AudioEncoderNameRecorder remembers the name of the audio encoder that was really created.
// Source of truth: .omc/plans/android-aac-priming-spec.md (sections 4, 6.6 and 9.3).
@UnstableApi
class AudioEncoderNameRecorderTest {
  // A Codec stand-in; only getName() is ever asked for.
  private fun codec(name: String): Codec = Proxy.newProxyInstance(
    Codec::class.java.classLoader, arrayOf(Codec::class.java)
  ) { _, method, _ ->
    if (method.name == "getName") name else error("unexpected Codec call: ${method.name}")
  } as Codec

  // ExportException has only private constructors and its factories read android.os.SystemClock, which is not
  // mocked in JVM unit tests. An uninitialised instance is enough: the tests only compare identity.
  private fun exportException(): ExportException {
    val unsafeClass = Class.forName("sun.misc.Unsafe")
    val unsafe = unsafeClass.getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
    return unsafeClass.getMethod("allocateInstance", Class::class.java)
      .invoke(unsafe, ExportException::class.java) as ExportException
  }

  private fun captured(block: () -> Unit): Throwable? = try {
    block()
    null
  } catch (t: Throwable) {
    t
  }

  private fun audioFormat(): Format =
    Format.Builder().setSampleMimeType("audio/mp4a-latm").setSampleRate(48000).setChannelCount(2).build()

  private fun videoFormat(): Format =
    Format.Builder().setSampleMimeType("video/avc").setWidth(1080).setHeight(1920).build()

  private class FakeEncoderFactory : Codec.EncoderFactory {
    var audioCodec: Codec? = null
    var videoCodec: Codec? = null
    var audioFailure: Throwable? = null
    var videoFailure: Throwable? = null
    var audioNeeds = true
    var videoNeeds = true
    val audioFormats = mutableListOf<Format>()
    val videoFormats = mutableListOf<Format>()
    val audioSessions = mutableListOf<LogSessionId?>()
    val videoSessions = mutableListOf<LogSessionId?>()

    override fun createForAudioEncoding(format: Format, logSessionId: LogSessionId?): Codec {
      audioFormats.add(format)
      audioSessions.add(logSessionId)
      audioFailure?.let { throw it }
      return audioCodec!!
    }

    override fun createForVideoEncoding(format: Format, logSessionId: LogSessionId?): Codec {
      videoFormats.add(format)
      videoSessions.add(logSessionId)
      videoFailure?.let { throw it }
      return videoCodec!!
    }

    override fun audioNeedsEncoding(): Boolean = audioNeeds

    override fun videoNeedsEncoding(): Boolean = videoNeeds
  }

  @Test fun ap_j_29_recordsTheNameOfTheAudioEncoderThatWasCreated() {
    // (a) nothing created yet.
    val fake = FakeEncoderFactory()
    val recorder = AudioEncoderNameRecorder(fake)
    assertNull(recorder.audioEncoderName)

    // (b) audio creation: same arguments down, same Codec instance back, its name recorded.
    val format = audioFormat()
    val audioCodec = codec("c2.android.aac.encoder")
    fake.audioCodec = audioCodec
    assertSame(audioCodec, recorder.createForAudioEncoding(format, null))
    assertEquals(1, fake.audioFormats.size)
    assertSame(format, fake.audioFormats[0])
    assertNull(fake.audioSessions[0])
    assertEquals("c2.android.aac.encoder", recorder.audioEncoderName)

    // (c) video creation is delegated and never touches audioEncoderName.
    val fresh = AudioEncoderNameRecorder(fake)
    val videoCodec = codec("c2.qti.avc.encoder")
    fake.videoCodec = videoCodec
    val videoFormat = videoFormat()
    assertSame(videoCodec, fresh.createForVideoEncoding(videoFormat, null))
    assertSame(videoFormat, fake.videoFormats[0])
    assertNull(fake.videoSessions[0])
    assertNull("video creation must not set the audio name", fresh.audioEncoderName)
    assertSame(videoCodec, recorder.createForVideoEncoding(videoFormat, null))
    assertEquals("video creation keeps the recorded audio name", "c2.android.aac.encoder", recorder.audioEncoderName)

    // (d) the needs-encoding answers are the delegate's, for both values of both.
    for (audioNeeds in listOf(true, false)) {
      for (videoNeeds in listOf(true, false)) {
        fake.audioNeeds = audioNeeds
        fake.videoNeeds = videoNeeds
        assertEquals("audioNeedsEncoding with ($audioNeeds, $videoNeeds)", audioNeeds, recorder.audioNeedsEncoding())
        assertEquals("videoNeedsEncoding with ($audioNeeds, $videoNeeds)", videoNeeds, recorder.videoNeedsEncoding())
      }
    }

    // (e) a failing delegate: the same ExportException comes out and the name stays as it was.
    val failure = exportException()
    val beforeAnything = AudioEncoderNameRecorder(fake)
    fake.audioFailure = failure
    assertSame(failure, captured { beforeAnything.createForAudioEncoding(format, null) })
    assertNull(beforeAnything.audioEncoderName)
    assertSame(failure, captured { recorder.createForAudioEncoding(format, null) })
    assertEquals("a failed creation keeps the previous name", "c2.android.aac.encoder", recorder.audioEncoderName)
    fake.audioFailure = null
    fake.videoFailure = failure
    assertSame(failure, captured { recorder.createForVideoEncoding(videoFormat, null) })
    assertEquals("c2.android.aac.encoder", recorder.audioEncoderName)
    fake.videoFailure = null

    // (f) the last created audio encoder wins.
    val twice = AudioEncoderNameRecorder(fake)
    fake.audioCodec = codec("c2.android.aac.encoder")
    twice.createForAudioEncoding(format, null)
    assertEquals("c2.android.aac.encoder", twice.audioEncoderName)
    val second = codec("OMX.google.aac.encoder")
    fake.audioCodec = second
    assertSame(second, twice.createForAudioEncoding(format, null))
    assertEquals("OMX.google.aac.encoder", twice.audioEncoderName)
    assertTrue(fake.audioFormats.size >= 2)
  }
}
