import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { useEditorPlayback } from "../hooks/use-editor-playback";
import { createFrameTransport } from "../lib/editor-timing";
import { splitTimelineClip } from "../lib/timeline-seek";

// Just enough of React's hook semantics to run the real hook without a DOM: slots are kept
// between renders, and effects run after a render when their dependencies changed.
const runtime = vi.hoisted(() => {
  let slots: any[] = [];
  let index = 0;
  let effects: (() => void)[] = [];
  const changed = (prev: unknown[] | undefined, next: unknown[] | undefined) =>
    !prev || !next || next.length !== prev.length || next.some((v, i) => !Object.is(v, prev[i]));
  const useMemo = (create: () => unknown, deps: unknown[]) => {
    const i = index++;
    if (!slots[i] || changed(slots[i].deps, deps)) slots[i] = { deps, value: create() };
    return slots[i].value;
  };
  return {
    react: {
      useMemo,
      useCallback: (fn: unknown, deps: unknown[]) => useMemo(() => fn, deps),
      useRef: (initial: unknown) => useMemo(() => ({ current: initial }), []),
      useState: (initial: unknown) => {
        const i = index++;
        slots[i] ??= { value: initial };
        const slot = slots[i];
        return [slot.value, (next: any) => { slot.value = typeof next === "function" ? next(slot.value) : next; }];
      },
      useEffect: (effect: () => void | (() => void), deps?: unknown[]) => {
        const i = index++;
        if (slots[i] && !changed(slots[i].deps, deps)) return;
        const cleanup = slots[i]?.cleanup;
        slots[i] = { deps };
        effects.push(() => { cleanup?.(); slots[i].cleanup = effect(); });
      },
    },
    render<T>(hook: () => T): T {
      index = 0;
      effects = [];
      const result = hook();
      effects.forEach((run) => run());
      return result;
    },
    unmount() {
      slots.forEach((slot) => slot?.cleanup?.());
      slots = [];
    },
  };
});

vi.mock("react", () => runtime.react);
vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
vi.mock("expo-haptics", () => ({ impactAsync: vi.fn(), ImpactFeedbackStyle: {} }));
vi.mock("@/lib/editor-timing", () => import("../lib/editor-timing"));
vi.mock("@/lib/timeline-seek", () => import("../lib/timeline-seek"));
vi.mock("@/lib/timeline-slip", () => import("../lib/timeline-slip"));
vi.mock("@/lib/video-player-seek", () => import("../lib/video-player-seek"));

function clip(id: string, fields: Partial<TimelineClip>): TimelineClip {
  return {
    id, trackId: "v1", sourceUri: "video.mp4", trimStart: 0, trimEnd: 10, timelineOffset: 0,
    speed: 1, volume: 1, ...fields,
  } as TimelineClip;
}

const reversedThenForward = [
  clip("rev", { trimStart: 2, trimEnd: 8, isReversed: true }),
  clip("fwd", { trimStart: 8, trimEnd: 12, timelineOffset: 6 }),
];

function fakePlayer() {
  let time = 0;
  let readFailures = 0;
  let writeFailures = 0;
  return {
    get currentTime() {
      if (readFailures > 0) { readFailures--; throw new Error("unreadable"); }
      return time;
    },
    set currentTime(value: number) {
      if (writeFailures > 0) { writeFailures--; throw new Error("unseekable"); }
      time = value;
    },
    failNextRead() { readFailures = 1; },
    failNextWrite() { writeFailures = 1; },
    playing: false,
    status: "readyToPlay",
    duration: 12,
    addListener: () => ({ remove() {} }),
    play() {},
    pause() {},
  };
}

function mount(clips: TimelineClip[], isPlaying = false) {
  const player = fakePlayer();
  const transport = createFrameTransport();
  const setCurrentPlaybackTime = vi.fn();
  const trackList = (list: TimelineClip[]) =>
    [{ id: "v1", type: "video", clips: list, volume: 1, isMuted: false, isHidden: false, isSolo: false }] as unknown as TimelineTrack[];
  let tracks = trackList(clips);
  let playing = isPlaying;
  const render = () => runtime.render(() => useEditorPlayback({
    player: player as any, isPlaying: playing, transport, tracks, setCurrentPlaybackTime,
    project: { id: "p1", videoUri: "video.mp4", duration: 12 } as any,
  }));
  let api = render();
  return {
    player,
    get api() { return api; },
    setPlaying(next: boolean) { playing = next; player.playing = next; api = render(); },
    setClips(next: TimelineClip[]) { tracks = trackList(next); api = render(); },
    poll() {
      vi.advanceTimersByTime(100);
      api = render();
      return setCurrentPlaybackTime.mock.lastCall?.[0];
    },
  };
}

describe("useEditorPlayback with reversed clips", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { runtime.unmount(); vi.useRealTimers(); });

  it("starts a paused reversed first clip at trimEnd and plays it without skipping", () => {
    const editor = mount(reversedThenForward);
    expect(editor.player.currentTime).toBe(8);
    expect(editor.poll()).toBe(0);

    editor.setPlaying(true);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.poll()).toBe(0);
    expect(editor.api.activeVideoClipIdRef.current).toBe("rev");
  });

  it("starts at trimStart when mounted while playing", () => {
    const editor = mount(reversedThenForward, true);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.poll()).toBe(0);
  });

  it("seeks to the paused start when the clips arrive after mount", () => {
    const editor = mount([]);
    editor.setClips([clip("rev", { trimEnd: 8, isReversed: true })]);
    expect(editor.player.currentTime).toBe(8);
    expect(editor.poll()).toBe(0);
  });

  it("keeps the delayed rewind on the paused start", () => {
    const editor = mount(reversedThenForward);
    editor.player.currentTime = 0;
    editor.api.seekToStart({ delayedInit: true });
    expect(editor.player.currentTime).toBe(8);
  });

  it("does not let the delayed rewind override an explicit seek", () => {
    const editor = mount([clip("rev", { trimStart: 2, trimEnd: 8, isReversed: true })]);
    editor.api.seekToTimelineTime(2);
    expect(editor.player.currentTime).toBe(6);
    editor.api.seekToStart({ delayedInit: true });
    expect(editor.player.currentTime).toBe(6);
    expect(editor.poll()).toBe(2);
  });

  it("runs the delayed rewind again after the video changes", () => {
    const editor = mount([clip("rev", { trimStart: 2, trimEnd: 8, isReversed: true })]);
    editor.api.seekToTimelineTime(2);
    editor.setClips([clip("other", { sourceUri: "other.mp4", trimStart: 2, trimEnd: 8, isReversed: true })]);
    editor.api.seekToStart({ delayedInit: true });
    expect(editor.player.currentTime).toBe(8);
  });

  it.each([false, true])("keeps the playhead when a reversed clip is split (explicit seek: %s)", (sought) => {
    const editor = mount([clip("rev", { trimStart: 2, trimEnd: 8, isReversed: true })]);
    if (sought) editor.api.seekToTimelineTime(2);
    else editor.player.currentTime = 6;
    expect(editor.poll()).toBe(2);

    editor.setClips([
      clip("left", { trimStart: 6, trimEnd: 8, isReversed: true }),
      clip("right", { trimStart: 2, trimEnd: 6, timelineOffset: 2, isReversed: true }),
    ]);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.poll()).toBe(2);
    if (sought) {
      editor.api.seekToStart({ delayedInit: true });
      expect(editor.player.currentTime).toBe(6);
    }
  });

  function playingAtTimelineTwo(fields: Partial<TimelineClip>) {
    const editor = mount([clip("whole", { trimStart: 2, trimEnd: 8, ...fields })]);
    editor.setPlaying(true);
    editor.player.currentTime = 4;
    expect(editor.poll()).toBe(2);
    return editor;
  }

  const reversedPieces = [
    clip("left", { trimStart: 6, trimEnd: 8, isReversed: true }),
    clip("right", { trimStart: 2, trimEnd: 6, timelineOffset: 2, isReversed: true }),
  ];

  it("keeps the playhead when the playing reversed clip is split at it", () => {
    const editor = playingAtTimelineTwo({ isReversed: true });
    editor.setClips(reversedPieces);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  it("keeps the playhead when the playing forward clip is split at it", () => {
    const editor = playingAtTimelineTwo({});
    editor.setClips([
      clip("left", { trimStart: 2, trimEnd: 4 }),
      clip("right", { trimStart: 4, trimEnd: 8, timelineOffset: 2 }),
    ]);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(4);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  // [split point, clip playing at timeline 2 afterwards, its forward preview source]
  it.each([
    [1, "whole_R", 3],
    [4, "whole_L", 6],
  ] as const)("keeps the playhead when a playing reversed clip is split elsewhere (at %s)", (at, id, source) => {
    const editor = playingAtTimelineTwo({ isReversed: true });
    editor.setClips(splitTimelineClip(clip("whole", { trimStart: 2, trimEnd: 8, isReversed: true }), at)!);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(source);
    expect(editor.api.activeVideoClipIdRef.current).toBe(id);
    expect(editor.poll()).toBe(2);
  });

  it("picks the incoming clip when the cut is not exact in floating point", () => {
    const whole = clip("whole", { trimStart: 2, trimEnd: 8, isReversed: true });
    const editor = mount([whole]);
    editor.setPlaying(true);
    editor.player.currentTime = 4.3;
    const at = editor.poll()!;
    editor.setClips(splitTimelineClip(whole, at)!);
    expect(editor.poll()).toBe(at);
    expect(editor.player.currentTime).toBeCloseTo(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("whole_R");
    expect(editor.poll()).toBeCloseTo(at);
  });

  it("retries a rejected seek after a split during playback", () => {
    const editor = playingAtTimelineTwo({ isReversed: true });
    editor.setClips(reversedPieces);
    editor.player.failNextWrite();
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(4);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.poll()).toBe(2);
  });

  it("keeps the playhead when the first clip is trimmed", () => {
    const editor = mount([clip("rev", { trimStart: 2, trimEnd: 8, isReversed: true })]);
    editor.api.seekToTimelineTime(2);
    editor.setClips([clip("rev", { trimStart: 3, trimEnd: 8, isReversed: true })]);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.poll()).toBe(2);
  });

  function playingAtTimelineOne() {
    const editor = mount(reversedThenForward);
    editor.setPlaying(true);
    editor.player.currentTime = 3;
    expect(editor.poll()).toBe(1);
    return editor;
  }

  it.each(["failNextRead", "failNextWrite"] as const)("retries the pause conversion after %s", (fail) => {
    const editor = playingAtTimelineOne();
    editor.player[fail]();
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(3);

    expect(editor.poll()).toBe(1); // converts, reports nothing new
    expect(editor.player.currentTime).toBe(7);
    expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(7);
  });

  it("does not convert twice when playback resumes before the conversion succeeded", () => {
    const editor = playingAtTimelineOne();
    editor.player.failNextRead();
    editor.setPlaying(false);
    editor.setPlaying(true);
    expect(editor.player.currentTime).toBe(3);
    expect(editor.poll()).toBe(1);
  });

  function pausedAtTimelineOne() {
    const editor = mount(reversedThenForward);
    editor.player.currentTime = 7;
    expect(editor.poll()).toBe(1);
    return editor;
  }

  it("retries a rejected resume seek with the same target while the player moves on", () => {
    const editor = pausedAtTimelineOne();
    editor.player.failNextWrite();
    editor.setPlaying(true);
    expect(editor.player.currentTime).toBe(7);

    editor.player.currentTime = 7.1;
    expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(3);
    expect(editor.poll()).toBe(1);
  });

  it.each(["poll", "explicit seek"] as const)("resumes from the last %s position when the read fails", (source) => {
    const editor = mount(reversedThenForward);
    if (source === "poll") editor.player.currentTime = 7;
    else editor.api.seekToTimelineTime(1);
    if (source === "poll") expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(7);

    editor.player.failNextRead();
    editor.setPlaying(true);
    editor.player.currentTime = 7.1;
    expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(3);
    expect(editor.poll()).toBe(1);
  });

  it("pauses at the last playing position when the read fails", () => {
    const editor = playingAtTimelineOne();
    editor.player.failNextRead();
    editor.setPlaying(false);
    editor.player.currentTime = 3.1;
    expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(7);
    expect(editor.poll()).toBe(1);
  });

  it("forgets the cached target when the play state flips back before the retry", () => {
    const editor = pausedAtTimelineOne();
    editor.player.failNextWrite();
    editor.setPlaying(true);
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(7);

    editor.player.currentTime = 6;
    expect(editor.poll()).toBe(2); // the paused playhead moves; resume follows it
    editor.setPlaying(true);
    expect(editor.player.currentTime).toBe(4);
  });

  it("drops a cached target when the user seeks", () => {
    const editor = pausedAtTimelineOne();
    editor.player.failNextWrite();
    editor.setPlaying(true);
    editor.api.seekToTimelineTime(2);
    expect(editor.player.currentTime).toBe(4);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(4);
  });

  // Timeline 2 is in the reversed clip, 7 in the forward one.
  it.each([2, 7])("keeps the resume target when a seek to %s is rejected", (time) => {
    const editor = pausedAtTimelineOne();
    editor.player.failNextRead();
    editor.setPlaying(true);
    editor.player.currentTime = 7.1;
    editor.player.failNextWrite();
    editor.api.seekToTimelineTime(time);
    expect(editor.player.currentTime).toBe(7.1);
    expect(editor.api.activeVideoClipIdRef.current).toBe("rev");

    expect(editor.poll()).toBe(1); // converts, reports nothing new
    expect(editor.player.currentTime).toBe(3);
    expect(editor.poll()).toBe(1);
  });

  it("drops the pending conversion when the user seeks", () => {
    const editor = playingAtTimelineOne();
    editor.player.failNextRead();
    editor.setPlaying(false);
    editor.api.seekToTimelineTime(2);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(6);
  });

  it("keeps the playhead when paused right after a split, before the next poll", () => {
    const editor = playingAtTimelineTwo({ isReversed: true });
    editor.setClips(reversedPieces);
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.api.activeVideoClipIdRef.current).toBe("left");
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(6);
  });

  it("retries a rejected pause seek after a split with the same target", () => {
    const editor = playingAtTimelineTwo({ isReversed: true });
    editor.setClips(reversedPieces);
    editor.player.failNextWrite();
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(4);
    expect(editor.api.activeVideoClipIdRef.current).toBe("whole");

    editor.player.currentTime = 4.1;
    expect(editor.poll()).toBe(2); // converts, reports nothing new
    expect(editor.player.currentTime).toBe(6);
    expect(editor.api.activeVideoClipIdRef.current).toBe("left");
    expect(editor.poll()).toBe(2);
  });

  it("keeps the playhead when played right after a split, before the next poll", () => {
    const editor = mount([clip("whole", { trimStart: 2, trimEnd: 8, isReversed: true })]);
    editor.player.currentTime = 6;
    expect(editor.poll()).toBe(2);
    editor.setClips(reversedPieces);
    editor.setPlaying(true);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  it("seeks to the incoming clip on a reversed cut during playback", () => {
    const editor = mount(reversedPieces, true);
    editor.api.seekToTimelineTime(2);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  it.each(["poll", "explicit seek"] as const)(
    "resumes at the paused playhead when the player drifts past a cut after the last %s",
    (source) => {
      const editor = mount(reversedPieces);
      if (source === "poll") {
        editor.player.currentTime = 6;
        expect(editor.poll()).toBe(2);
      } else {
        editor.api.seekToTimelineTime(2);
      }
      expect(editor.player.currentTime).toBe(6);

      editor.player.currentTime = 6.03;
      editor.setPlaying(true);
      expect(editor.player.currentTime).toBe(2);
      expect(editor.api.activeVideoClipIdRef.current).toBe("right");
      expect(editor.poll()).toBe(2);
    },
  );

  // Playing at the end of the outgoing piece, with the jump to the incoming one rejected.
  function rejectedAtCut(clips = reversedPieces, outgoingEnd = 8) {
    const editor = mount(clips);
    editor.setPlaying(true);
    editor.player.currentTime = outgoingEnd;
    editor.player.failNextWrite();
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(outgoingEnd);
    expect(editor.api.activeVideoClipIdRef.current).toBe(clips[0].id);
    return editor;
  }

  it("retries a rejected jump across a cut without moving the playhead", () => {
    const editor = rejectedAtCut();
    editor.player.currentTime = 8.1;
    editor.player.failNextWrite();
    expect(editor.poll()).toBe(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("left");

    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  it("pauses at the playhead while a jump across a cut is pending", () => {
    const editor = rejectedAtCut();
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(6);
    expect(editor.api.activeVideoClipIdRef.current).toBe("left");
  });

  it("pauses at the playhead while a jump from a forward clip is pending", () => {
    const editor = rejectedAtCut([
      clip("a", { trimStart: 0, trimEnd: 2 }),
      clip("b", { trimStart: 5, trimEnd: 8, timelineOffset: 2 }),
    ], 2);
    editor.player.currentTime = 3;
    editor.setPlaying(false);
    expect(editor.player.currentTime).toBe(2);
    expect(editor.poll()).toBe(2);
  });

  it("drops a pending jump across a cut when the user seeks", () => {
    const editor = rejectedAtCut();
    editor.api.seekToTimelineTime(1);
    expect(editor.player.currentTime).toBe(7);
    expect(editor.poll()).toBe(1);
    expect(editor.player.currentTime).toBe(7);
  });

  // Timeline 2 after each edit of the outgoing piece; the stale target would be 6.
  it.each([
    ["isReversed", { isReversed: false }, 8],
    ["timelineOffset", { timelineOffset: 0.5 }, 6.5],
    ["speed", { speed: 0.5 }, 7],
    ["speedRamp", { speedRamp: { preset: "custom", points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 0.5 }] } }, 7],
  ] as [string, Partial<TimelineClip>, number][])(
    "recomputes a rejected pause seek after %s changes",
    (_field, fields, source) => {
      const editor = playingAtTimelineTwo({ isReversed: true });
      editor.setClips(reversedPieces);
      editor.player.failNextWrite();
      editor.setPlaying(false);
      expect(editor.player.currentTime).toBe(4);

      editor.setClips([{ ...reversedPieces[0], ...fields }, reversedPieces[1]]);
      expect(editor.player.currentTime).toBeCloseTo(source);
      expect(editor.api.activeVideoClipIdRef.current).toBe("left");
      expect(editor.poll()).toBeCloseTo(2);
    },
  );

  it("recomputes a rejected resume seek after the clip stops being reversed", () => {
    const editor = pausedAtTimelineOne();
    editor.player.failNextWrite();
    editor.setPlaying(true);
    editor.setClips([{ ...reversedThenForward[0], speed: 2, isReversed: false }, reversedThenForward[1]]);
    expect(editor.player.currentTime).toBe(4);
    expect(editor.api.activeVideoClipIdRef.current).toBe("rev");
    expect(editor.poll()).toBe(1);
  });

  it("aims a pending jump across a cut again after the incoming clip is moved", () => {
    const editor = rejectedAtCut();
    editor.setClips([reversedPieces[0], { ...reversedPieces[1], timelineOffset: 1.5 }]);
    expect(editor.poll()).toBe(2);
    expect(editor.player.currentTime).toBe(2.5);
    expect(editor.api.activeVideoClipIdRef.current).toBe("right");
    expect(editor.poll()).toBe(2);
  });

  it.each(["none", "failNextRead", "failNextWrite"] as const)(
    "resumes on a reversed cut at the incoming clip (failure: %s)",
    (fail) => {
      const editor = rejectedAtCut();
      editor.setPlaying(false);
      expect(editor.player.currentTime).toBe(6);
      expect(editor.poll()).toBe(2);

      if (fail !== "none") editor.player[fail]();
      editor.setPlaying(true);
      if (fail !== "none") expect(editor.poll()).toBe(2);
      expect(editor.player.currentTime).toBe(2);
      expect(editor.api.activeVideoClipIdRef.current).toBe("right");
      expect(editor.poll()).toBe(2);
    },
  );
});
