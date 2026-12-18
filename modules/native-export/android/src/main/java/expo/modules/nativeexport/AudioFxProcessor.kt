package expo.modules.nativeexport

import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer

// The EQ state one run of contiguous same-EQ segments shares (SPEC 4.4). Only the run's first processor resets it.
internal class AudioFxRun {
  private var state: AudioFxMath.EqState? = null
  private var channels = -1

  fun state(channels: Int): AudioFxMath.EqState {
    val current = state
    if (current != null && this.channels == channels) return current
    return AudioFxMath.EqState(channels).also {
      state = it
      this.channels = channels
    }
  }

  fun reset() {
    state?.reset()
  }
}

// EQ, then fade and duck, then pan, on the output of [stereo(gain), resample(speed)]. The math is AudioFxMath.process.
//
// Media3 contract: configure() only stages the new format (onConfigure validates it); flush() promotes it to
// inputAudioFormat and calls onFlush. Input queued before that flush still belongs to the previous format, so the
// active encoding, channel count, rate and coefficients change only in onFlush.
@UnstableApi
internal class AudioFxProcessor(
  private val segment: Segment,
  private val run: AudioFxRun,
  private val startsRun: Boolean
) : BaseAudioProcessor() {
  private var biquads: List<AudioFxMath.Biquad?>? = null
  private var float = false
  private var channels = 0
  private var sampleRate = 0
  private var frames = 0L

  // The bytes of a frame split across queueInput calls (always fewer than one frame).
  private var carry = ByteArray(0)
  private var carrySize = 0

  override fun onConfigure(inputAudioFormat: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
    val encoding = inputAudioFormat.encoding
    if (encoding != C.ENCODING_PCM_16BIT && encoding != C.ENCODING_PCM_FLOAT) {
      throw AudioProcessor.UnhandledAudioFormatException(inputAudioFormat)
    }
    if (inputAudioFormat.sampleRate <= 0 || inputAudioFormat.channelCount <= 0 ||
        (segment.pan != null && inputAudioFormat.channelCount != 2)) {
      throw AudioProcessor.UnhandledAudioFormatException(inputAudioFormat)
    }
    return inputAudioFormat
  }

  override fun queueInput(inputBuffer: ByteBuffer) {
    if (!inputBuffer.hasRemaining() || channels <= 0) return
    val frameBytes = (if (float) 4 else 2) * channels
    val total = carrySize + inputBuffer.remaining()
    val whole = total / frameBytes * frameBytes
    if (whole == 0) {
      val size = inputBuffer.remaining()
      inputBuffer.get(carry, carrySize, size)
      carrySize += size
      return
    }
    val output = replaceOutputBuffer(whole)
    val state = run.state(channels)
    if (carrySize > 0) {
      // total >= frameBytes, so the input holds the rest of the carried frame.
      inputBuffer.get(carry, carrySize, frameBytes - carrySize)
      val frame = ByteBuffer.wrap(carry, 0, frameBytes).order(inputBuffer.order())
      frames += process(frame, output, state)
      carrySize = 0
    }
    frames += process(inputBuffer, output, state)
    val rest = inputBuffer.remaining()
    inputBuffer.get(carry, 0, rest)
    carrySize = rest
    output.flip()
  }

  private fun process(input: ByteBuffer, output: ByteBuffer, state: AudioFxMath.EqState): Int =
    AudioFxMath.process(input, output, float, channels, sampleRate, frames, segment.start, biquads, segment.fade, state, segment.duck, segment.pan)

  override fun onFlush() {
    // inputAudioFormat is now the format staged by the last configure().
    val format = inputAudioFormat
    float = format.encoding == C.ENCODING_PCM_FLOAT
    channels = maxOf(format.channelCount, 0)
    sampleRate = format.sampleRate
    biquads = if (format.sampleRate > 0) segment.eq?.let { AudioFxMath.biquads(it, format.sampleRate.toDouble()) } else null
    carry = ByteArray((if (float) 4 else 2) * channels)
    carrySize = 0
    frames = 0
    if (startsRun) run.reset()
  }

  override fun onReset() {
    frames = 0
    biquads = null
    channels = 0
    sampleRate = 0
    carry = ByteArray(0)
    carrySize = 0
    if (startsRun) run.reset()
  }
}
