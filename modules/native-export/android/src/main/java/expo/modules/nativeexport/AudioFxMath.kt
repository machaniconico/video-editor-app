package expo.modules.nativeexport

import java.nio.ByteBuffer
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import kotlin.math.sqrt

// audio.eq / audio.fade math (SPEC render-plan-v2-audio-fx sections 4 and 9.3) and the audio.duck gain
// (SPEC render-plan-v2-audio-duck sections 4.5, 4.6 and 8.3). Pure Kotlin and java.nio only,
// so the JVM unit tests cover it. AudioFxProcessor only connects it to Media3.
internal object AudioFxMath {
  val features: List<String> = listOf("audio.eq", "audio.fade")

  const val PAN_FEATURE = "audio.pan"

  fun panGains(pan: Double): DoubleArray? =
    if (pan in -1.0..1.0) doubleArrayOf(sqrt(1 - pan), sqrt(1 + pan)) else null

  const val DUCK_FEATURE = "audio.duck"
  const val MAX_DUCK_POINTS = 8192

  private const val MAX_FLOAT = 3.4028234663852886e38

  data class Biquad(val feed0: Double, val feed1: Double, val feed2: Double, val feedback1: Double, val feedback2: Double)

  // Transposed direct form II state (z1, z2) per band and channel, in double precision.
  class EqState(channels: Int) {
    internal val z = DoubleArray(maxOf(channels, 0) * BANDS * 2)
    fun reset() = z.fill(0.0)
  }

  private const val BANDS = 3

  private fun frequency(band: String): Double? = when (band) {
    "low" -> 200.0
    "mid" -> 1000.0
    "high" -> 6000.0
    else -> null
  }

  // [b0, b1, b2, a0, a1, a2] (SPEC 4.1). Null for an unknown band or a non-finite or non-positive rate or a non-finite gain.
  fun rawCoefficients(band: String, sampleRate: Double, db: Double): DoubleArray? {
    val frequency = frequency(band) ?: return null
    if (!sampleRate.isFinite() || sampleRate <= 0 || !db.isFinite()) return null
    val angle = 2 * Math.PI * minOf(frequency / sampleRate, 0.449)
    val cos = cos(angle)
    val sin = sin(angle)
    val a = Math.pow(10.0, db / 40)
    if (band == "mid") {
      val alpha = sin / 2
      return doubleArrayOf(1 + alpha * a, -2 * cos, 1 - alpha * a, 1 + alpha / a, -2 * cos, 1 - alpha / a)
    }
    val plus = a + 1
    val minus = a - 1
    val beta = sqrt(2 * a) * sin
    return if (band == "low") {
      doubleArrayOf(
        a * (plus - minus * cos + beta), 2 * a * (minus - plus * cos), a * (plus - minus * cos - beta),
        plus + minus * cos + beta, -2 * (minus + plus * cos), plus + minus * cos - beta
      )
    } else {
      doubleArrayOf(
        a * (plus + minus * cos + beta), -2 * a * (minus + plus * cos), a * (plus + minus * cos - beta),
        plus - minus * cos + beta, 2 * (minus - plus * cos), plus - minus * cos - beta
      )
    }
  }

  // Low, mid, high. A band at 0 dB is null and is skipped entirely.
  fun biquads(eq: AudioEq, sampleRate: Double): List<Biquad?> =
    listOf("low" to eq.lowDb, "mid" to eq.midDb, "high" to eq.highDb).map { (band, db) ->
      if (db == 0.0) null
      else rawCoefficients(band, sampleRate, db)?.let { c ->
        Biquad(c[0] / c[3], c[1] / c[3], c[2] / c[3], c[4] / c[3], c[5] / c[3])
      }
    }

  // One band, one sample (SPEC 4.2). The output is rounded to binary32 before the next band.
  private fun stage(input: Float, biquad: Biquad, z: DoubleArray, at: Int): Float {
    val x = if (input.isFinite()) input.toDouble() else 0.0
    val y = biquad.feed0 * x + z[at]
    z[at] = biquad.feed1 * x - biquad.feedback1 * y + z[at + 1]
    z[at + 1] = biquad.feed2 * x - biquad.feedback2 * y
    return y.coerceIn(-MAX_FLOAT, MAX_FLOAT).toFloat()
  }

  private fun equalizeSample(input: Float, channel: Int, biquads: List<Biquad?>, state: EqState): Float {
    var value = input
    for (band in 0 until BANDS) {
      val biquad = biquads.getOrNull(band) ?: continue
      value = stage(value, biquad, state.z, (channel * BANDS + band) * 2)
    }
    return value
  }

  fun equalize(samples: FloatArray, channel: Int, biquads: List<Biquad?>, state: EqState) {
    for (index in samples.indices) samples[index] = equalizeSample(samples[index], channel, biquads, state)
  }

  // SPEC 4.3.
  fun fadeGain(fade: AudioFade, time: Double): Double {
    val gIn = if (fade.inSec > 0) (time - fade.start) / fade.inSec else 1.0
    val gOut = if (fade.outSec > 0) (fade.end - time) / fade.outSec else 1.0
    val g = minOf(1.0, gIn, gOut)
    return if (g > 0) g else 0.0
  }

  // Duck SPEC 4.5: the polyline at `time`, held flat outside the points, clamped to [0, 1]. 1 for a non-finite time.
  fun duckGain(points: List<DuckPoint>, time: Double): Double {
    if (!time.isFinite() || points.isEmpty()) return 1.0
    val last = points.size - 1
    if (time <= points[0].t) return points[0].g.coerceIn(0.0, 1.0)
    if (time >= points[last].t) return points[last].g.coerceIn(0.0, 1.0)
    // The largest k with t_k <= time (points[0].t < time < points[last].t, so 0 <= k < last).
    var low = 0
    var high = last
    while (high - low > 1) {
      val middle = (low + high) ushr 1
      if (points[middle].t <= time) low = middle else high = middle
    }
    val a = points[low]
    val b = points[low + 1]
    val u = (time - a.t) / (b.t - a.t)
    val g = a.g + (b.g - a.g) * u
    return minOf(1.0, maxOf(0.0, g))
  }

  // Duck SPEC 8.3: a segment gets an AudioFxProcessor when it carries any audio effect.
  fun needsProcessor(segment: Segment): Boolean = segment.eq != null || segment.fade != null || segment.duck != null || segment.pan != null

  // SPEC 4.4. Primitive comparisons, so -0.0 equals 0.0.
  fun continuesRun(previous: Segment?, current: Segment): Boolean {
    val before = previous?.eq ?: return false
    val now = current.eq ?: return false
    return before.lowDb == now.lowDb && before.midDb == now.midDb && before.highDb == now.highDb &&
      previous.end == current.start
  }

  // SPEC 4.5.
  fun pcm16(value: Double): Short {
    if (!value.isFinite()) return 0
    val rounded = floor(value * 32768 + 0.5)
    return rounded.coerceIn(-32768.0, 32767.0).toInt().toShort()
  }

  // Interleaved 16 bit or float PCM: EQ, then fade and duck (one gain, fade * duck in double precision, duck SPEC 4.6),
  // written to `output`; 16 bit is quantized once, at the end. Frame n (counted from `firstFrame`) sits at
  // segmentStart + n / sampleRate. Consumes whole frames only and returns their count: a trailing partial frame
  // (fewer than channels * sample bytes) stays unread in `input` for the caller to carry into the next chunk.
  fun process(
    input: ByteBuffer, output: ByteBuffer, float: Boolean, channels: Int, sampleRate: Int,
    firstFrame: Long, segmentStart: Double, biquads: List<Biquad?>?, fade: AudioFade?, state: EqState,
    duck: AudioDuck? = null, pan: Double? = null
  ): Int {
    require(pan == null || channels == 2)
    val gains = pan?.let { requireNotNull(panGains(it)) }
    val bytesPerSample = if (float) 4 else 2
    val frames = input.remaining() / (bytesPerSample * channels)
    for (frame in 0 until frames) {
      val time = segmentStart + (firstFrame + frame).toDouble() / sampleRate
      val fadeGain = fade?.let { fadeGain(it, time) }
      val gain = when {
        duck == null -> fadeGain
        fadeGain == null -> duckGain(duck.points, time)
        else -> fadeGain * duckGain(duck.points, time)
      }
      for (channel in 0 until channels) {
        var value = if (float) input.getFloat() else (input.getShort().toDouble() / 32768).toFloat()
        if (biquads != null) value = equalizeSample(value, channel, biquads, state)
        if (gain != null) value = (value.toDouble() * gain).toFloat()
        if (gains != null) {
          val sample = if (value.isFinite()) value.toDouble() else 0.0
          value = (sample * gains[channel]).coerceIn(-MAX_FLOAT, MAX_FLOAT).toFloat() + 0f
        }
        if (float) output.putFloat(value) else output.putShort(pcm16(value.toDouble()))
      }
    }
    return frames
  }
}
