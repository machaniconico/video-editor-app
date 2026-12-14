package expo.modules.nativeexport

// Pure helpers for the realtime preview session (SPEC realtime-gpu-preview-3a sections 7 and 9.1).
// The same shared vectors (test-vectors/preview-session-v1.json) check the JS reference and the Swift port.
internal object PreviewSessionMath {
  const val CANCELLED = "E_CANCELLED"

  // The only switch for Android preview features (SPEC 9.1). A feature is listed here only after its
  // real-device probe (SPEC 13.2, app/dv-preview.tsx) passed. No probe has passed yet, so every plan reports
  // `missing-features` and the editor keeps the expo-video + paused-frame path. `preview.speed`, `time.freeze`,
  // `audio.fade` and `overlay.sticker` must never be listed (SPEC 2.2).
  val PREVIEW_CAPABILITIES: List<String> = emptyList()

  // --- time (7.1) ---

  private fun frameUs(fps: Int): Long = (1_000_000 / maxOf(1, fps)).toLong()

  private fun maxUs(durationUs: Long, fps: Int): Long = maxOf(0L, durationUs - frameUs(fps))

  /** NaN, negative values, -inf and 0 give 0; +inf and anything past the last frame give the last frame; otherwise round. */
  fun clampTimeUs(timeSec: Double, durationUs: Long, fps: Int): Long {
    if (!(timeSec > 0)) return 0L
    val us = timeSec * 1e6
    val limit = maxUs(durationUs, fps)
    if (!(us < limit.toDouble())) return limit
    return Math.round(us)
  }

  fun isAtEnd(positionUs: Long, durationUs: Long, fps: Int): Boolean = positionUs >= maxUs(durationUs, fps)

  // --- phase reducer (7.2) ---

  data class Phase(val current: Int = 0, val building: Int? = null, val loaded: Int? = null)

  sealed class Action {
    data class Load(val generation: Int) : Action()
    data class BuildFinished(val generation: Int, val ok: Boolean, val code: String? = null) : Action()
    data class Command(val generation: Int) : Action()
    object Release : Action()
  }

  sealed class Output {
    data class StartBuild(val generation: Int) : Output()
    data class CancelBuild(val generation: Int) : Output()
    data class RejectLoad(val generation: Int, val code: String) : Output()
    object PausePlayer : Output()
    data class Commit(val generation: Int) : Output()
    data class DiscardBuilt(val generation: Int) : Output()
    data class DisposeLoaded(val generation: Int) : Output()
    object RunCommand : Output()
    object DropCommand : Output()
  }

  data class Reduction(val phase: Phase, val outputs: List<Output>)

  fun reducePhase(phase: Phase, action: Action): Reduction {
    val outputs = mutableListOf<Output>()
    var current = phase.current
    var building = phase.building
    var loaded = phase.loaded
    when (action) {
      is Action.Load -> {
        val g = action.generation
        if (g <= current) {
          outputs += Output.RejectLoad(g, CANCELLED)
        } else {
          building?.let { b ->
            outputs += Output.CancelBuild(b)
            outputs += Output.RejectLoad(b, CANCELLED)
          }
          if (loaded != null) outputs += Output.PausePlayer
          outputs += Output.StartBuild(g)
          current = g
          building = g
        }
      }
      is Action.BuildFinished -> {
        val g = action.generation
        if (action.ok) {
          if (g == building) {
            outputs += Output.Commit(g)
            loaded?.let { outputs += Output.DisposeLoaded(it) }
            building = null
            loaded = g
          } else {
            outputs += Output.DiscardBuilt(g)
          }
        } else if (g == building) {
          outputs += Output.RejectLoad(g, action.code ?: "")
          building = null
        }
      }
      is Action.Command -> outputs += if (action.generation == loaded) Output.RunCommand else Output.DropCommand
      Action.Release -> {
        building?.let { b ->
          outputs += Output.CancelBuild(b)
          outputs += Output.RejectLoad(b, CANCELLED)
        }
        loaded?.let { outputs += Output.DisposeLoaded(it) }
        building = null
        loaded = null
      }
    }
    return Reduction(Phase(current, building, loaded), outputs)
  }

  // --- seek queue (7.3) ---

  /** One seek runs at a time; the latest request wins. */
  class SeekQueue {
    var inFlight: Long? = null
      private set
    var pending: Long? = null
      private set

    /** Returns the value to start now, or null (a duplicate, or queued as pending). */
    fun request(t: Long): Long? {
      val flight = inFlight
      if (flight == null) {
        inFlight = t
        return t
      }
      if (t == flight && pending == null) return null
      pending = t
      return null
    }

    /** The running seek finished. Returns the pending value to start next, if any. */
    fun finished(): Long? {
      inFlight = pending
      pending = null
      return inFlight
    }

    fun reset() {
      inFlight = null
      pending = null
    }
  }
}
