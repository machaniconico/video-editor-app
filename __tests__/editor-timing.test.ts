import { describe, expect, it } from "vitest";

import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import {
  adjacentFrame,
  applyPreviewRate,
  clampSeekTime,
  createFrameTransport,
  displayFrame,
  EDITOR_FPS,
  formatTimecode,
  gateTimingByPreviewRate,
  MAX_GRID_FRAME,
  PREVIEW_RATE_REFUSED,
  resolveTiming,
  sourceToTimeline,
  timelineToSource,
  type PreviewSourceState,
  type TimingMap,
} from "../lib/editor-timing";

const URI = "file:///source.mp4";
const READY: PreviewSourceState = { ready: true, failed: false, duration: 12 };

const clip = (over: Partial<TimelineClip> = {}): TimelineClip => ({
  id: "c1", sourceUri: URI, name: "clip", duration: 12,
  trimStart: 2, trimEnd: 6, timelineOffset: 3, speed: 2, volume: 1,
  ...over,
});

const track = (clips: TimelineClip[], over: Partial<TimelineTrack> = {}): TimelineTrack => ({
  id: "v1", type: "video", label: "V1", clips, isMuted: false, isSolo: false, volume: 1, color: "#000",
  ...over,
});

function mapOf(over: Partial<TimelineClip> = {}, source = READY): TimingMap {
  const { map, reason } = resolveTiming([track([clip(over)])], URI, source);
  if (!map) throw new Error(reason ?? "unavailable");
  return map;
}

function fakePlayer(start: number, { report = (v: number) => v, applies = true } = {}) {
  let position = start;
  return {
    playing: false,
    pause() { this.playing = false; },
    get currentTime() { return position; },
    set currentTime(v: number) { if (applies) position = report(v); },
    /** Position change that did not come from the transport. */
    jump(v: number) { position = v; },
  };
}

/** expo-video on Android: seekTo(whole ms), position read back as a float. */
const androidReport = (v: number) => Math.fround(Math.fround(Math.trunc(v * 1000)) / 1000);

describe("timing mapping", () => {
  it("maps trim, speed and offset in both directions", () => {
    const map = mapOf();
    expect(map).toMatchObject({ end: 5, firstFrame: 90, lastFrame: 149 });
    expect(timelineToSource(map, 3.5)).toBe(3);
    expect(sourceToTimeline(map, 3)).toBe(3.5);
  });

  it("starts at frame zero for an untrimmed clip at the origin", () => {
    const map = mapOf({ timelineOffset: 0, trimStart: 0, trimEnd: 1, speed: 1 });
    expect(map.firstFrame).toBe(0);
    expect(map.lastFrame).toBe(29);
    expect(adjacentFrame(map, 0, -1)).toBeNull();
    expect(adjacentFrame(map, 0, 1)).toBe(1);
  });

  it("keeps uneven bounds inside the clip", () => {
    const map = mapOf({ timelineOffset: 0.01, trimStart: 0, trimEnd: 1.005, speed: 1 });
    expect(map).toMatchObject({ firstFrame: 1, lastFrame: 30 });
    expect(adjacentFrame(map, 0.01, -1)).toBeNull();
    expect(adjacentFrame(map, 0.01, 1)).toBe(1);
    expect(adjacentFrame(map, 1, 1)).toBeNull();
  });

  it("is not thrown off by floating point error in the offset", () => {
    expect(mapOf({ timelineOffset: 0.1 + 0.2 }).firstFrame).toBe(9);
  });

  it("ignores hidden video tracks and audio tracks", () => {
    const tracks = [
      track([clip({ id: "h" }), clip({ id: "h2" })], { id: "hidden", isHidden: true }),
      track([clip()]),
      track([clip({ id: "a" })], { id: "a1", type: "audio" }),
    ];
    expect(resolveTiming(tracks, URI, READY).map).not.toBeNull();
  });

  it("accepts a speed curve that never changes the speed", () => {
    const speedCurve = { name: "custom", points: [{ position: 0, speed: 1 }, { position: 1, speed: 1 }] };
    expect(resolveTiming([track([clip({ speedCurve })])], URI, READY).map).not.toBeNull();
  });

  it.each<[string, unknown]>([
    ["an empty object", {}],
    ["no points", { name: "x" }],
    ["null points", { name: "x", points: null }],
    ["non-array points", { name: "x", points: {} }],
    ["a null point", { name: "x", points: [null] }],
    ["a primitive point", { name: "x", points: [1] }],
    ["a string curve", "fast"],
  ])("treats a malformed persisted speed curve as unsupported without throwing: %s", (_name, speedCurve) => {
    const tracks = [track([clip({ speedCurve: speedCurve as never })])];
    expect(resolveTiming(tracks, URI, READY)).toEqual({ map: null, reason: "速度カーブは未対応です" });
  });

  it.each<[string, TimelineTrack[]]>([
    ["no video track", []],
    ["hidden video track", [track([clip()], { isHidden: true })]],
    ["empty first track", [track([]), track([clip()], { id: "v2" })]],
    ["two clips", [track([clip(), clip({ id: "c2" })])]],
    ["two visible tracks", [track([clip()]), track([clip({ id: "c2" })], { id: "v2" })]],
    ["another source", [track([clip({ sourceUri: "file:///other.mp4" })])]],
    ["reverse", [track([clip({ isReversed: true })])]],
    ["freeze at zero", [track([clip({ freezeFrameAt: 0 })])]],
    ["speed ramp", [track([clip({ speedCurve: { name: "x", points: [{ position: 0, speed: 1 }, { position: 1, speed: 2 }] } })])]],
    ["negative offset", [track([clip({ timelineOffset: -1 })])]],
    ["non-finite offset", [track([clip({ timelineOffset: NaN })])]],
    ["negative trim", [track([clip({ trimStart: -1 })])]],
    ["empty trim", [track([clip({ trimEnd: 2 })])]],
    ["non-finite trim", [track([clip({ trimEnd: Infinity })])]],
    ["zero speed", [track([clip({ speed: 0 })])]],
    ["shorter than a frame", [track([clip({ trimEnd: 2.05 })])]],
    ["trim past the media", [track([clip({ trimEnd: 13 })])]],
  ])("is unavailable with a reason: %s", (_name, tracks) => {
    const timing = resolveTiming(tracks, URI, READY);
    expect(timing.map).toBeNull();
    expect(timing.reason).toBeTruthy();
  });

  it.each<[string, string, PreviewSourceState]>([
    ["empty uri", "", READY],
    ["not loaded", URI, { ...READY, ready: false }],
    ["player error", URI, { ...READY, failed: true }],
    ["unknown duration", URI, { ...READY, duration: NaN }],
    ["zero duration", URI, { ...READY, duration: 0 }],
  ])("is unavailable for the source: %s", (_name, uri, source) => {
    expect(resolveTiming([track([clip({ sourceUri: uri })])], uri, source).map).toBeNull();
  });

  it.each<[string, Partial<TimelineClip>]>([
    ["offset 1e16", { timelineOffset: 1e16 }],
    ["speed 1e-18", { speed: 1e-18 }],
    ["speed underflowing to an infinite end", { speed: 1e-320 }],
    ["end just past the exact grid", { trimStart: 0, trimEnd: 4, timelineOffset: MAX_GRID_FRAME / EDITOR_FPS }],
  ])("is unavailable when grid frames are not exact: %s", (_name, over) => {
    const input = clip(over);
    const before = JSON.stringify(input);
    const timing = resolveTiming([track([input])], URI, READY);
    expect(timing.map).toBeNull();
    expect(timing.reason).toBe("クリップの時刻が大きすぎます");
    expect(JSON.stringify(input)).toBe(before);
  });

  it("keeps exact frame steps on a very long but representable clip (4 s at 1e-9x)", () => {
    const map = mapOf({ trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1e-9 });
    expect(map.lastFrame).toBe(119_999_999_999);
    expect(Number.isSafeInteger(map.lastFrame)).toBe(true);
    expect(adjacentFrame(map, map.lastFrame / EDITOR_FPS, -1)).toBe(map.lastFrame - 1);
    expect(adjacentFrame(map, (map.lastFrame - 1) / EDITOR_FPS, 1)).toBe(map.lastFrame);
    expect(adjacentFrame(map, map.lastFrame / EDITOR_FPS, 1)).toBeNull();
    expect(displayFrame(map, (map.lastFrame - 7) / EDITOR_FPS)).toBe(map.lastFrame - 7);
  });
});

/** Like Chrome's HTMLMediaElement: rates outside [1/16, 16] throw NotSupportedError. */
function chromeLikeVideo(rate = 1) {
  const writes: number[] = [];
  return {
    writes,
    get playbackRate() { return rate; },
    set playbackRate(v: number) {
      writes.push(v);
      if (!(v >= 0.0625 && v <= 16)) throw new Error("NotSupportedError");
      rate = v;
    },
  };
}

const WEB = { platform: "web" };

describe("preview playback rate (web)", () => {
  it("applies an accepted rate unchanged to every target", () => {
    const player = chromeLikeVideo();
    const video = chromeLikeVideo();
    expect(applyPreviewRate([player, video, null], 2, WEB)).toBe(true);
    expect(player.playbackRate).toBe(2);
    expect(video.playbackRate).toBe(2);
  });

  it("contains a refused rate (4 s at 0.0002x) and falls back to 1x", () => {
    const player = chromeLikeVideo(2);
    const video = chromeLikeVideo(2);
    expect(() => applyPreviewRate([player, video], 0.0002, WEB)).not.toThrow();
    expect(applyPreviewRate([player, video], 0.0002, WEB)).toBe(false);
    expect(player.playbackRate).toBe(1);
    expect(video.playbackRate).toBe(1);
  });

  it("never hands a rate ruled out up front to a target", () => {
    const player = chromeLikeVideo();
    expect(applyPreviewRate([player], 0.0002, { ...WEB, accepts: (r) => r >= 0.0625 })).toBe(false);
    expect(player.writes).toEqual([1]);
    expect(applyPreviewRate([player], 0.5, { ...WEB, accepts: () => { throw new Error("probe"); } })).toBe(false);
  });

  it("treats a silently clamped rate as refused, float32 storage as accepted", () => {
    let stored = 1;
    const clamping = { get playbackRate() { return stored; }, set playbackRate(v: number) { stored = Math.max(0.1, v); } };
    expect(applyPreviewRate([clamping], 0.01, WEB)).toBe(false);
    expect(stored).toBe(1);
    const float32 = { get playbackRate() { return stored; }, set playbackRate(v: number) { stored = Math.fround(v); } };
    expect(applyPreviewRate([float32], 0.0002, WEB)).toBe(true);
  });

  it("refuses non-positive and non-finite rates without throwing", () => {
    for (const rate of [0, -1, NaN, Infinity]) {
      const player = chromeLikeVideo(2);
      expect(applyPreviewRate([player], rate, WEB)).toBe(false);
      expect(player.playbackRate).toBe(1);
    }
  });

  it("leaves the clip itself untouched", () => {
    const input = clip({ speed: 0.0002, trimStart: 0, trimEnd: 4, timelineOffset: 0 });
    const before = JSON.stringify(input);
    applyPreviewRate([chromeLikeVideo()], input.speed, WEB);
    expect(JSON.stringify(input)).toBe(before);
    // The 20,000 s extent itself is still resolvable for the timeline.
    expect(resolveTiming([track([input])], URI, READY).map?.end).toBeCloseTo(20_000, 6);
  });
});

/**
 * expo-video on Android: the setter posts to the main queue, so the getter keeps returning the old
 * rate until the queue runs.
 */
function androidLikePlayer(rate = 1) {
  const writes: number[] = [];
  const queue: number[] = [];
  return {
    writes,
    get playbackRate() { return rate; },
    set playbackRate(v: number) { writes.push(v); queue.push(v); },
    runMainQueue() { for (const v of queue.splice(0)) rate = v; },
  };
}

describe("preview playback rate (native)", () => {
  it.each(["android", "ios"])("accepts 2x from an asynchronous setter and queues no rollback: %s", (platform) => {
    const player = androidLikePlayer();
    expect(applyPreviewRate([player], 2, { platform })).toBe(true);
    expect(player.playbackRate).toBe(1); // not applied yet, which is not a refusal
    expect(player.writes).toEqual([2]);
    player.runMainQueue();
    expect(player.playbackRate).toBe(2);
  });

  it("keeps stepping enabled at 00:00:03:00 for trim 2..6, offset 3, speed 2x", () => {
    const applied = applyPreviewRate([androidLikePlayer()], 2, { platform: "android" });
    const timing = gateTimingByPreviewRate(resolveTiming([track([clip()])], URI, READY), applied ? null : 2);
    expect(timing.reason).toBeNull();
    expect(formatTimecode(displayFrame(timing.map!, 3))).toBe("00:00:03:00");
    expect(adjacentFrame(timing.map!, 3, 1)).toBe(91);
  });

  it("still treats a throwing setter as a refusal", () => {
    const writes: number[] = [];
    const player = {
      get playbackRate() { return 1; },
      set playbackRate(v: number) {
        writes.push(v);
        if (v !== 1) throw new Error("unsupported");
      },
    };
    expect(applyPreviewRate([player], 2, { platform: "android" })).toBe(false);
    expect(writes).toEqual([2, 1]);
  });

  it("reports a synchronous web refusal for the same read-back that native ignores", () => {
    // A setter that silently keeps 1x: a real refusal on web.
    const stuck = () => ({ get playbackRate() { return 1; }, set playbackRate(_v: number) {} });
    expect(applyPreviewRate([stuck()], 2, { platform: "web" })).toBe(false);
    expect(applyPreviewRate([stuck()], 2, { platform: "android" })).toBe(true);
  });
});

describe("timing gated by the preview rate", () => {
  const timingAt = (speed: number) => resolveTiming([track([clip({ speed })])], URI, READY);

  it.each([0.0625, 0.25, 1, 2, 10, 16])("keeps the mapping inside the playable range: %sx", (speed) => {
    expect(gateTimingByPreviewRate(timingAt(speed), null).map).not.toBeNull();
  });

  it.each([0.0002, 0.06, 16.5, 100])("is unavailable outside the playable range: %sx", (speed) => {
    expect(gateTimingByPreviewRate(timingAt(speed), null)).toEqual({ map: null, reason: PREVIEW_RATE_REFUSED });
  });

  it("is unavailable only while the refused rate is the clip's rate", () => {
    expect(gateTimingByPreviewRate(timingAt(2), 2).reason).toBe(PREVIEW_RATE_REFUSED);
    expect(gateTimingByPreviewRate(timingAt(1), 2).map).not.toBeNull();
  });

  it("keeps the original reason when there is no mapping", () => {
    const timing = resolveTiming([], URI, READY);
    expect(gateTimingByPreviewRate(timing, 2)).toBe(timing);
  });
});

describe("frame grid", () => {
  it("formats HH:MM:SS:FF", () => {
    expect(formatTimecode(0)).toBe("00:00:00:00");
    expect(formatTimecode(90)).toBe("00:00:03:00");
    expect(formatTimecode((3600 + 61) * 30 + 29)).toBe("01:01:01:29");
  });

  it("is stable on frame boundaries and never shows the exclusive end", () => {
    const map = mapOf();
    expect(displayFrame(map, 3 + 2 / 30)).toBe(92);
    expect(displayFrame(map, 3 + 2 / 30 - 1e-9)).toBe(92);
    expect(displayFrame(map, 4.97)).toBe(149);
    expect(displayFrame(map, 5)).toBe(149);
    expect(displayFrame(map, 2)).toBe(90);
  });

  it("steps from between frames to the neighbouring grid lines", () => {
    const map = mapOf();
    expect(adjacentFrame(map, 3.04, -1)).toBe(91);
    expect(adjacentFrame(map, 3.04, 1)).toBe(92);
  });

  it("disables each direction at its bound and recovers from outside the clip", () => {
    const map = mapOf();
    expect(adjacentFrame(map, 3, -1)).toBeNull();
    expect(adjacentFrame(map, 4.97, 1)).toBeNull();
    expect(adjacentFrame(map, 2, 1)).toBe(90);
    expect(adjacentFrame(map, 2, -1)).toBeNull();
    expect(adjacentFrame(map, 6, -1)).toBe(149);
    expect(adjacentFrame(map, 6, 1)).toBeNull();
  });

  it("limits a continuous seek to the clip", () => {
    const map = mapOf();
    expect(clampSeekTime(map, 3.5)).toBe(3.5);
    expect(clampSeekTime(map, 0)).toBe(3);
    expect(clampSeekTime(map, 5)).toBe(149 / 30);
    expect(clampSeekTime(map, 99)).toBe(149 / 30);
  });
});

describe("frame transport", () => {
  const map = mapOf();

  it("accumulates rapid steps and pauses the player", () => {
    const player = fakePlayer(2);
    player.playing = true;
    const transport = createFrameTransport(() => 0);
    transport.step(player, map, 1);
    expect(transport.step(player, map, 1)).toBeCloseTo(3 + 2 / 30, 10);
    expect(player.currentTime).toBeCloseTo(2 + 4 / 30, 10);
    expect(player.playing).toBe(false);
  });

  it("accumulates steps before the player has applied any of them", () => {
    const player = fakePlayer(2, { applies: false });
    const transport = createFrameTransport(() => 0);
    transport.step(player, map, 1);
    transport.step(player, map, 1);
    expect(transport.observe(player, map)).toBeCloseTo(3 + 2 / 30, 10);
  });

  it("restores the reported position when a seek is never applied", () => {
    let time = 0;
    const player = fakePlayer(2, { applies: false });
    const transport = createFrameTransport(() => time);
    transport.step(player, map, 1);
    time = 5000;
    expect(transport.observe(player, map)).toBe(3);
    expect(transport.hasClaim()).toBe(false);
  });

  it("walks every frame both ways despite millisecond truncation", () => {
    const player = fakePlayer(2, { report: androidReport });
    const transport = createFrameTransport(() => 0);
    for (let frame = 91; frame <= 149; frame++) {
      transport.step(player, map, 1);
      expect(displayFrame(map, transport.observe(player, map)!)).toBe(frame);
    }
    expect(transport.step(player, map, 1)).toBeNull();
    for (let frame = 148; frame >= 90; frame--) {
      transport.step(player, map, -1);
      expect(displayFrame(map, transport.observe(player, map)!)).toBe(frame);
    }
    expect(transport.step(player, map, -1)).toBeNull();
  });

  it("does not let the previous frame acknowledge a step at very slow speed", () => {
    let time = 0;
    const slow = mapOf({ speed: 0.04 });
    const player = fakePlayer(2, { applies: false });
    const transport = createFrameTransport(() => time);
    transport.step(player, slow, 1);
    transport.observe(player, slow);
    time = 5000;
    expect(transport.observe(player, slow)).toBe(3);
  });

  it("keeps advancing paused frames when Android rounds the first step back to the start", () => {
    const longSource = mapOf(
      { trimStart: 65536, trimEnd: 65540, timelineOffset: 0, speed: 0.0625 },
      { ...READY, duration: 65540 },
    );
    let now = 0;
    const player = fakePlayer(65536, { report: androidReport });
    const transport = createFrameTransport(() => now);

    expect(transport.step(player, longSource, 1)).toBe(1 / 30);
    expect(player.currentTime).toBe(65536);
    now = 1100;
    expect(transport.observe(player, longSource)).toBe(1 / 30);

    expect(transport.step(player, longSource, 1)).toBe(2 / 30);
    now = 2200;
    expect(transport.observe(player, longSource)).toBe(2 / 30);

    player.jump(androidReport(65537));
    expect(transport.observe(player, longSource)).toBe(16);
    expect(transport.hasClaim()).toBe(false);
  });

  it("follows a position changed elsewhere after the seek landed", () => {
    const player = fakePlayer(2);
    const transport = createFrameTransport(() => 0);
    transport.step(player, map, 1);
    transport.observe(player, map);
    player.jump(2.08);
    expect(transport.observe(player, map)).toBeCloseTo(3.04, 10);
    expect(transport.step(player, map, 1)).toBeCloseTo(3 + 2 / 30, 10);
  });

  it("drops the held target when the mapping or player changes, or on cancel", () => {
    const player = fakePlayer(2, { applies: false });
    const transport = createFrameTransport(() => 0);
    transport.step(player, map, 1);
    const moved = mapOf({ timelineOffset: 4 });
    expect(transport.observe(player, moved)).toBe(4);
    expect(transport.hasClaim()).toBe(false);

    transport.step(player, map, 1);
    expect(transport.observe(fakePlayer(3), map)).toBe(3.5);

    transport.step(player, map, 1);
    transport.cancel();
    expect(transport.observe(player, map)).toBe(3);
  });

  it("records nothing when the seek setter throws, and recovers", () => {
    let position = 2;
    let rejects = true;
    const player = {
      playing: false,
      pause() {},
      get currentTime() { return position; },
      set currentTime(v: number) {
        if (rejects) throw new Error("InvalidStateError");
        position = v;
      },
    };
    const transport = createFrameTransport(() => 0);
    expect(transport.step(player, map, 1)).toBeNull();
    expect(transport.seek(player, map, 3.5)).toBeNull();
    expect(transport.hasClaim()).toBe(false);
    expect(transport.hasSought(player)).toBe(false);
    expect(transport.observe(player, map)).toBe(3);

    rejects = false;
    expect(transport.step(player, map, 1)).toBeCloseTo(3 + 1 / 30, 10);
    expect(position).toBeCloseTo(2 + 2 / 30, 10);
  });

  it.each<[string, () => number]>([
    ["NaN", () => NaN],
    ["Infinity", () => Infinity],
    ["a throwing getter", () => { throw new Error("released"); }],
  ])("neither reports nor seeks from an unreadable position: %s", (_name, broken) => {
    let read = broken;
    const writes: number[] = [];
    const player = {
      playing: false,
      pause() {},
      get currentTime() { return read(); },
      set currentTime(v: number) { writes.push(v); },
    };
    const transport = createFrameTransport(() => 0);
    expect(transport.observe(player, map)).toBeNull();
    expect(transport.step(player, map, 1)).toBeNull();
    expect(transport.seek(player, map, 3.5)).toBeNull();
    expect(writes).toEqual([]);
    expect(transport.hasClaim()).toBe(false);
    expect(transport.hasSought(player)).toBe(false);

    read = () => 2;
    expect(transport.step(player, map, 1)).toBeCloseTo(3 + 1 / 30, 10);
  });

  it("returns null without seeking when the playing getter throws, and recovers", () => {
    let released = true;
    const writes: number[] = [];
    const player = {
      get playing(): boolean {
        if (released) throw new Error("released");
        return false;
      },
      pause() {},
      get currentTime() { return 2; },
      set currentTime(v: number) { writes.push(v); },
    };
    const transport = createFrameTransport(() => 0);
    expect(transport.seek(player, map, 1)).toBeNull();
    expect(writes).toEqual([]);
    expect(transport.hasClaim()).toBe(false);
    expect(transport.hasSought(player)).toBe(false);

    released = false;
    expect(transport.seek(player, map, 3.5)).toBe(3.5);
    expect(writes).toEqual([3]);
  });

  it("seeks timeline time to source time and holds it only while paused", () => {
    const player = fakePlayer(2);
    const transport = createFrameTransport(() => 0);
    expect(transport.hasSought(player)).toBe(false);
    expect(transport.seek(player, map, 3.5)).toBe(3.5);
    expect(player.currentTime).toBe(3);
    expect(transport.hasClaim()).toBe(true);
    expect(transport.hasSought(player)).toBe(true);

    player.playing = true;
    transport.seek(player, map, 5);
    expect(player.currentTime).toBeCloseTo(timelineToSource(map, 149 / 30), 10);
    expect(transport.hasClaim()).toBe(false);
  });
});
