package expo.modules.nativeexport

import android.media.metrics.LogSessionId
import androidx.media3.common.Format
import androidx.media3.common.util.UnstableApi
import androidx.media3.transformer.Codec

// Remembers the name of the audio encoder Transformer really created, so AacPrimingMuxer can look up the priming
// delay without predicting the encoder (.omc/plans/android-aac-priming-spec.md §6.6). The encoder is created before
// the audio track is added, possibly on another thread, hence @Volatile.
@UnstableApi
internal class AudioEncoderNameRecorder(private val delegate: Codec.EncoderFactory, private val forceEncoding: Boolean = false) : Codec.EncoderFactory {
  @Volatile
  var audioEncoderName: String? = null
    private set

  override fun createForAudioEncoding(format: Format, logSessionId: LogSessionId?): Codec {
    val codec = delegate.createForAudioEncoding(format, logSessionId)
    audioEncoderName = codec.name
    return codec
  }

  override fun createForVideoEncoding(format: Format, logSessionId: LogSessionId?): Codec =
    delegate.createForVideoEncoding(format, logSessionId)

  override fun audioNeedsEncoding(): Boolean = forceEncoding || delegate.audioNeedsEncoding()

  override fun videoNeedsEncoding(): Boolean = forceEncoding || delegate.videoNeedsEncoding()
}
