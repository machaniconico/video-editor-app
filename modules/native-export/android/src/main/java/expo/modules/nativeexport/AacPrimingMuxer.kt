package expo.modules.nativeexport

import androidx.media3.common.Format
import androidx.media3.common.Metadata
import androidx.media3.common.util.UnstableApi
import androidx.media3.muxer.BufferInfo
import androidx.media3.muxer.Muxer
import com.google.common.collect.ImmutableList
import java.nio.ByteBuffer

// Shifts the PTS of eligible AAC audio tracks down by the encoder priming delay before the real muxer sees them, so
// MediaMuxer (API 30+) writes an audio `elst` with media_time = primingSamples (.omc/plans/android-aac-priming-spec.md
// §6). Everything else, video included, goes through as the same instances. No try/catch: the delegate's exceptions
// must reach MuxerWrapper unchanged, or a cancellation turns into an error (F13).
@UnstableApi
internal class AacPrimingMuxer(
  private val delegate: Muxer,
  private val sdkInt: Int,
  private val media3Version: String?,
  private val audioEncoderName: () -> String?,
  private val onResolved: (encoderName: String?, sampleRate: Int, primingSamples: Int, delayUs: Long) -> Unit =
    { _, _, _, _ -> }
) : Muxer {
  private class AudioTrack(val delayUs: Long) {
    var decided = false
    var enabled = false
  }

  private val audioTracks = HashMap<Int, AudioTrack>()

  override fun addTrack(format: Format): Int {
    val trackId = delegate.addTrack(format)
    if (format.sampleMimeType?.startsWith("audio/") == true) {
      val encoderName = audioEncoderName()
      val samples = AacPrimingMath.primingSamples(
        encoderName, format.sampleMimeType, format.codecs, sdkInt, media3Version
      )
      val delayUs = AacPrimingMath.delayUs(samples, format.sampleRate)
      audioTracks[trackId] = AudioTrack(delayUs)
      onResolved(encoderName, format.sampleRate, samples, delayUs)
    }
    return trackId
  }

  override fun writeSampleData(trackId: Int, byteBuffer: ByteBuffer, bufferInfo: BufferInfo) {
    val track = audioTracks[trackId]
    if (track == null || track.delayUs == 0L || (bufferInfo.flags and AacPrimingMath.FLAG_CODEC_CONFIG) != 0) {
      delegate.writeSampleData(trackId, byteBuffer, bufferInfo)
      return
    }
    if (!track.decided) {
      track.decided = true
      // A negative first PTS means someone upstream already compensated: leave the whole track alone.
      track.enabled = bufferInfo.presentationTimeUs >= 0
    }
    if (!track.enabled) {
      delegate.writeSampleData(trackId, byteBuffer, bufferInfo)
      return
    }
    val shifted = BufferInfo(
      AacPrimingMath.shiftedTimeUs(bufferInfo.presentationTimeUs, track.delayUs),
      bufferInfo.size,
      bufferInfo.flags
    )
    delegate.writeSampleData(trackId, byteBuffer, shifted)
  }

  override fun addMetadataEntry(metadataEntry: Metadata.Entry) {
    delegate.addMetadataEntry(metadataEntry)
  }

  override fun close() {
    delegate.close()
  }
}

@UnstableApi
internal class AacPrimingMuxerFactory(
  private val delegate: Muxer.Factory,
  private val sdkInt: Int,
  private val media3Version: String?,
  private val audioEncoderName: () -> String?,
  private val onResolved: (encoderName: String?, sampleRate: Int, primingSamples: Int, delayUs: Long) -> Unit =
    { _, _, _, _ -> }
) : Muxer.Factory {
  override fun create(path: String): Muxer =
    AacPrimingMuxer(delegate.create(path), sdkInt, media3Version, audioEncoderName, onResolved)

  override fun getSupportedSampleMimeTypes(trackType: Int): ImmutableList<String> =
    delegate.getSupportedSampleMimeTypes(trackType)

  override fun supportsWritingNegativeTimestampsInEditList(): Boolean =
    delegate.supportsWritingNegativeTimestampsInEditList()
}
