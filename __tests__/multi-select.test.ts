import { describe, expect, it, vi } from "vitest";
import { editorReducer, TRANSITION_PRESETS, type TimelineClip, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import * as clipAttributes from "../lib/clip-attributes";
import { flattenCompoundClips } from "../lib/compound-clips";
import { AUDIO_FINISHING_PRESETS, AUDIO_NOISE_REDUCTION_PROFILES, DEFAULT_AUDIO_EQ, matchAudioFinishingPreset } from "../lib/audio-pro";
import { DEFAULT_CLIP_BLUR } from "../lib/blur-fx";
import { DEFAULT_BATCH_TRANSITION_DURATION } from "../lib/batch-transitions";
import { DEFAULT_CHROMA_KEY, sanitizeChromaKey } from "../lib/chroma-key";
import { TRACK_COLOR_PALETTE } from "../lib/clip-meta";
import {
  applyTrackSelection, AUDIO_FADE_DURATION_STEPS, AUTO_DUCK_AMOUNT_STEPS, batchAdjustTrackSelectionVolume,
  batchClearTrackSelectionCrop, batchClearTrackSelectionKeyframes, batchClearTrackSelectionNotes,
  batchCycleTrackSelectionAudioFadeDuration, batchCycleTrackSelectionAutoDuckAmount, batchCycleTrackSelectionBlendMode, batchDeleteClips,
  batchCycleTrackSelectionAudioFinishingPreset, batchCycleTrackSelectionBlur, batchCycleTrackSelectionBlurIntensity,
  batchCycleTrackSelectionChromaKeyColor, batchCycleTrackSelectionNoiseReduction,
  batchCycleTrackSelectionTransitionDuration, batchCycleTrackSelectionTransitionType, TRANSITION_DURATION_STEPS,
  batchToggleTrackSelectionBlurTarget, batchToggleTrackSelectionChromaKey,
  batchResetTrackSelectionVolume, batchSetClipSpeed, batchSetClipVolume, batchShiftClips,
  CLIP_VOLUME_FINE_STEP, CLIP_VOLUME_COARSE_STEP, CLIP_VOLUME_MICRO_STEP, MIN_CLIP_VOLUME, MAX_CLIP_VOLUME,
  batchDuplicateClips, batchToggleClipsDisabled, batchToggleTrackSelectionDisabled,
  batchToggleTrackSelectionAudioFade, batchToggleTrackSelectionAutoDuck,
  batchToggleTrackSelectionDefaultTransition, batchToggleTrackSelectionFlip, batchToggleTrackSelectionStabilize,
  DEFAULT_BATCH_AUDIO_FADE_SEC,
  batchSetClipLabelColor, clearAllClipLabelColors, invertTrackSelection, selectAllEditableClips, selectClipsByLabelColor, selectLabeledClips,
  hasActiveAudioProcessing, hasActiveEffects, hasActiveKeyframes, selectClipsBySourceUri,
  clearAllClipAttributes, clearAllClipAudioProcessing,
  clearAllClipEffects, clearAllClipKeyframes, clearAllClipMasks, clearAllClipNotes,
  selectClipsWithAudioProcessing, selectClipsWithEffects, selectClipsWithNotes,
  hasActiveMasks, selectClipsWithKeyframes, selectClipsWithMasks, selectClipsWithTransitions, selectCompoundClips,
  clearAllClipTransforms, hasActiveTransform, selectClipsWithTransform,
  selectDisabledClips, selectEditableClipsOnTracks, selectMutedClips,
  pruneSelection, selectClipsBeforePlayhead, selectClipsFromPlayhead, selectClipsInTimeRange, selectTrackClips,
  selectSpeedModifiedClips, selectTrackClipsInTimeRange, toggleClipSelection,
} from "../lib/multi-select";
import { clipEndTime, CUT_EPSILON_SECONDS, splitTimelineClip } from "../lib/timeline-seek";

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: async () => null, setItem: async () => undefined },
}));

function clip(id: string, timelineOffset = 0, extra: Partial<TimelineClip> = {}): TimelineClip {
  return { id, name: id, sourceUri: "file://" + id, duration: 10, trimStart: 1, trimEnd: 5,
    timelineOffset, speed: 1, volume: 1, ...extra };
}

function row(type: TimelineTrack["type"], ...clips: TimelineClip[]): TimelineTrack {
  return { type, clips, id: type, label: type, color: "#fff", volume: 1, isMuted: false, isSolo: false };
}

const ids = (...values: string[]) => new Set(values);
const points = [{ position: 0, speed: 2 }, { position: 1, speed: 2 }];
const ramp = clip("a", 1, { speedRamp: { preset: "custom", points } });
const tracks = [row("video", ramp, clip("b", 3)), row("audio", clip("c", 2)), row("bgm", clip("d", 7))];

describe("selectLabeledClips", () => {
  const paletteColor = TRACK_COLOR_PALETTE[0].color;
  const locked = {
    ...row("video", clip("locked-clip", 0, { labelColor: paletteColor })),
    id: "locked",
    isLocked: true,
  };

  it("selects clips with palette and custom hex labels across unlocked tracks", () => {
    const rows = [
      row("video", clip("palette", 0, { labelColor: paletteColor })),
      row("audio", clip("custom", 0, { labelColor: "#012AbC" })),
      row("bgm", clip("bgm", 0, { labelColor: TRACK_COLOR_PALETTE[3].color }), clip("unlabeled")),
      locked,
    ];

    expect(selectLabeledClips(rows)).toEqual(new Map([
      ["video", ids("palette")],
      ["audio", ids("custom")],
      ["bgm", ids("bgm")],
    ]));
  });

  it("returns an empty map when editable clips have invalid, empty, or missing labels", () => {
    const rows = [
      row("video", clip("invalid", 0, { labelColor: "red" }), clip("empty", 0, { labelColor: "" })),
      row("audio", clip("unlabeled")),
      locked,
    ];

    expect(selectLabeledClips(rows)).toEqual(new Map());
  });
});

describe("clearAllClipLabelColors", () => {
  const labelColor = TRACK_COLOR_PALETTE[0].color;
  const unlabeled = clip("unlabeled");
  const invalid = clip("invalid", 4, { labelColor: "red" });
  const locked = {
    ...row("video", clip("locked-label", 0, { labelColor }), clip("locked-unlabeled", 4),
      clip("locked-invalid", 8, { labelColor: "red" })),
    id: "locked",
    isLocked: true,
  };

  it("clears valid labels across unlocked video and audio tracks and preserves other clip data", () => {
    const video = clip("video-label", 0, {
      note: "Keep this note",
      speed: 1.5,
      volume: 0.6,
      crop: { top: 2, right: 10, bottom: 3, left: 4 },
      keyframes: [{ id: "scale", time: 0, property: "scale", value: 100, easing: "linear" }],
      masks: [{ id: "mask", shape: "rectangle", inverted: false, feather: 0, x: 0, y: 0, width: 50, height: 50 }],
    });
    const audio = clip("audio-label", 0, { volume: 0.4, note: "Keep this too" });
    const labeledVideo = { ...video, labelColor };
    const labeledAudio = { ...audio, labelColor: "#012AbC" };
    const untouched = row("bgm");
    const rows = [row("video", labeledVideo, unlabeled, invalid), row("audio", labeledAudio), untouched];
    const result = clearAllClipLabelColors(rows);

    expect(result).toMatchObject({ clearedCount: 2, skippedLockedCount: 0 });
    expect(result.tracks).not.toBe(rows);
    expect(result.tracks[0].clips[0]).toStrictEqual(video);
    expect(result.tracks[0].clips[0]).not.toHaveProperty("labelColor");
    expect(result.tracks[0].clips[0].masks).toBe(video.masks);
    expect(result.tracks[1].clips[0]).toStrictEqual(audio);
    expect(result.tracks[0].clips[1]).toBe(unlabeled);
    expect(result.tracks[0].clips[2]).toBe(invalid);
    expect(result.tracks[2]).toBe(untouched);
    expect(labeledVideo.labelColor).toBe(labelColor);
    expect(labeledAudio.labelColor).toBe("#012AbC");
    expect(selectLabeledClips(result.tracks).size).toBe(0);
  });

  it("skips locked tracks and counts only valid labels on them", () => {
    const rows = [row("audio", clip("editable", 0, { labelColor })), locked];
    const result = clearAllClipLabelColors(rows);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks[1]).toBe(locked);
    expect(result.tracks[1].clips[0].labelColor).toBe(labelColor);
  });

  it.each([
    { rows: [row("video", unlabeled, invalid)], skippedLockedCount: 0 },
    { rows: [row("audio", unlabeled), locked], skippedLockedCount: 1 },
  ])("preserves the tracks array when no clips can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipLabelColors(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("selectClipsBySourceUri", () => {
  const sourceUri = "file://common.mp4";

  it("selects matching video and audio clips using trimmed source URIs", () => {
    const rows = [
      row("video", clip("a", 0, { sourceUri }), clip("b", 4, { sourceUri: `  ${sourceUri}\t` })),
      row("audio", clip("c", 0, { sourceUri })),
    ];

    expect(selectClipsBySourceUri(rows, `\t${sourceUri} \n`)).toEqual(new Map([
      ["video", ids("a", "b")],
      ["audio", ids("c")],
    ]));
  });

  it("omits locked tracks, compounds, and different or blank source URIs", () => {
    const compound = clip("group", 0, {
      sourceUri,
      compound: { label: "group", clips: [clip("child", 0, { sourceUri })] },
    });
    const rows = [
      { ...row("video", clip("locked", 0, { sourceUri })), isLocked: true },
      row("audio", compound, clip("different"), clip("empty", 0, { sourceUri: "" }),
        clip("blank", 0, { sourceUri: " \t" })),
      row("bgm", clip("match", 0, { sourceUri })),
    ];

    expect(selectClipsBySourceUri(rows, sourceUri)).toEqual(new Map([["bgm", ids("match")]]));
    expect(selectClipsBySourceUri(rows.slice(0, 2), sourceUri)).toEqual(new Map());
  });

  it.each(["", " \t\n"])("returns an empty map for a blank query %j", query => {
    const rows = [row("video", clip("empty", 0, { sourceUri: "" }), clip("blank", 0, { sourceUri: " " }))];

    expect(selectClipsBySourceUri(rows, query)).toEqual(new Map());
  });
});

describe("clip selection", () => {
  it("toggles on a copy, selects one track and prunes missing IDs", () => {
    const original = selectTrackClips(tracks, "video");
    expect(original).toEqual(ids("a", "b"));
    expect(selectTrackClips(tracks, "missing")).toEqual(ids());
    const next = toggleClipSelection(original, "a");
    expect(toggleClipSelection(next, "c")).toEqual(ids("b", "c"));
    expect(next).toEqual(ids("b"));
    expect(original).toEqual(ids("a", "b"));
    expect(pruneSelection(tracks, ids("b", "c", "gone"))).toEqual(ids("b", "c"));
    expect(pruneSelection([], original)).toEqual(ids());
  });

  it("uses visible half-open spans across tracks including ramps, trims and speed", () => {
    expect(selectClipsInTimeRange(tracks, 1, 2)).toEqual(ids("a"));
    expect(selectClipsInTimeRange(tracks, 3, 7)).toEqual(ids("b", "c"));
    expect(selectClipsInTimeRange(tracks, 2.9, 3.1)).toEqual(ids("a", "b", "c"));
    const short = row("video", clip("fast", 1, { speed: 4 }), clip("empty", 3, { trimEnd: 1 }));
    expect(selectClipsInTimeRange([short], 2, 4)).toEqual(ids());
  });

  it.each([[1, 1], [4, 2], [NaN, 3], [0, Infinity], [-Infinity, 1]])("rejects %s to %s", (a, b) => {
    expect(selectClipsInTimeRange(tracks, a, b)).toEqual(ids());
  });
});

describe("disabled clip selection", () => {
  const disabled = clip("shared", 0, { isDisabled: true });
  const locked = { ...row("video", disabled), id: "locked", isLocked: true };

  it("selects disabled clips across editable tracks, omitting enabled clips and locked tracks", () => {
    const rows = [
      row("video", disabled, clip("video-enabled")),
      row("audio", clip("audio-disabled", 0, { isDisabled: true }), clip("shared")),
      row("bgm", disabled, clip("bgm-enabled", 0, { isDisabled: false })),
      locked,
      { ...row("video"), id: "empty" },
    ];

    expect(selectDisabledClips(rows)).toEqual(new Map([
      ["video", ids("shared")], ["audio", ids("audio-disabled")], ["bgm", ids("shared")],
    ]));
  });

  it("returns an empty map without disabled clips", () => {
    expect(selectDisabledClips([row("video", clip("enabled")), row("audio")])).toEqual(new Map());
  });

  it("returns an empty map when every disabled clip is on a locked track", () => {
    expect(selectDisabledClips([locked, row("bgm", clip("shared"))])).toEqual(new Map());
  });

  it("re-enables just the selected disabled clips through the batch toggle", () => {
    const enabled = clip("shared");
    const rows = [row("video", disabled), row("audio", enabled), row("bgm", disabled), locked];
    const result = batchToggleTrackSelectionDisabled(rows, selectDisabledClips(rows));

    expect(result).toMatchObject({ count: 2, disabled: false });
    expect(result.tracks[0].clips[0]).not.toHaveProperty("isDisabled");
    expect(result.tracks[1]).toBe(rows[1]);
    expect(result.tracks[2].clips[0]).not.toHaveProperty("isDisabled");
    expect(result.tracks[3]).toBe(locked);
  });
});

describe("muted clip selection", () => {
  const muted = clip("shared", 0, { volume: 0 });
  const locked = { ...row("audio", clip("locked-muted", 0, { volume: 0 })), id: "locked", isLocked: true };

  it("selects muted clips across unlocked mixer tracks and omits audible clips", () => {
    const rows = [
      row("video", muted, clip("video-muted", 5, { volume: 0 }), clip("video-audible")),
      row("audio", clip("shared"), clip("audio-muted", 2, { volume: 0 })),
      { ...row("bgm", muted, clip("bgm-audible")), isMuted: true },
      locked,
    ];

    expect(selectMutedClips(rows)).toEqual(new Map([
      ["video", ids("shared", "video-muted")], ["audio", ids("audio-muted")], ["bgm", ids("shared")],
    ]));
  });

  it.each([-0.1, NaN, Infinity])("treats clip volume %s as muted", volume => {
    expect(selectMutedClips([row("audio", clip("muted", 0, { volume }))])).toEqual(
      new Map([["audio", ids("muted")]]),
    );
  });

  it("returns an empty map without muted clips", () => {
    expect(selectMutedClips([row("video", clip("audible")), row("audio")])).toEqual(new Map());
  });

  it("returns an empty map when every muted clip is on a locked track", () => {
    expect(selectMutedClips([locked, row("bgm", clip("audible"))])).toEqual(new Map());
  });
});

describe("selectClipsWithTransitions", () => {
  const fade = clip("fade", 0, { transition: { type: "fade", duration: 0.5 } });
  const dissolve = clip("dissolve", 4, { transition: { type: "dissolve", duration: 1 } });
  const wipe = clip("wipe", 0, { transition: { type: "wipe-left", duration: 0.5 } });
  const noTransition = clip("no-transition");
  const none = clip("none", 0, { transition: { type: "none", duration: 0.5 } });
  const locked = { ...row("video", fade), id: "locked", isLocked: true };

  it("selects active transitions across unlocked video tracks", () => {
    const rows = [
      row("video", fade, dissolve, noTransition, none),
      { ...row("video", wipe), id: "overlay" },
      row("audio", dissolve),
      row("bgm", wipe),
      locked,
    ];

    expect(selectClipsWithTransitions(rows)).toEqual(new Map([
      ["video", ids("fade", "dissolve")], ["overlay", ids("wipe")],
    ]));
  });

  it("returns an empty map when no unlocked video clip has an active transition", () => {
    expect(selectClipsWithTransitions([row("video", noTransition, none), row("audio", fade), locked]))
      .toEqual(new Map());
  });
});

describe("selectSpeedModifiedClips", () => {
  const locked = { ...row("video", clip("locked-fast", 0, { speed: 2 })), id: "locked", isLocked: true };

  it("selects speed changes, curves, ramps, reverse playback and freeze frames across video and audio tracks", () => {
    const rows = [
      row("video",
        clip("slow", 0, { speed: 0.5 }),
        clip("curve", 4, { speedCurve: { name: "custom", points } }),
        clip("frozen", 8, { freezeFrameAt: 0 }),
        clip("normal")),
      row("audio",
        clip("fast", 0, { speed: 2 }),
        clip("ramp", 4, { speedRamp: { preset: "custom", points } }),
        clip("reversed", 8, { isReversed: true }),
        clip("invalid-freeze", 12, { freezeFrameAt: NaN })),
      locked,
    ];

    expect(selectSpeedModifiedClips(rows)).toEqual(new Map([
      ["video", ids("slow", "curve", "frozen")],
      ["audio", ids("fast", "ramp", "reversed")],
    ]));
  });

  it("returns an empty map when all unlocked clips have standard speed and no valid freeze frame or reverse playback", () => {
    const rows = [
      row("video", clip("normal", 0, { isReversed: false }), clip("nan", 4, { freezeFrameAt: NaN })),
      row("audio", clip("infinity", 0, { freezeFrameAt: Infinity })),
      locked,
    ];

    expect(selectSpeedModifiedClips(rows)).toEqual(new Map());
  });
});

describe("selectClipsWithKeyframes", () => {
  const transformKeyframe = { id: "transform", time: 0, property: "scale", value: 100, easing: "linear" } as const;
  const volumeKeyframe = { time: 4, volume: 0.5, easing: "linear" } as const;
  const bounds = { x: 0, y: 0, width: 50, height: 50 };
  const mask = { id: "mask", shape: "rectangle", inverted: false, feather: 0, ...bounds } as const;
  const maskKeyframe = { id: "geometry", time: 1, ...bounds, rotation: 0, easing: "linear" } as const;
  const transform = clip("transform", 8, { keyframes: [transformKeyframe] });
  const locked = { ...row("video", transform), id: "locked", isLocked: true };

  it("selects transform, mask and volume keyframes across unlocked video and audio tracks", () => {
    const rows = [
      row("video", transform, clip("masked", 12, { masks: [{ ...mask, keyframes: [maskKeyframe] }] })),
      row("audio", clip("volume", 6, { volumeKeyframes: [volumeKeyframe] })),
      locked,
    ];

    expect(hasActiveKeyframes(transform)).toBe(true);
    expect(selectClipsWithKeyframes(rows)).toEqual(new Map([
      ["video", ids("transform", "masked")],
      ["audio", ids("volume")],
    ]));
  });

  it("excludes clips with no keyframes, invalid keyframe times or locked tracks", () => {
    const plain = clip("plain");
    const beyondTrim = clip("beyond-trim", 0, { speed: 2, volumeKeyframes: [volumeKeyframe] });
    const beforeStart = clip("before-start", 5, { keyframes: [{ ...transformKeyframe, time: -1 }] });
    const invalidMask = clip("invalid-mask", 6, { masks: [{ ...mask, keyframes: [{ ...maskKeyframe, time: NaN }] }] });

    for (const candidate of [plain, beyondTrim, beforeStart, invalidMask]) {
      expect(hasActiveKeyframes(candidate)).toBe(false);
    }
    expect(selectClipsWithKeyframes([
      row("video", plain, beforeStart, invalidMask), row("audio", beyondTrim), locked,
    ])).toEqual(new Map());
  });
});

describe("selectCompoundClips", () => {
  const compound = (id: string) => clip(id, 0, { compound: { label: id, clips: [clip(`${id}-child`)] } });
  const locked = { ...row("video", compound("locked-compound")), id: "locked", isLocked: true };

  it("selects only compound clips on unlocked tracks", () => {
    const rows = [
      row("video", compound("first"), clip("plain"), compound("second")),
      { ...row("video", compound("third")), id: "overlay", isLocked: false },
      row("audio", clip("plain-audio")),
      locked,
    ];

    expect(selectCompoundClips(rows)).toEqual(new Map([
      ["video", ids("first", "second")],
      ["overlay", ids("third")],
    ]));
  });

  it("returns an empty map when no compound clips exist", () => {
    expect(selectCompoundClips([row("video", clip("plain")), row("audio")])).toEqual(new Map());
  });

  it("returns an empty map when only locked tracks contain compound clips", () => {
    expect(selectCompoundClips([row("video", clip("plain")), locked])).toEqual(new Map());
  });
});

describe("hasActiveEffects", () => {
  it.each<[string, Partial<TimelineClip>, boolean]>([
    ["no effects", {}, false],
    ["enabled chroma key", { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true } }, true],
    ["disabled chroma key", { chromaKey: DEFAULT_CHROMA_KEY }, false],
    ["invalid chroma key color", { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true, keyColor: "invalid" } }, false],
    ["normal blend mode", { blendMode: "normal" }, false],
    ["multiply blend mode", { blendMode: "multiply" }, true],
    ["screen blend mode", { blendMode: "screen" }, true],
    ["enabled stabilization", { isStabilized: true }, true],
    ["disabled stabilization", { isStabilized: false }, false],
    ["positive gaussian blur", { blur: { ...DEFAULT_CLIP_BLUR, intensity: 1 } }, true],
    ["positive mosaic blur", { blur: { ...DEFAULT_CLIP_BLUR, mode: "mosaic", intensity: 1 } }, true],
    ["zero blur", { blur: { ...DEFAULT_CLIP_BLUR, intensity: 0 } }, false],
    ["negative blur", { blur: { ...DEFAULT_CLIP_BLUR, intensity: -1 } }, false],
    ["NaN blur", { blur: { ...DEFAULT_CLIP_BLUR, intensity: NaN } }, false],
    ["infinite blur", { blur: { ...DEFAULT_CLIP_BLUR, intensity: Infinity } }, false],
    ["invalid blur mode", { blur: { ...DEFAULT_CLIP_BLUR, mode: "invalid" as NonNullable<TimelineClip["blur"]>["mode"] } }, false],
  ])("identifies %s", (name, attributes, active) => {
    expect(hasActiveEffects(clip(name, 0, attributes))).toBe(active);
  });
});

describe("selectClipsWithEffects", () => {
  const audio = row("audio", clip("audio-effect", 0, { blendMode: "screen" }));
  const bgm = row("bgm", clip("bgm-effect", 0, { isStabilized: true }));
  const locked = { ...row("video", clip("locked-effect", 0, { blur: DEFAULT_CLIP_BLUR })), id: "locked", isLocked: true };

  it("selects effect clips across unlocked video tracks", () => {
    const rows = [
      row("video", clip("first", 0, { blendMode: "multiply" }), clip("plain"), clip("second", 0, { isStabilized: true })),
      { ...row("video", clip("third", 0, { blur: DEFAULT_CLIP_BLUR })), id: "overlay" },
      audio, bgm, locked,
    ];

    expect(selectClipsWithEffects(rows)).toEqual(new Map([
      ["video", ids("first", "second")],
      ["overlay", ids("third")],
    ]));
  });

  it("returns an empty map when no unlocked video clip has an effect", () => {
    expect(selectClipsWithEffects([row("video", clip("plain")), audio, bgm, locked])).toEqual(new Map());
  });
});

describe("clearAllClipEffects", () => {
  const chromaKey = { ...DEFAULT_CHROMA_KEY, enabled: true };
  const effects = {
    chromaKey, blendMode: "multiply", isStabilized: true, blur: DEFAULT_CLIP_BLUR,
  } as const;
  const affected = clip("affected", 0, effects);
  const inactive = clip("inactive", 0, {
    chromaKey: { ...chromaKey, enabled: false },
    blendMode: "normal", isStabilized: false, blur: { ...DEFAULT_CLIP_BLUR, intensity: 0 },
  });
  const locked = {
    ...row("video", affected, inactive, clip("locked-blur", 0, { blur: DEFAULT_CLIP_BLUR })),
    id: "locked", isLocked: true,
  };
  const audio = row("audio", affected);
  const bgm = { ...row("bgm", affected), isLocked: true };

  it("clears active effects across unlocked video tracks and preserves other clip data", () => {
    const original = clip("detailed", 2, {
      speed: 1.5, volume: 0.5, audioFadeIn: 0.25, note: "Review", labelColor: "#012AbC",
      transition: { type: "fade", duration: 0.5 },
      crop: { top: 2, right: 10, bottom: 3, left: 4 },
      keyframes: [{ id: "scale", time: 1, property: "scale", value: 120, easing: "linear" }],
      masks: [{ id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false }],
    });
    const detailed = { ...original, ...effects };
    const primary = row("video", detailed, inactive,
      clip("chroma-only", 0, { chromaKey }), clip("blend-only", 0, { blendMode: "screen" }));
    const overlay = {
      ...row("video", clip("stabilized-only", 0, { isStabilized: true }),
        clip("gaussian", 0, { blur: DEFAULT_CLIP_BLUR }),
        clip("mosaic", 0, { blur: { ...DEFAULT_CLIP_BLUR, mode: "mosaic" } })),
      id: "overlay",
    };
    const untouched = { ...row("video", inactive), id: "untouched" };
    const rows = [primary, overlay, untouched, locked, audio, bgm];
    const selection = selectClipsWithEffects(rows);
    const result = clearAllClipEffects(rows);

    expect(selection).toEqual(new Map([
      ["video", ids("detailed", "chroma-only", "blend-only")],
      ["overlay", ids("stabilized-only", "gaussian", "mosaic")],
    ]));
    expect(result).toMatchObject({ clearedCount: 6, skippedLockedCount: 2 });
    expect(result.tracks).not.toBe(rows);
    const [nextPrimary, nextOverlay, ...unchangedTracks] = result.tracks;
    expect(nextPrimary).not.toBe(primary);
    expect(nextOverlay).not.toBe(overlay);
    expect(nextPrimary.clips).toStrictEqual([original, inactive, clip("chroma-only"), clip("blend-only")]);
    expect(nextOverlay.clips).toStrictEqual([clip("stabilized-only"), clip("gaussian"), clip("mosaic")]);
    const [cleared, keptInactive] = nextPrimary.clips;
    expect(cleared).not.toBe(detailed);
    expect(cleared.masks).toBe(detailed.masks);
    expect(cleared.keyframes).toBe(detailed.keyframes);
    expect(detailed).toMatchObject(effects);
    expect(keptInactive).toBe(inactive);
    for (const [index, track] of unchangedTracks.entries()) expect(track).toBe(rows[index + 2]);
    expect(selectClipsWithEffects(result.tracks).size).toBe(0);
  });

  it.each([
    { rows: [row("video", inactive), audio, bgm], skippedLockedCount: 0 },
    { rows: [row("video", inactive), locked, audio, bgm], skippedLockedCount: 2 },
  ])("preserves the tracks array when nothing can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipEffects(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("selectClipsWithMasks", () => {
  const mask = { id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false } as const;
  const masked = clip("masked", 0, { masks: [mask] });
  const empty = clip("empty", 0, { masks: [] });
  const plain = clip("plain");
  const audio = row("audio", masked);
  const bgm = row("bgm", masked);
  const locked = { ...row("video", masked), id: "locked", isLocked: true };

  it("recognizes a nonempty mask array and excludes empty or absent masks", () => {
    expect(hasActiveMasks(masked)).toBe(true);
    expect(hasActiveMasks(empty)).toBe(false);
    expect(hasActiveMasks(plain)).toBe(false);
  });

  it("selects masked clips across unlocked video tracks", () => {
    const overlay = { ...row("video", { ...masked, id: "overlay-mask" }), id: "overlay" };
    expect(selectClipsWithMasks([row("video", masked, empty, plain), overlay, audio, bgm, locked])).toEqual(new Map([
      ["video", ids("masked")],
      ["overlay", ids("overlay-mask")],
    ]));
  });

  it("returns an empty map when no unlocked video clip has a mask", () => {
    expect(selectClipsWithMasks([row("video", empty, plain), audio, bgm, locked])).toEqual(new Map());
  });
});

describe("clearAllClipMasks", () => {
  const mask = { id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false } as const;
  const masks = [mask, { ...mask, id: "second-mask" }];
  const masked = clip("masked", 0, { masks });
  const plain = clip("plain");
  const empty = clip("empty", 0, { masks: [] });
  const audio = row("audio", masked);
  const lockedAudio = { ...audio, id: "locked-audio", isLocked: true };
  const lockedVideo = { ...row("video", masked, plain, empty), id: "locked-video", isLocked: true };

  it("clears masks across unlocked video tracks while preserving other clip data", () => {
    const detailed = clip("detailed", 1, {
      keyframes: [{ id: "scale", time: 1, property: "scale", value: 120, easing: "linear" }],
      crop: { top: 2, right: 10, bottom: 3, left: 4 },
      isFlippedH: true, isFlippedV: true, blendMode: "multiply",
      chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true },
      blur: { ...DEFAULT_CLIP_BLUR, intensity: 1 },
      note: "Review", labelColor: "#012AbC",
    });
    const maskedDetailed = { ...detailed, masks };
    const primary = row("video", maskedDetailed, plain, empty);
    const overlay = { ...row("video", masked), id: "overlay" };
    const untouched = { ...row("video", plain, empty), id: "untouched" };
    const rows = [primary, overlay, untouched, audio];

    const result = clearAllClipMasks(rows);

    expect(result).toMatchObject({ clearedCount: 2, skippedLockedCount: 0 });
    expect(result.tracks).not.toBe(rows);
    const [nextPrimary, nextOverlay, nextUntouched, nextAudio] = result.tracks;
    expect(nextPrimary).not.toBe(primary);
    expect(nextOverlay).not.toBe(overlay);
    const [cleared, keptPlain, keptEmpty] = nextPrimary.clips;
    expect(cleared).not.toBe(maskedDetailed);
    expect(cleared).toStrictEqual(detailed);
    expect(cleared.keyframes).toBe(detailed.keyframes);
    expect(maskedDetailed.masks).toBe(masks);
    expect(nextOverlay.clips[0]).toStrictEqual(clip("masked"));
    expect(keptPlain).toBe(plain);
    expect(keptEmpty).toBe(empty);
    expect(nextUntouched).toBe(untouched);
    expect(nextAudio).toBe(audio);
    expect(selectClipsWithMasks(result.tracks).size).toBe(0);
  });

  it("counts each masked clip on a locked video track once and ignores locked audio", () => {
    const result = clearAllClipMasks([row("video", masked), lockedVideo, lockedAudio]);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks[1]).toBe(lockedVideo);
    expect(result.tracks[2]).toBe(lockedAudio);
    expect(selectClipsWithMasks(result.tracks).size).toBe(0);
  });

  it.each([
    { rows: [row("video", plain, empty)], skippedLockedCount: 0 },
    { rows: [row("video", plain, empty), lockedVideo, lockedAudio], skippedLockedCount: 1 },
  ])("preserves the tracks array when nothing can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipMasks(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("selectClipsWithAudioProcessing", () => {
  const changedVolume = clip("volume", 0, { volume: 0.5 });
  const defaultVolume = clip("default");
  const flatEq = clip("flat-eq", 0, { audioEq: { lowDb: 0, midDb: 0, highDb: 0 } });
  const locked = { ...row("audio", changedVolume), id: "locked", isLocked: true };
  const adjustment = row("adjustment" as TimelineTrack["type"], changedVolume);

  it("selects each audio change across unlocked mixer tracks", () => {
    const rows = [
      row("video", changedVolume, clip("eq", 0, { audioEq: { lowDb: 0, midDb: -3, highDb: 0 } }), defaultVolume),
      row("audio", clip("duck", 0, { autoDuck: true }), clip("fade-in", 0, { audioFadeIn: 0.5 }), flatEq),
      row("bgm", clip("fade-out", 0, { audioFadeOut: 0.5 }),
        clip("keyframes", 0, { volumeKeyframes: [{ time: 1, volume: 0.5, easing: "linear" }] })),
      locked,
      adjustment,
    ];

    expect(selectClipsWithAudioProcessing(rows)).toEqual(new Map([
      ["video", ids("volume", "eq")],
      ["audio", ids("duck", "fade-in")],
      ["bgm", ids("fade-out", "keyframes")],
    ]));
  });

  it("returns an empty map when editable mixer clips use default audio settings", () => {
    expect(hasActiveAudioProcessing(defaultVolume)).toBe(false);
    expect(hasActiveAudioProcessing(flatEq)).toBe(false);
    expect(selectClipsWithAudioProcessing([row("video", defaultVolume, flatEq), locked, adjustment])).toEqual(new Map());
  });
});

describe("clearAllClipAudioProcessing", () => {
  const inactive = clip("defaults", 0, { audioEq: { lowDb: 0, midDb: 0, highDb: 0 } });
  const volume = clip("volume", 0, { volume: 0 });
  const duckAmount = clip("duck-amount", 0, { autoDuckAmount: 90 });
  const locked = { ...row("audio", volume, inactive, duckAmount), id: "locked", isLocked: true };
  const excluded = { ...row("adjustment" as TimelineTrack["type"], volume), isLocked: true };
  const untouched = { ...row("video", inactive), id: "untouched" };

  it("resets all audio fields across mixer track types while preserving other clip and track fields", () => {
    const nonAudioClip = clip("detailed", 2, {
      speed: 1.5, isFlippedH: true, crop: { top: 1, right: 0, bottom: 0, left: 0 },
      keyframes: [{ id: "scale", time: 1, property: "scale", value: 120, easing: "linear" }],
      transition: { type: "fade", duration: 0.5 }, blendMode: "multiply", blur: DEFAULT_CLIP_BLUR,
      masks: [{ id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false }],
      note: "Review", labelColor: "#012AbC",
    });
    const original = { ...nonAudioClip, isMuted: true };
    const audioFields = {
      volume: 0.5, volumeKeyframes: [{ time: 1, volume: 0.5, easing: "linear" as const }],
      audioFadeIn: 0.25, audioFadeOut: 0.5, audioEq: { lowDb: 2, midDb: 0, highDb: -2 },
      autoDuck: true, autoDuckAmount: 80,
    };
    const detailed = { ...original, ...audioFields };
    const video = { ...row("video", detailed, inactive), volume: 0.75, isMuted: true };
    const audio = row("audio", volume);
    const bgm = row("bgm", duckAmount);
    const excludedUnlocked = { ...excluded, isLocked: false };
    const rows = [video, audio, bgm, locked, excluded, excludedUnlocked, untouched];

    const result = clearAllClipAudioProcessing(rows);

    expect(result).toMatchObject({ clearedCount: 3, skippedLockedCount: 2 });
    expect(result.tracks).not.toBe(rows);
    expect(result.tracks[0]).toStrictEqual({ ...video, clips: [original, inactive] });
    expect(result.tracks[0].clips[0].masks).toBe(original.masks);
    expect(result.tracks[0].clips[1]).toBe(inactive);
    expect(result.tracks[1].clips).toStrictEqual([clip("volume")]);
    expect(result.tracks[2].clips).toStrictEqual([clip("duck-amount")]);
    expect(detailed).toMatchObject(audioFields);
    for (const [index, track] of result.tracks.entries()) {
      if (index < 3) expect(track).not.toBe(rows[index]);
      else expect(track).toBe(rows[index]);
    }
  });

  it.each([
    { rows: [untouched, excluded], skippedLockedCount: 0 },
    { rows: [locked], skippedLockedCount: 2 },
  ])("preserves the tracks array when nothing can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipAudioProcessing(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("clearAllClipAttributes", () => {
  const videoAttributes: Partial<TimelineClip> = {
    transition: { type: "fade", duration: 0.5 },
    keyframes: [{ id: "scale", time: 6, property: "scale", value: 120, easing: "linear" }],
    isFlippedH: true, isFlippedV: true, crop: { top: 1, right: 0, bottom: 0, left: 0 },
    chromaKey: DEFAULT_CHROMA_KEY, blendMode: "multiply", isStabilized: true, blur: DEFAULT_CLIP_BLUR,
    masks: [{
      id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false,
      keyframes: [{ id: "geometry", time: 6, x: 0, y: 0, width: 50, height: 50, rotation: 0, easing: "linear" }],
    }],
  };
  const speedAndAudioAttributes: Partial<TimelineClip> = {
    speed: 0.5, speedCurve: { name: "custom", points }, speedRamp: ramp.speedRamp,
    isReversed: true, freezeFrameAt: 0,
    volume: 0, volumeKeyframes: [{ time: 1, volume: 0.5, easing: "linear" }],
    audioFadeIn: 0.25, audioFadeOut: 0.5, audioEq: { lowDb: 2, midDb: 0, highDb: -2 },
    autoDuck: true, autoDuckAmount: 80,
  };
  const metadata = { labelColor: "#012AbC", note: "Review", isMuted: true, isDisabled: true };
  const unchanged = clip("unchanged", 6, metadata);
  const lockedVideo = {
    ...row("video", clip("locked", 0, { ...videoAttributes, ...speedAndAudioAttributes }), unchanged),
    id: "locked-video", isLocked: true,
  };
  const videoOnlyAudio = clip("video-only", 0, videoAttributes);
  const lockedAudio = { ...row("audio", videoOnlyAudio), id: "locked-audio", isLocked: true };

  it("resets every category on video clips and preserves metadata and unchanged references", () => {
    const original = clip("video", 2, metadata);
    const detailed = { ...original, ...videoAttributes, ...speedAndAudioAttributes };
    const video = row("video", detailed, unchanged);
    const untouched = row("bgm", unchanged);
    const rows = [video, lockedVideo, lockedAudio, untouched];

    const result = clearAllClipAttributes(rows);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks).not.toBe(rows);
    expect(result.tracks[0]).toStrictEqual({ ...video, clips: [original, unchanged] });
    expect(result.tracks[0].clips[1]).toBe(unchanged);
    expect(result.tracks[1]).toBe(lockedVideo);
    expect(result.tracks[2]).toBe(lockedAudio);
    expect(result.tracks[3]).toBe(untouched);
    expect(detailed).toMatchObject({ ...videoAttributes, ...speedAndAudioAttributes });
  });

  it("resets only speed and audio on audio and BGM tracks", () => {
    const audio = { ...clip("audio", 0, videoAttributes), ...metadata };
    const bgm = { ...clip("bgm", 0, videoAttributes), ...metadata };
    const result = clearAllClipAttributes([
      row("audio", { ...audio, ...speedAndAudioAttributes }, videoOnlyAudio),
      row("bgm", { ...bgm, speed: 0.5 }),
    ]);

    expect(result).toMatchObject({ clearedCount: 2, skippedLockedCount: 0 });
    expect(result.tracks[0].clips).toStrictEqual([audio, videoOnlyAudio]);
    expect(result.tracks[0].clips[1]).toBe(videoOnlyAudio);
    expect(result.tracks[1].clips).toStrictEqual([bgm]);
    expect(result.tracks[1].clips[0].keyframes).toBe(bgm.keyframes);
    expect(result.tracks[1].clips[0].masks).toBe(bgm.masks);
  });

  it.each([
    { rows: [row("video", unchanged), row("audio", videoOnlyAudio)], skippedLockedCount: 0 },
    { rows: [lockedVideo, lockedAudio], skippedLockedCount: 1 },
  ])("returns the original tracks when no clips can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipAttributes(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("selectClipsWithNotes", () => {
  const noted = clip("noted", 0, { note: "  Review this cut  " });
  const locked = { ...row("video", noted), id: "locked", isLocked: true };

  it("selects noted clips across unlocked track types", () => {
    const rows = [
      row("video", noted, clip("no-note")),
      row("audio", clip("audio-note", 0, { note: "Check levels" })),
      row("bgm", clip("bgm-note", 0, { note: "Fade out" })),
      row("adjustment" as TimelineTrack["type"], clip("adjustment-note", 0, { note: "Check color" })),
      locked,
    ];

    expect(selectClipsWithNotes(rows)).toEqual(new Map([
      ["video", ids("noted")],
      ["audio", ids("audio-note")],
      ["bgm", ids("bgm-note")],
      ["adjustment", ids("adjustment-note")],
    ]));
  });

  it("returns an empty map when editable clips have no usable notes", () => {
    const rows = [
      row("video", clip("no-note"), clip("whitespace", 0, { note: "  \t  " })),
      row("audio", clip("control-characters", 0, { note: "\u0000\u007f" })),
      locked,
    ];

    expect(selectClipsWithNotes(rows)).toEqual(new Map());
  });
});

describe("clearAllClipNotes", () => {
  const unnoted = clip("unnoted");
  const whitespace = clip("whitespace", 4, { note: "  \t  " });
  const locked = {
    ...row("audio", clip("locked-note", 0, { note: "  Keep this note  " }),
      unnoted, whitespace, clip("locked-control-characters", 8, { note: "\u0000\u007f" })),
    id: "locked",
    isLocked: true,
  };

  it("clears notes across unlocked video, audio, and BGM tracks and preserves other clip data", () => {
    const video = clip("video-note", 2, {
      labelColor: TRACK_COLOR_PALETTE[0].color,
      speed: 1.5,
      crop: { top: 2, right: 10, bottom: 3, left: 4 },
      keyframes: [{ id: "scale", time: 0, property: "scale", value: 100, easing: "linear" }],
    });
    const audio = clip("audio-note", 0, { volume: 0.4 });
    const bgm = clip("bgm-note", 3);
    const notedVideo = { ...video, note: "  Review this cut  " };
    const notedAudio = { ...audio, note: "Check levels" };
    const notedBgm = { ...bgm, note: "Fade out" };
    const untouched = { ...row("audio", unnoted), id: "untouched" };
    const rows = [row("video", notedVideo, unnoted, whitespace), row("audio", notedAudio), row("bgm", notedBgm), untouched];
    const result = clearAllClipNotes(rows);

    expect(result).toMatchObject({ clearedCount: 3, skippedLockedCount: 0 });
    expect(result.tracks).not.toBe(rows);
    expect(result.tracks[0].clips[0]).toStrictEqual(video);
    expect(result.tracks[0].clips[0]).not.toHaveProperty("note");
    expect(result.tracks[0].clips[0].keyframes).toBe(video.keyframes);
    expect(result.tracks[1].clips[0]).toStrictEqual(audio);
    expect(result.tracks[2].clips[0]).toStrictEqual(bgm);
    expect(result.tracks[0].clips[1]).toBe(unnoted);
    expect(result.tracks[0].clips[2]).toBe(whitespace);
    expect(result.tracks[3]).toBe(untouched);
    expect(notedVideo.note).toBe("  Review this cut  ");
    expect(notedAudio.note).toBe("Check levels");
    expect(notedBgm.note).toBe("Fade out");
    expect(selectClipsWithNotes(result.tracks).size).toBe(0);
  });

  it("skips locked tracks and counts only valid notes on them", () => {
    const result = clearAllClipNotes([row("video", clip("editable", 0, { note: "Review" })), locked]);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 1 });
    expect(result.tracks[1]).toBe(locked);
    expect(result.tracks[1].clips[0].note).toBe("  Keep this note  ");
    expect(selectClipsWithNotes(result.tracks).size).toBe(0);
  });

  it.each([
    { rows: [row("video", unnoted, whitespace)], skippedLockedCount: 0 },
    { rows: [row("video", unnoted), locked], skippedLockedCount: 1 },
  ])("preserves the tracks array when no notes can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipNotes(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("batchClearTrackSelectionNotes", () => {
  it("removes only selected notes across video, audio, and BGM tracks", () => {
    const unselected = clip("unselected", 0, { note: "Keep me" });
    const rows = [
      row("video", clip("a", 0, { note: "Review cut" }), unselected),
      row("audio", clip("b", 0, { note: "Check levels" })),
      row("bgm", clip("c", 0, { note: "Fade out" })),
    ];
    const selection = new Map([["video", ids("a")], ["audio", ids("b")], ["bgm", ids("c")]]);

    const result = batchClearTrackSelectionNotes(rows, selection);

    expect(result).toMatchObject({ clearedCount: 3, skippedLockedCount: 0, alreadyEmptyCount: 0 });
    expect(result.tracks.map(track => track.clips[0])).toStrictEqual([clip("a"), clip("b"), clip("c")]);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(rows.map(track => track.clips[0].note)).toEqual(["Review cut", "Check levels", "Fade out"]);
  });

  it("removes whitespace-only legacy notes and keeps selected empty clips by reference", () => {
    const missing = clip("missing");
    const undefinedNote = clip("undefined", 0, { note: undefined });
    const rows = [row("video", clip("legacy", 0, { note: " \t\n " }), missing, undefinedNote)];

    const result = batchClearTrackSelectionNotes(rows, new Map([["video", ids("legacy", "missing", "undefined")]]));

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 0, alreadyEmptyCount: 2 });
    expect(result.tracks[0].clips[0]).not.toHaveProperty("note");
    expect(result.tracks[0].clips[1]).toBe(missing);
    expect(result.tracks[0].clips[2]).toBe(undefinedNote);
  });

  it("skips and counts selected locked clips regardless of their note", () => {
    const locked = { ...row("audio", clip("locked", 0, { note: "Keep me" }), clip("empty")), isLocked: true };
    const rows = [row("video", clip("editable", 0, { note: "Clear me" })), locked];

    const result = batchClearTrackSelectionNotes(rows, new Map([["video", ids("editable")], ["audio", ids("locked", "empty")]]));

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 2, alreadyEmptyCount: 0 });
    expect(result.tracks[1]).toBe(locked);
  });

  it("preserves the tracks reference when nothing can be cleared", () => {
    const rows = [row("video", clip("empty")), { ...row("audio", clip("locked", 0, { note: "Keep me" })), isLocked: true }];

    const result = batchClearTrackSelectionNotes(rows, new Map([["video", ids("empty", "missing")], ["audio", ids("locked")]]));

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount: 1, alreadyEmptyCount: 1 });
    expect(result.tracks).toBe(rows);
  });
});

describe("clearAllClipKeyframes", () => {
  const transformFrame = { id: "scale", time: 1, property: "scale", value: 120, easing: "linear" } as const;
  const volumeFrame = { time: 2, volume: 0.5, easing: "linear" } as const;
  const geometry = { x: 10, y: 15, width: 40, height: 50, rotation: 20 };
  const mask = { id: "mask", shape: "ellipse", inverted: true, feather: 12, ...geometry } as const;
  const animatedMask = { ...mask, keyframes: [{ ...geometry, id: "geometry", time: 3, x: 20, easing: "linear" as const }] };
  const staticMask = { ...mask, id: "static", keyframes: [] };
  const plain = clip("plain");
  const empty = clip("empty", 0, { keyframes: [], volumeKeyframes: [], masks: [staticMask] });
  const locked = {
    ...row("audio",
      clip("locked-multiple", 0, { keyframes: [transformFrame], volumeKeyframes: [volumeFrame], masks: [animatedMask] }),
      clip("locked-mask-only", 4, { masks: [animatedMask] }),
      plain,
      empty,
    ),
    id: "locked",
    isLocked: true,
  };

  it("clears keyframes across unlocked video, audio and BGM tracks while preserving other clip data", () => {
    const video = clip("video", 0, {
      isFlippedH: true, isFlippedV: true, crop: { top: 2, right: 10, bottom: 3, left: 4 },
      masks: [mask, staticMask],
    });
    const audio = clip("audio", 0, { volume: 0.7 });
    const bgm = clip("bgm", 0, { volume: 0.4 });
    const untouched = { ...row("video", plain), id: "untouched" };
    const rows = [
      row("video", { ...video, keyframes: [transformFrame], masks: [animatedMask, staticMask] }, plain, empty),
      row("audio", { ...audio, volumeKeyframes: [volumeFrame] }),
      row("bgm", { ...bgm, volumeKeyframes: [volumeFrame] }),
      untouched,
    ];
    expect(selectClipsWithKeyframes(rows).size).toBe(3);

    const result = clearAllClipKeyframes(rows);

    expect(result).toMatchObject({ clearedCount: 3, skippedLockedCount: 0 });
    expect(result.tracks).not.toBe(rows);
    const [clearedVideo, keptPlain, keptEmpty] = result.tracks[0].clips;
    expect([clearedVideo, result.tracks[1].clips[0], result.tracks[2].clips[0]]).toStrictEqual([video, audio, bgm]);
    expect(clearedVideo.masks?.[1]).toBe(staticMask);
    expect(keptPlain).toBe(plain);
    expect(keptEmpty).toBe(empty);
    expect(result.tracks[3]).toBe(untouched);
    expect(selectClipsWithKeyframes(result.tracks).size).toBe(0);
    expect(selectClipsWithKeyframes(rows).size).toBe(3);
  });

  it("preserves the locked track and counts each clip with stored keyframes once", () => {
    const editable = clip("editable", 0, { keyframes: [{ ...transformFrame, time: 20 }] });
    const result = clearAllClipKeyframes([row("video", editable), locked]);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 2 });
    expect(result.tracks[0].clips[0]).toStrictEqual(clip("editable"));
    expect(result.tracks[1]).toBe(locked);
  });

  it.each([
    { rows: [row("video", plain, empty)], skippedLockedCount: 0 },
    { rows: [row("video", plain, empty), locked], skippedLockedCount: 2 },
  ])("preserves the tracks array when nothing can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipKeyframes(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("batchClearTrackSelectionKeyframes", () => {
  const transformFrame = { id: "scale", time: 1, property: "scale", value: 120, easing: "linear" } as const;
  const volumeFrame = { time: 2, volume: 0.5, easing: "linear" } as const;
  const geometry = { x: 10, y: 15, width: 40, height: 50, rotation: 20 };
  const mask = { id: "mask", shape: "ellipse", inverted: true, feather: 12, ...geometry } as const;
  const maskFrame = { id: "geometry", time: 3, ...geometry, x: 20, easing: "linear" } as const;

  it("clears transform, volume and mask keyframes across tracks and preserves other clip attributes", () => {
    const staticMask = { ...mask, id: "static", keyframes: [] };
    const animatedMask = { ...mask, keyframes: [maskFrame] };
    const video = clip("v", 0, {
      isFlippedH: true, isFlippedV: true, crop: { top: 2, right: 10, bottom: 3, left: 4 },
      labelColor: "#ff6600", note: "Keep this", transition: { type: "fade", duration: 0.4 },
      masks: [mask, staticMask],
    });
    const audio = clip("a", 0, { volume: 0.7, audioEq: DEFAULT_AUDIO_EQ, audioFadeIn: 0.2, audioFadeOut: 0.3 });
    const masked = clip("m", 0, { masks: [mask] });
    const unselected = clip("other", 0, { keyframes: [transformFrame] });
    const rows = [
      row("video", { ...video, keyframes: [transformFrame] }, { ...masked, masks: [animatedMask] }, unselected),
      row("audio", { ...audio, volumeKeyframes: [volumeFrame] }),
    ];
    const selection = new Map([["video", ids("v", "m")], ["audio", ids("a")]]);

    const result = batchClearTrackSelectionKeyframes(rows, selection);

    expect(result).toMatchObject({ clearedCount: 3, skippedLockedCount: 0, alreadyEmptyCount: 0 });
    const [clearedVideo, clearedMask, keptClip] = result.tracks[0].clips;
    const [clearedAudio] = result.tracks[1].clips;
    expect([clearedVideo, clearedMask, clearedAudio]).toStrictEqual([video, masked, audio]);
    expect(clearedVideo.masks).toBe(video.masks);
    expect(keptClip).toBe(unselected);
    expect(clearedMask.masks?.[0]).not.toBe(animatedMask);
    expect([rows[0].clips[0], rows[0].clips[1], rows[1].clips[0]].every(hasActiveKeyframes)).toBe(true);
    for (const cleared of [clearedVideo, clearedMask, clearedAudio]) expect(hasActiveKeyframes(cleared)).toBe(false);
  });

  it("clears off-trim and malformed entries while preserving masks that have no entries", () => {
    const staticMask = { ...mask, id: "static", keyframes: [] };
    const malformed = clip("malformed", 0, {
      keyframes: [null] as unknown as TimelineClip["keyframes"],
      volumeKeyframes: [{ ...volumeFrame, time: 20 }],
      masks: [null, { ...mask, keyframes: [{ ...maskFrame, time: NaN }] }, staticMask] as unknown as TimelineClip["masks"],
    });
    expect(hasActiveKeyframes(malformed)).toBe(false);

    const result = batchClearTrackSelectionKeyframes([row("video", malformed)], new Map([["video", ids("malformed")]]));

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 0, alreadyEmptyCount: 0 });
    const [cleared] = result.tracks[0].clips;
    expect(cleared).toStrictEqual({ ...clip("malformed"), masks: [null, mask, staticMask] });
    expect(cleared.masks?.[2]).toBe(staticMask);
  });

  it("skips all selected locked clips and counts editable clips with no entries", () => {
    const animated = clip("animated", 0, { keyframes: [transformFrame] });
    const plain = clip("plain");
    const locked = { ...row("audio", animated, plain, clip("unselected")), isLocked: true };
    const rows = [row("video", animated, plain), locked];

    const result = batchClearTrackSelectionKeyframes(rows, new Map([["video", ids("animated", "plain")], ["audio", ids("animated", "plain")]]));

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 2, alreadyEmptyCount: 1 });
    expect(result.tracks[0].clips[1]).toBe(plain);
    expect(result.tracks[1]).toBe(locked);
  });

  it("preserves original tracks and clips when fields are empty or undefined", () => {
    const empty = clip("empty", 0, { keyframes: [], volumeKeyframes: [], masks: [{ ...mask, keyframes: [] }] });
    const missing = clip("missing", 0, { keyframes: undefined, volumeKeyframes: undefined, masks: [mask] });
    const rows = [row("video", empty, missing)];

    const result = batchClearTrackSelectionKeyframes(rows, new Map([["video", ids("empty", "missing", "stale")]]));

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount: 0, alreadyEmptyCount: 2 });
    expect(result.tracks).toBe(rows);
    expect(result.tracks[0].clips[0]).toBe(empty);
    expect(result.tracks[0].clips[1]).toBe(missing);
  });
});

describe("batchClearTrackSelectionCrop", () => {
  const zeroCrop = { top: 0, right: 0, bottom: 0, left: 0 };
  const crop = { ...zeroCrop, right: 10 };

  it("clears crop across video tracks and preserves all other attributes", () => {
    const video = clip("first", 0, {
      keyframes: [{ id: "scale", time: 1, property: "scale", value: 120, easing: "linear" }],
      volumeKeyframes: [{ time: 2, volume: 0.5, easing: "linear" }],
      isFlippedH: true, isFlippedV: true,
      masks: [{ id: "mask", shape: "ellipse", inverted: true, feather: 12,
        x: 10, y: 15, width: 40, height: 50, rotation: 20 }],
      blendMode: "screen", volume: 0.7, note: "Keep this", labelColor: "#ff6600",
    });
    const second = clip("second", 0, { isFlippedV: true });
    const unselected = clip("unselected", 0, { crop });
    const rows = [
      row("video", { ...video, crop }, unselected),
      { ...row("video", { ...second, crop: { ...zeroCrop, left: -3 } }), id: "overlay" },
    ];

    const result = batchClearTrackSelectionCrop(rows, new Map([["video", ids("first")], ["overlay", ids("second")]]));

    expect(result).toMatchObject({ clearedCount: 2, skippedLockedCount: 0, skippedUnsupportedCount: 0, alreadyEmptyCount: 0 });
    expect(result.tracks[0].clips[0]).toStrictEqual(video);
    expect(result.tracks[0].clips[0].keyframes).toBe(video.keyframes);
    expect(result.tracks[0].clips[0].masks).toBe(video.masks);
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(result.tracks[1].clips[0]).toStrictEqual(second);
    expect(rows[0].clips[0].crop).toBe(crop);
  });

  it("preserves track and clip references for zero, missing, and invalid crops", () => {
    const zero = clip("zero", 0, { crop: zeroCrop });
    const missing = clip("missing");
    const invalid = clip("invalid", 0, { crop: { ...zeroCrop, top: NaN, right: Infinity } });
    const rows = [row("video", zero, missing, invalid)];

    const result = batchClearTrackSelectionCrop(rows, new Map([["video", ids("zero", "missing", "invalid", "stale")]]));

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount: 0, skippedUnsupportedCount: 0, alreadyEmptyCount: 3 });
    expect(result.tracks).toBe(rows);
    expect(result.tracks[0].clips[0]).toBe(zero);
    expect(result.tracks[0].clips[1]).toBe(missing);
    expect(result.tracks[0].clips[2]).toBe(invalid);
  });

  it("counts locked clips before unsupported clips in mixed selections", () => {
    const cropped = clip("cropped", 0, { crop });
    const empty = clip("empty");
    const rows = [
      row("video", cropped, empty),
      { ...row("video", cropped), id: "locked-video", isLocked: true },
      row("audio", cropped),
      { ...row("audio", cropped), id: "locked-audio", isLocked: true },
    ];
    const selection = new Map(rows.map(track => [track.id, ids("cropped", "empty")]));

    const result = batchClearTrackSelectionCrop(rows, selection);

    expect(result).toMatchObject({ clearedCount: 1, skippedLockedCount: 2, skippedUnsupportedCount: 1, alreadyEmptyCount: 1 });
    expect(result.tracks[0].clips[1]).toBe(empty);
    for (const index of [1, 2, 3]) expect(result.tracks[index]).toBe(rows[index]);

    selection.set("video", ids("empty"));
    const unchanged = batchClearTrackSelectionCrop(rows, selection);
    expect(unchanged).toMatchObject({ clearedCount: 0, skippedLockedCount: 2, skippedUnsupportedCount: 1, alreadyEmptyCount: 1 });
    expect(unchanged.tracks).toBe(rows);
  });
});

describe("selectClipsWithTransform", () => {
  const zeroCrop = { top: 0, right: 0, bottom: 0, left: 0 };
  const horizontal = clip("horizontal", 0, { isFlippedH: true });
  const vertical = clip("vertical", 0, { isFlippedV: true });
  const cropped = clip("cropped", 0, { crop: { ...zeroCrop, right: 10 } });
  const animated = clip("animated", 0, {
    keyframes: [{ id: "scale", time: 0, property: "scale", value: 120, easing: "linear" }],
  });
  const inactive = [clip("plain"), clip("zero-crop", 0, { crop: zeroCrop }), clip("empty-keyframes", 0, { keyframes: [] })];
  const excludedTracks = [
    row("audio", horizontal),
    row("bgm", vertical),
    { ...row("video", cropped), id: "locked", isLocked: true },
  ];

  it("recognizes both flip axes, nonzero crops and transform keyframes", () => {
    for (const candidate of [horizontal, vertical, cropped, animated]) {
      expect(hasActiveTransform(candidate)).toBe(true);
    }
    for (const candidate of inactive) {
      expect(hasActiveTransform(candidate)).toBe(false);
    }
  });

  it("selects clips with active transforms across unlocked video tracks", () => {
    expect(selectClipsWithTransform([
      row("video", horizontal, vertical, ...inactive),
      { ...row("video", cropped, animated), id: "overlay" },
      ...excludedTracks,
    ])).toEqual(new Map([
      ["video", ids("horizontal", "vertical")],
      ["overlay", ids("cropped", "animated")],
    ]));
  });

  it("returns an empty map when unlocked video clips have no active transform", () => {
    expect(selectClipsWithTransform([row("video", ...inactive), ...excludedTracks])).toEqual(new Map());
  });
});

describe("clearAllClipTransforms", () => {
  const crop = { top: 1, right: 2, bottom: 3, left: 4 };
  const cropped = clip("cropped", 0, { crop });
  const inactive = clip("inactive", 0, { isFlippedH: false, keyframes: [], crop: { top: 0, right: 0, bottom: 0, left: 0 } });
  const locked = { ...row("video", cropped, inactive, clip("locked-flip", 0, { isFlippedV: true })), id: "locked", isLocked: true };
  const audio = { ...row("audio", cropped), isLocked: true };
  const text = row("text" as TimelineTrack["type"], cropped);
  const untouched = { ...row("video", inactive), id: "untouched" };

  it("clears every active transform on unlocked video tracks and preserves other fields", () => {
    const original = clip("detailed", 2, {
      speed: 1.5, volume: 0.5, audioFadeIn: 0.25, note: "Review", labelColor: "#012AbC",
      transition: { type: "fade", duration: 0.5 }, blendMode: "multiply", blur: DEFAULT_CLIP_BLUR,
      masks: [{ id: "mask", shape: "rectangle", x: 0, y: 0, width: 50, height: 50, feather: 0, inverted: false }],
      volumeKeyframes: [{ time: 1, volume: 0.5, easing: "linear" }],
    });
    const transform: Partial<TimelineClip> = {
      crop, isFlippedH: true, isFlippedV: true,
      keyframes: [{ id: "scale", time: 1, property: "scale", value: 120, easing: "linear" }],
    };
    const detailed = { ...original, ...transform };
    const primary = row("video", detailed, inactive);
    const overlay = { ...row("video", cropped), id: "overlay" };
    const rows = [primary, overlay, locked, audio, text, untouched];

    const result = clearAllClipTransforms(rows);

    expect(result).toMatchObject({ clearedCount: 2, skippedLockedCount: 2 });
    expect(result.tracks).not.toBe(rows);
    const [nextPrimary, nextOverlay, ...unchangedTracks] = result.tracks;
    expect(nextPrimary).not.toBe(primary);
    expect(nextOverlay).not.toBe(overlay);
    expect(nextPrimary.clips).toStrictEqual([original, inactive]);
    expect(nextOverlay.clips).toStrictEqual([clip("cropped")]);
    expect(nextPrimary.clips[1]).toBe(inactive);
    expect(nextPrimary.clips[0].masks).toBe(original.masks);
    expect(nextPrimary.clips[0].volumeKeyframes).toBe(original.volumeKeyframes);
    expect(detailed).toMatchObject(transform);
    for (const [index, track] of unchangedTracks.entries()) expect(track).toBe(rows[index + 2]);
  });

  it.each([
    { rows: [untouched, audio, text], skippedLockedCount: 0 },
    { rows: [locked], skippedLockedCount: 2 },
  ])("preserves the tracks array when nothing can be cleared ($skippedLockedCount locked)", ({ rows, skippedLockedCount }) => {
    const result = clearAllClipTransforms(rows);

    expect(result).toMatchObject({ clearedCount: 0, skippedLockedCount });
    expect(result.tracks).toBe(rows);
  });
});

describe("editable selection and clip labels", () => {
  const labeled = clip("a", 0, { labelColor: "#2563eb" });
  const locked = { ...row("bgm", labeled), isLocked: true };
  const rows = [row("video", labeled, clip("b")), row("audio", clip("a")), locked, { ...row("audio"), id: "empty" }];

  it("selects every editable clip by track, omitting locked and empty tracks", () => {
    expect(selectAllEditableClips(rows)).toEqual(new Map([["video", ids("a", "b")], ["audio", ids("a")]]));
  });

  it("inverts partial selection across tracks independently of shared IDs and skips locked tracks", () => {
    const selection = new Map([["video", ids("a")], ["audio", ids("c")]]);
    const withExtraAudio = rows.map(track => track.id === "audio"
      ? { ...track, clips: [...track.clips, clip("c")] } : track);
    expect(invertTrackSelection(withExtraAudio, selection))
      .toEqual(new Map([["video", ids("b")], ["audio", ids("a")]]));
  });

  it("inverts a complete editable selection to an empty map", () => {
    const selection = new Map([["video", ids("a", "b")], ["audio", ids("a")]]);
    expect(invertTrackSelection(rows, selection)).toEqual(new Map());
  });

  it("inverts an empty selection to all editable clips", () => {
    expect(invertTrackSelection(rows, new Map())).toEqual(new Map([["video", ids("a", "b")], ["audio", ids("a")]]));
  });

  it("selects all clips on target tracks and omits locked, empty and unspecified tracks", () => {
    expect(selectEditableClipsOnTracks(rows, ids("video", "bgm", "empty")))
      .toEqual(new Map([["video", ids("a", "b")]]));
    expect(selectEditableClipsOnTracks(rows, ids("video", "audio")))
      .toEqual(new Map([["video", ids("a", "b")], ["audio", ids("a")]]));
  });

  it("returns an empty map when no tracks are targeted", () => {
    expect(selectEditableClipsOnTracks(rows, ids())).toEqual(new Map());
  });

  it("matches explicit labels case-insensitively and excludes locked or invalid matches", () => {
    expect(selectClipsByLabelColor(rows, "#2563EB")).toEqual(new Map([["video", ids("a")]]));
    expect(selectClipsByLabelColor(rows, "invalid")).toEqual(new Map());
  });

  const selection = new Map([["video", ids("a", "b")], ["bgm", ids("a")]]);
  it("sets and removes only selected editable labels, even with shared clip IDs", () => {
    const result = applyTrackSelection(rows, selection, (tracks, ids) => batchSetClipLabelColor(tracks, ids, "#F43F5E"));
    expect(result.count).toBe(2);
    expect(result.tracks[0].clips.map(c => c.labelColor)).toEqual(["#F43F5E", "#F43F5E"]);
    expect(result.tracks[1]).toBe(rows[1]);
    expect(result.tracks[2]).toBe(locked);
    const reset = applyTrackSelection(result.tracks, selection, (tracks, ids) => batchSetClipLabelColor(tracks, ids, null));
    expect(reset.count).toBe(2);
    for (const c of reset.tracks[0].clips) expect(c).not.toHaveProperty("labelColor");
    expect(reset.tracks[2]).toBe(locked);
    expect(labeled.labelColor).toBe("#2563eb");
  });

  it("preserves references for invalid, unchanged, unset and locked labels", () => {
    for (const result of [
      batchSetClipLabelColor(rows, ids("b"), "invalid"),
      batchSetClipLabelColor(rows, ids("b"), null),
    ]) {
      expect(result.updatedCount).toBe(0);
      expect(result.tracks).toBe(rows);
    }
    const protectedRows = [locked];
    expect(batchSetClipLabelColor(protectedRows, ids("a"), null).tracks).toBe(protectedRows);
    const same = applyTrackSelection(rows, new Map([["video", ids("a")]]),
      (tracks, ids) => batchSetClipLabelColor(tracks, ids, "#2563EB"));
    expect(same.count).toBe(0);
    expect(same.tracks).toBe(rows);
  });
});

describe("selectClipsFromPlayhead", () => {
  const rows = [
    row("video", ramp, clip("end"), clip("epsilon", 0.0000005), clip("cross", 1), clip("later", 6)),
    row("audio", clip("cross", 4)),
    { ...row("bgm", clip("locked", 5)), isLocked: true },
  ];

  it("includes crossing and future clips, excluding finished clips and locked tracks", () => {
    expect(selectClipsFromPlayhead(rows, 4)).toEqual(new Map([
      ["video", ids("cross", "later")], ["audio", ids("cross")],
    ]));
    expect(selectClipsFromPlayhead(rows, 10)).toEqual(new Map());
  });

  it("respects track scope and explicit locked-track inclusion", () => {
    expect(selectClipsFromPlayhead(rows, 4, { trackId: "audio" })).toEqual(new Map([["audio", ids("cross")]]));
    expect(selectClipsFromPlayhead(rows, 0, { trackId: "bgm" }).size).toBe(0);
    expect(selectClipsFromPlayhead(rows, 0, { trackId: "bgm", includeLocked: true }))
      .toEqual(new Map([["bgm", ids("locked")]]));
  });

  it.each([-1, NaN, Infinity, -Infinity])("rejects %s", time => {
    expect(selectClipsFromPlayhead(rows, time).size).toBe(0);
  });
});

describe("selectClipsBeforePlayhead", () => {
  const rows = [
    row("video", clip("finished"), clip("crossing", 3), clip("later", 6)),
    row("audio", clip("at playhead", 5)),
    { ...row("bgm", clip("locked", 1)), isLocked: true },
  ];

  it("includes finished and crossing clips and clips starting at the playhead, skipping locked tracks", () => {
    expect(selectClipsBeforePlayhead(rows, 5)).toEqual(new Map([
      ["video", ids("finished", "crossing")], ["audio", ids("at playhead")],
    ]));
  });

  it("includes the start boundary and its epsilon at time zero", () => {
    const video = row("video", clip("start"), clip("within", CUT_EPSILON_SECONDS / 2),
      clip("boundary", CUT_EPSILON_SECONDS), clip("beyond", CUT_EPSILON_SECONDS * 2));
    expect(selectClipsBeforePlayhead([video], 0))
      .toEqual(new Map([["video", ids("start", "within", "boundary")]]));
  });

  it.each([-1, -CUT_EPSILON_SECONDS / 2, NaN, Infinity, -Infinity])("rejects %s", time => {
    expect(selectClipsBeforePlayhead(rows, time).size).toBe(0);
  });
});

describe("selectTrackClipsInTimeRange", () => {
  it("selects overlapping clips per track, preserving shared IDs and skipping locked tracks", () => {
    const rows = [
      row("video", clip("shared", 1), clip("inside", 3, { speed: 4 })),
      row("audio", clip("shared", 4), clip("inside", 7)),
      { ...row("bgm", clip("locked", 3)), isLocked: true },
      { ...row("audio", clip("shared", 7)), id: "outside" },
    ];

    expect(selectTrackClipsInTimeRange(rows, 2, 5)).toEqual(new Map([
      ["video", ids("shared", "inside")], ["audio", ids("shared")],
    ]));
  });

  it("excludes adjacent clips at both boundaries, including floating-point split drift", () => {
    const start = 0.3;
    const end = 2;
    const pieces = splitTimelineClip(clip("split"), start);
    expect(pieces).toBeDefined();
    const [before, inside] = pieces!;
    expect(clipEndTime(before)).toBeGreaterThan(start);
    const rows = [
      row("video", before, inside, clip("after", end)),
      row("audio", clip("touches-in", 0, { trimStart: 0, trimEnd: start }),
        clip("near-out", end - Number.EPSILON)),
    ];

    expect(selectTrackClipsInTimeRange(rows, start, end)).toEqual(new Map([["video", ids(inside.id)]]));
  });

  it.each([[1, 1], [4, 2], [NaN, 3], [0, NaN], [0, Infinity], [-Infinity, 1]])(
    "rejects %s to %s",
    (start, end) => {
      expect(selectTrackClipsInTimeRange(tracks, start, end)).toEqual(new Map());
    },
  );
});

describe("batch audio fade", () => {
  it("applies the default to selected clips across tracks, then clears both fades", () => {
    const untouched = clip("untouched");
    const rows = [row("video", clip("a"), untouched), row("audio", clip("b"))];
    const selection = new Map([["video", ids("a")], ["audio", ids("b")]]);
    const applied = batchToggleTrackSelectionAudioFade(rows, selection);
    expect(applied).toMatchObject({ count: 2, enabled: true, skippedLockedCount: 0 });
    expect(DEFAULT_BATCH_AUDIO_FADE_SEC).toBe(0.3);
    for (const track of applied.tracks) {
      expect(track.clips[0]).toMatchObject({ audioFadeIn: 0.3, audioFadeOut: 0.3 });
    }
    const cleared = batchToggleTrackSelectionAudioFade(applied.tracks, selection);
    expect(cleared).toMatchObject({ count: 2, enabled: false, skippedLockedCount: 0 });
    for (const track of cleared.tracks) {
      expect(track.clips[0]).toMatchObject({ audioFadeIn: 0, audioFadeOut: 0 });
    }
    expect(cleared.tracks[0].clips[1]).toBe(untouched);
  });

  it("applies a uniform default to a mixed selection and retains clips already at that default", () => {
    const faded = clip("faded", 0, { audioFadeIn: 0.3, audioFadeOut: 0.3 });
    const custom = clip("custom", 0, { audioFadeIn: 0.1 });
    const rows = [row("audio", faded, custom, clip("dry"))];
    const result = batchToggleTrackSelectionAudioFade(rows, new Map([["audio", ids("faded", "custom", "dry")]]));
    expect(result).toMatchObject({ count: 2, enabled: true });
    expect(result.tracks[0].clips[0]).toBe(faded);
    for (const target of result.tracks[0].clips.slice(1)) {
      expect(target).toMatchObject({ audioFadeIn: 0.3, audioFadeOut: 0.3 });
    }
  });

  it("clamps both fades to the clip's playback duration", () => {
    const short = clip("short", 0, { trimStart: 0, trimEnd: 0.75, speed: 2 });
    const result = batchToggleTrackSelectionAudioFade([row("audio", short)], new Map([["audio", ids("short")]]));
    expect(result.tracks[0].clips[0]).toMatchObject({ audioFadeIn: 0.1875, audioFadeOut: 0.1875 });
  });

  it("counts locked clips and excludes them from the toggle decision", () => {
    const locked = { ...row("video", clip("same-id")), isLocked: true };
    const faded = clip("same-id", 0, { audioFadeOut: 0.2 });
    const rows = [locked, row("audio", faded)];
    const video = ["video", ids("same-id", "missing")] as const;
    const result = batchToggleTrackSelectionAudioFade(rows, new Map([video, ["audio", ids("same-id")]]));
    expect(result).toMatchObject({ count: 1, enabled: false, skippedLockedCount: 1 });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1].clips[0]).toMatchObject({ audioFadeIn: 0, audioFadeOut: 0 });

    const allLocked = batchToggleTrackSelectionAudioFade(rows, new Map([video]));
    expect(allLocked).toMatchObject({ count: 0, enabled: false, skippedLockedCount: 1 });
    expect(allLocked.tracks).toBe(rows);
  });

  it("skips a compound-only selection and preserves the original tracks", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [row("video", compound)];

    const result = batchToggleTrackSelectionAudioFade(rows, new Map([["video", ids("group")]]));

    expect(result).toMatchObject({ count: 0, enabled: false, skippedCompoundCount: 1 });
    expect(result.tracks).toBe(rows);
  });

  it("excludes a dry compound clip from the toggle decision and clears only the normal clip", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const faded = clip("faded", 4, { audioFadeIn: 0.1, audioFadeOut: 0.2 });
    const rows = [row("video", compound, faded)];

    const result = batchToggleTrackSelectionAudioFade(rows, new Map([["video", ids("group", "faded")]]));

    expect(result).toMatchObject({ count: 1, enabled: false, skippedCompoundCount: 1 });
    expect(result.tracks[0].clips[0]).toBe(compound);
    expect(result.tracks[0].clips[1]).toMatchObject({ audioFadeIn: 0, audioFadeOut: 0 });
  });

  it("skips zero-length clips when toggling and preserves the original tracks if nothing qualifies", () => {
    const empty = clip("empty", 0, { trimEnd: 1 });
    const faded = clip("faded", 0, { audioFadeIn: 0.1 });
    const rows = [row("audio", empty, faded)];
    const result = batchToggleTrackSelectionAudioFade(rows, new Map([["audio", ids("empty", "faded")]]));
    expect(result).toMatchObject({ count: 1, enabled: false, skippedLockedCount: 0 });
    expect(result.tracks[0].clips[0]).toBe(empty);

    const emptyOnly = batchToggleTrackSelectionAudioFade(rows, new Map([["audio", ids("empty")]]));
    expect(emptyOnly.count).toBe(0);
    expect(emptyOnly.tracks).toBe(rows);
  });

  it.each([0, -1, NaN, Infinity, 0.2])("normalizes the requested fade duration %s", fadeSec => {
    const result = batchToggleTrackSelectionAudioFade(
      [row("audio", clip("a"))], new Map([["audio", ids("a")]]), fadeSec,
    );
    const expected = fadeSec === 0.2 ? 0.2 : 0.3;
    expect(result.tracks[0].clips[0]).toMatchObject({ audioFadeIn: expected, audioFadeOut: expected });
  });
});

describe("batch audio fade duration", () => {
  it("cycles both fades through the presets on video and audio tracks, then wraps", () => {
    let rows = [row("video", clip("a", 0, { audioFadeIn: 0, audioFadeOut: 0 })), row("audio", clip("b"))];
    const selection = new Map([["video", ids("a")], ["audio", ids("b")]]);
    expect(AUDIO_FADE_DURATION_STEPS).toEqual([0.25, 0.5, 1, 1.5, 2]);
    for (const duration of [...AUDIO_FADE_DURATION_STEPS, AUDIO_FADE_DURATION_STEPS[0]]) {
      const result = batchCycleTrackSelectionAudioFadeDuration(rows, selection);
      expect(result).toMatchObject({ count: 2, duration });
      for (const track of result.tracks) {
        expect(track.clips[0]).toMatchObject({ audioFadeIn: duration, audioFadeOut: duration });
      }
      rows = result.tracks;
    }
  });

  it("breaks duration ties in timeline order and uses the longer of the reference clip's fades", () => {
    const empty = clip("empty", 0, { trimEnd: 1 });
    const first = clip("first", 0, { audioFadeIn: 0.25, audioFadeOut: 1.25 });
    const short = clip("short", 0, { trimStart: 0, trimEnd: 0.75, speed: 2 });
    const rows = [row("video", empty, first, clip("later")), row("audio", short)];
    const selection = new Map([["audio", ids("short")], ["video", ids("later", "first", "empty")]]);

    const result = batchCycleTrackSelectionAudioFadeDuration(rows, selection);

    expect(result).toMatchObject({ count: 3, duration: 1.5 });
    expect(result.tracks[0].clips[0]).toBe(empty);
    expect(result.tracks[0].clips[1]).toMatchObject({ audioFadeIn: 1.5, audioFadeOut: 1.5 });
    expect(result.tracks[0].clips[2]).toMatchObject({ audioFadeIn: 1.5, audioFadeOut: 1.5 });
    expect(result.tracks[1].clips[0]).toMatchObject({ audioFadeIn: 0.1875, audioFadeOut: 0.1875 });
  });

  it.each([
    [2, [0.25, 0.5, 1, 0.25]],
    [2.5, [0.25, 0.5, 1, 1.25, 0.25]],
  ])("wraps a %ss clip after reaching its maximum fade", (clipDuration, durations) => {
    let rows = [row("audio", clip("short", 0, { trimStart: 0, trimEnd: clipDuration }))];
    const selection = new Map([["audio", ids("short")]]);

    for (const duration of durations) {
      const result = batchCycleTrackSelectionAudioFadeDuration(rows, selection);
      expect(result).toMatchObject({ count: 1, duration });
      expect(result.tracks[0].clips[0]).toMatchObject({ audioFadeIn: duration, audioFadeOut: duration });
      rows = result.tracks;
    }
  });

  it("uses the longer clip to cycle when the short clip is selected first", () => {
    let rows = [
      row("video", clip("short", 0, { trimStart: 0, trimEnd: 1 })),
      row("audio", clip("long", 0, { trimStart: 0, trimEnd: 6 })),
    ];
    const selection = new Map([["video", ids("short")], ["audio", ids("long")]]);

    for (const duration of [0.25, 0.5, 1, 1.5, 2, 0.25]) {
      const result = batchCycleTrackSelectionAudioFadeDuration(rows, selection);
      const shortFade = Math.min(duration, 0.5);
      expect(result.duration).toBe(duration);
      expect(result.tracks[0].clips[0]).toMatchObject({ audioFadeIn: shortFade, audioFadeOut: shortFade });
      expect(result.tracks[1].clips[0]).toMatchObject({ audioFadeIn: duration, audioFadeOut: duration });
      rows = result.tracks;
    }
  });

  it("counts each skipped clip once with locked, non-mixer, then compound precedence", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const adjustment = "adjustment" as TimelineTrack["type"];
    const locked = { ...row(adjustment, compound), id: "locked", isLocked: true };
    const nonMixer = row(adjustment, compound);
    const video = row("video", compound);
    const rows = [locked, nonMixer, video, row("audio", clip("editable"))];
    const selection = new Map([["locked", ids("group", "missing")], [adjustment, ids("group")], ["video", ids("group")]]);
    const skippedCounts = { skippedLockedCount: 1, skippedCompoundCount: 1, skippedNonMixerCount: 1 };

    const skipped = batchCycleTrackSelectionAudioFadeDuration(rows, selection);
    expect(skipped).toEqual({ tracks: rows, count: 0, ...skippedCounts });
    expect(skipped.tracks).toBe(rows);

    const result = batchCycleTrackSelectionAudioFadeDuration(rows, new Map([...selection, ["audio", ids("editable")]]));
    expect(result).toMatchObject({ count: 1, duration: 0.25, ...skippedCounts });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1]).toBe(nonMixer);
    expect(result.tracks[2]).toBe(video);
  });

  it("preserves track identity when the only effective duration matches the stored fades", () => {
    const short = clip("short", 0, { trimStart: 0, trimEnd: 0.5, audioFadeIn: 0.25, audioFadeOut: 0.25 });
    const rows = [row("audio", short)];
    const result = batchCycleTrackSelectionAudioFadeDuration(rows, new Map([["audio", ids("short")]]));

    expect(result).toMatchObject({ count: 0, duration: 0.25 });
    expect(result.tracks).toBe(rows);
  });
});

describe("batch clip volume adjustment", () => {
  it.each([
    [CLIP_VOLUME_FINE_STEP, 1.05, 0.35], [-CLIP_VOLUME_FINE_STEP, 0.95, 0.25],
    [CLIP_VOLUME_COARSE_STEP, 1.2, 0.5], [-CLIP_VOLUME_COARSE_STEP, 0.8, 0.1],
    [CLIP_VOLUME_MICRO_STEP, 1.01, 0.31], [-CLIP_VOLUME_MICRO_STEP, 0.99, 0.29],
  ])("steps each selected clip by %s", (delta, expectedVideo, expectedAudio) => {
    const rows = [row("video", clip("same"), clip("other")),
      row("audio", clip("same", 0, { sourceUri: "file://independent", volume: 0.3 }))];
    const selection = new Map([["video", ids("same")]]);
    const single = batchAdjustTrackSelectionVolume(rows, selection, delta);
    expect(single).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 0, lastVolume: expectedVideo });
    expect(single.tracks[0].clips[0].volume).toBe(expectedVideo);
    expect(single.tracks[0].clips[1]).toBe(rows[0].clips[1]);
    expect(single.tracks[1]).toBe(rows[1]);

    selection.set("audio", ids("same"));
    const multi = batchAdjustTrackSelectionVolume(rows, selection, delta);
    expect(multi).toMatchObject({ changedCount: 2, editableCount: 2, lastVolume: expectedAudio });
    expect(multi.tracks.map(track => track.clips[0].volume)).toEqual([expectedVideo, expectedAudio]);
  });

  it("steps each linked clip from its own level and reports the exact audio match", () => {
    const video = clip("v");
    const rows = [row("video", video), row("audio",
      clip("a1", 0, { sourceUri: video.sourceUri, volume: 0.3 }),
      clip("a2", 1, { sourceUri: video.sourceUri, trimEnd: 3, volume: 0.6 }),
      clip("later", 4, { sourceUri: video.sourceUri }),
    )];
    const selection = new Map([["video", ids("v")]]);
    let current = rows;
    for (const [delta, volume, first, second] of [[-CLIP_VOLUME_FINE_STEP, 0.95, 0.25, 0.55], [-1, 0, 0, 0], [3, 2, 2, 2]]) {
      const result = batchAdjustTrackSelectionVolume(current, selection, delta);
      expect(result).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 0, lastVolume: first });
      expect(result.tracks[0].clips[0].volume).toBe(volume);
      expect(result.tracks[1].clips.map(clip => clip.volume)).toEqual([first, second, 1]);
      if (delta === -CLIP_VOLUME_FINE_STEP) expect(result.tracks[1].clips[0].volume).toBeLessThan(0.3);
      expect(result.tracks[1].clips[2]).toBe(rows[1].clips[2]);
      current = result.tracks;
    }
  });

  it("adjusts longer same-source audio overlapping a trimmed video", () => {
    const video = clip("v", 0, { trimEnd: 2 });
    const audio = clip("a", 0, { sourceUri: video.sourceUri, trimEnd: 5 });
    const rows = [row("video", video), row("audio", audio)];
    const result = batchAdjustTrackSelectionVolume(rows, new Map([["video", ids("v")]]), -CLIP_VOLUME_FINE_STEP);
    expect(result.changedCount).toBe(1);
    expect(result.tracks.map(track => track.clips[0].volume)).toEqual([0.95, 0.95]);
  });

  it("reports the main audio track even when a later track has an exact match", () => {
    const video = clip("v", 0, { trimEnd: 2 });
    const main = clip("main", 0, { sourceUri: video.sourceUri, volume: 0.3 });
    const extra = { ...video, id: "extra", volume: 0.8 };
    const rows = [row("video", video), row("audio", main), { ...row("audio", extra), id: "other" }];
    const result = batchAdjustTrackSelectionVolume(rows, new Map([["video", ids("v")]]), -CLIP_VOLUME_FINE_STEP);
    expect(result).toMatchObject({ changedCount: 1, lastVolume: 0.25 });
    expect(result.tracks.map(track => track.clips[0].volume)).toEqual([0.95, 0.25, 0.75]);
  });

  it.each([[0, -0.05, 0.25], [2, 0.05, 0.35]])("counts linked audio alone when video is at %s", (volume, delta, expected) => {
    const video = clip("v", 0, { volume });
    const audio = clip("a", 0, { sourceUri: video.sourceUri, volume: 0.3 });
    const rows = [row("video", video), row("audio", audio)];
    const result = batchAdjustTrackSelectionVolume(rows, new Map([["video", ids("v")]]), delta);
    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, lastVolume: expected });
    expect(result.tracks[0]).toBe(rows[0]);
    expect(result.tracks[1].clips[0].volume).toBe(expected);
  });

  it("applies the step once when the audio and its linked video are both selected", () => {
    const video = clip("v");
    const audio = clip("a", 0, { sourceUri: video.sourceUri, volume: 0.3 });
    const rows = [row("audio", audio), row("video", video)];
    const selection = new Map([["audio", ids("a")], ["video", ids("v")]]);
    const result = batchAdjustTrackSelectionVolume(rows, selection, CLIP_VOLUME_FINE_STEP);
    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 0, lastVolume: 0.35 });
    expect(result.tracks.map(track => track.clips[0].volume)).toEqual([0.35, 1.05]);
  });

  it.each([false, true])("skips locked linked audio once when audio selected is %s", selectAudio => {
    const video = clip("v");
    const audio = clip("a", 0, { sourceUri: video.sourceUri });
    const locked = { ...row("audio", audio), isLocked: true };
    const rows = [locked, row("video", video)];
    const selection = new Map([["video", ids("v")]]);
    if (selectAudio) selection.set("audio", ids("a"));
    const result = batchAdjustTrackSelectionVolume(rows, selection, -CLIP_VOLUME_FINE_STEP);
    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 1, lastVolume: 0.95 });
    expect(result.tracks[0]).toBe(locked);
    expect(audio.volume).toBe(1);
    expect(result.tracks[1].clips[0].volume).toBe(0.95);
  });

  it("rounds repeated steps to eliminate floating point drift", () => {
    const selection = new Map([["video", ids("a")]]);
    const first = batchAdjustTrackSelectionVolume(tracks, selection, CLIP_VOLUME_FINE_STEP);
    const second = batchAdjustTrackSelectionVolume(first.tracks, selection, CLIP_VOLUME_FINE_STEP);
    expect(second.tracks[0].clips[0].volume).toBe(1.1);
  });

  it.each([[0.1, 0.11], [0.29, 0.3]])("raises %s by one percentage point to %s exactly", (volume, expected) => {
    const rows = [row("audio", clip("a", 0, { volume }))];
    const result = batchAdjustTrackSelectionVolume(rows, new Map([["audio", ids("a")]]), CLIP_VOLUME_MICRO_STEP);
    expect(result.tracks[0].clips[0].volume).toBe(expected);
  });

  it.each([
    [1.99, CLIP_VOLUME_FINE_STEP, MAX_CLIP_VOLUME], [0.01, -CLIP_VOLUME_COARSE_STEP, MIN_CLIP_VOLUME],
    [1.996, CLIP_VOLUME_MICRO_STEP, MAX_CLIP_VOLUME], [0.004, -CLIP_VOLUME_MICRO_STEP, MIN_CLIP_VOLUME],
  ])(
    "clamps %s stepped by %s to %s and preserves references at the limit", (base, delta, limit) => {
      const atLimit = clip("limit", 0, { volume: limit });
      const rows = [row("audio", clip("near", 0, { volume: base }), atLimit)];
      const selection = new Map([["audio", ids("near", "limit")]]);
      const result = batchAdjustTrackSelectionVolume(rows, selection, delta);
      expect(result).toMatchObject({ changedCount: 1, editableCount: 2, lastVolume: limit });
      expect(result.tracks[0].clips.map(target => target.volume)).toEqual([limit, limit]);
      expect(result.tracks[0].clips[1]).toBe(atLimit);

      const noChange = batchAdjustTrackSelectionVolume(result.tracks, selection, delta);
      expect(noChange).toMatchObject({ changedCount: 0, editableCount: 2, lastVolume: undefined });
      expect(noChange.tracks).toBe(result.tracks);
    },
  );

  it.each([[CLIP_VOLUME_FINE_STEP, 1.05], [CLIP_VOLUME_MICRO_STEP, 1.01], [-CLIP_VOLUME_MICRO_STEP, 0.99]])(
    "counts actual locked targets and preserves the locked track with a step of %s", (delta, expected) => {
      const locked = { ...row("video", clip("same")), isLocked: true };
      const rows = [locked, row("audio", clip("same"))];
      const selection = new Map([["video", ids("same", "missing")]]);
      const allLocked = batchAdjustTrackSelectionVolume(rows, selection, delta);
      expect(allLocked).toMatchObject({ changedCount: 0, editableCount: 0, skippedLockedCount: 1 });
      expect(allLocked.tracks).toBe(rows);

      selection.set("audio", ids("same"));
      const mixed = batchAdjustTrackSelectionVolume(rows, selection, delta);
      expect(mixed).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 1, lastVolume: expected });
      expect(mixed.tracks[0]).toBe(locked);
      expect(mixed.tracks[1].clips[0].volume).toBe(expected);
    },
  );

  it.each([0, NaN, Infinity, -Infinity])("returns the original tracks for delta %s", delta => {
    const result = batchAdjustTrackSelectionVolume(tracks, new Map([["video", ids("a")]]), delta);
    expect(result).toMatchObject({ changedCount: 0, editableCount: 0, skippedLockedCount: 0, lastVolume: undefined });
    expect(result.tracks).toBe(tracks);
  });

  it("steps muted clips from zero and uses unity for missing or nonfinite volume", () => {
    const rows = [row("audio", clip("muted", 0, { volume: 0 }), clip("invalid", 0, { volume: NaN }),
      clip("missing", 0, { volume: undefined }))];
    const selection = new Map([["audio", ids("muted", "invalid", "missing")]]);
    const result = batchAdjustTrackSelectionVolume(rows, selection, CLIP_VOLUME_FINE_STEP);
    expect(result.tracks[0].clips.map(target => target.volume)).toEqual([0.05, 1.05, 1.05]);
  });

  it("adjusts compound volume and carries it into the expanded clips", () => {
    const child = clip("child", 0, { volume: 0.5 });
    const compound = { label: "group", clips: [child] };
    const rows = [row("video", clip("group", 0, { compound }))];
    const selection = new Map([["video", ids("group")]]);
    const result = batchAdjustTrackSelectionVolume(rows, selection, CLIP_VOLUME_COARSE_STEP);
    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, lastVolume: 1.2 });
    expect(result.tracks[0].clips[0].compound).toBe(compound);
    expect(flattenCompoundClips(result.tracks)[0].clips.map(target => target.volume)).toEqual([0.6]);
  });
});

describe("batch clip volume reset", () => {
  it("resets muted, attenuated, and boosted clips while preserving all other clip properties", () => {
    const muted = clip("muted", 0, {
      volume: 0,
      volumeKeyframes: [{ time: 1, volume: 0.5, easing: "linear" }],
      audioFadeIn: 0.2,
      audioFadeOut: 0.3,
      audioEq: DEFAULT_AUDIO_EQ,
      autoDuck: true,
      autoDuckAmount: 50,
    });
    const attenuated = clip("attenuated", 0, { volume: 0.5 });
    const boosted = clip("boosted", 0, { volume: 1.5 });
    const unselected = clip("unselected", 0, { volume: 0.25 });
    const rows = [row("video", muted, unselected), row("audio", attenuated), row("bgm", boosted)];
    const selection = new Map([["video", ids("muted")], ["audio", ids("attenuated")], ["bgm", ids("boosted")]]);

    const result = batchResetTrackSelectionVolume(rows, selection);

    expect(result).toMatchObject({ changedCount: 3, editableCount: 3, skippedLockedCount: 0 });
    expect(result.tracks.map(track => track.clips[0])).toEqual(
      [muted, attenuated, boosted].map(clip => ({ ...clip, volume: 1 })),
    );
    expect(result.tracks[0].clips[1]).toBe(unselected);
    expect(rows.map(track => track.clips[0].volume)).toEqual([0, 0.5, 1.5]);
  });

  it.each([false, true])("resets linked audio once when audio selected is %s", selectAudio => {
    const video = clip("v");
    const audio = clip("a", 0, { sourceUri: video.sourceUri, trimEnd: 6, volume: 0.5 });
    const rows = [row("audio", audio), row("video", video)];
    const selection = new Map([["video", ids("v")]]);
    if (selectAudio) selection.set("audio", ids("a"));

    const result = batchResetTrackSelectionVolume(rows, selection);

    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 0 });
    expect(result.tracks[0].clips[0]).toEqual({ ...audio, volume: 1 });
    expect(result.tracks[1]).toBe(rows[1]);
  });

  it("skips a locked selected video and leaves its linked audio alone", () => {
    const video = clip("v", 0, { volume: 0 });
    const audio = clip("a", 0, { sourceUri: video.sourceUri, volume: 0.5 });
    const rows = [{ ...row("video", video), isLocked: true }, row("audio", audio)];
    const result = batchResetTrackSelectionVolume(rows, new Map([["video", ids("v")]]));

    expect(result).toMatchObject({ changedCount: 0, editableCount: 0, skippedLockedCount: 1 });
    expect(result.tracks).toBe(rows);
  });

  it.each([false, true])("skips locked linked audio once when audio selected is %s", selectAudio => {
    const video = clip("v", 0, { volume: 1.5 });
    const audio = clip("a", 0, { sourceUri: video.sourceUri, volume: 0.5 });
    const locked = { ...row("audio", audio), isLocked: true };
    const rows = [locked, row("video", video)];
    const selection = new Map([["video", ids("v")]]);
    if (selectAudio) selection.set("audio", ids("a"));

    const result = batchResetTrackSelectionVolume(rows, selection);

    expect(result).toMatchObject({ changedCount: 1, editableCount: 1, skippedLockedCount: 1 });
    expect(result.tracks[0]).toBe(locked);
    expect(result.tracks[1].clips[0].volume).toBe(1);
  });

  it("reports locked linked audio when the selected video is already at full volume", () => {
    const video = clip("v", 0, { volume: 1 });
    const audio = clip("a", 0, { sourceUri: video.sourceUri, volume: 0.5 });
    const rows = [row("video", video), { ...row("audio", audio), isLocked: true }];

    const result = batchResetTrackSelectionVolume(rows, new Map([["video", ids("v")]]));

    expect(result).toMatchObject({ changedCount: 0, editableCount: 1, skippedLockedCount: 1 });
    expect(result.tracks).toBe(rows);
  });

  it("preserves the original tracks when selected clips already have an effective volume of 1", () => {
    const rows = [row("audio", clip("unity"), clip("missing", 0, { volume: undefined }),
      clip("nan", 0, { volume: NaN }), clip("infinite", 0, { volume: Infinity }))];
    const selection = new Map([["audio", ids("unity", "missing", "nan", "infinite")]]);
    const result = batchResetTrackSelectionVolume(rows, selection);

    expect(result).toMatchObject({ changedCount: 0, editableCount: 4, skippedLockedCount: 0 });
    expect(result.tracks).toBe(rows);
  });
});

describe("batch clip flip", () => {
  it.each([
    ["horizontal", "isFlippedH", "isFlippedV"],
    ["vertical", "isFlippedV", "isFlippedH"],
  ] as const)("toggles a single clip on the %s axis", (axis, field, otherField) => {
    const original = clip("selected", 0, { [otherField]: true });
    const rows = [row("video", original, clip("unselected"))];
    const selection = new Map([["video", ids("selected")]]);

    const enabled = batchToggleTrackSelectionFlip(rows, selection, axis);
    expect(enabled).toMatchObject({ updatedCount: 1, nextFlipped: true });
    expect(enabled.tracks[0].clips[0]).toEqual({ ...original, [field]: true });
    expect(enabled.tracks[0].clips[1]).toBe(rows[0].clips[1]);

    const disabled = batchToggleTrackSelectionFlip(enabled.tracks, selection, axis);
    expect(disabled).toMatchObject({ updatedCount: 1, nextFlipped: false });
    expect(disabled.tracks[0].clips[0]).toEqual({ ...original, [field]: false });
    expect(original[field]).toBeUndefined();
  });

  it("turns a mixed selection on across tracks, then turns the entire selection off", () => {
    const rows = [
      row("video", clip("same", 0, { isFlippedH: true })),
      { ...row("video", clip("same", 0, { isFlippedH: false }), clip("unselected")), id: "second" },
      { ...row("video", clip("same")), id: "third" },
    ];
    const selection = new Map([["video", ids("same")], ["second", ids("same")]]);
    const enabled = batchToggleTrackSelectionFlip(rows, selection, "horizontal");
    expect(enabled).toMatchObject({ updatedCount: 1, nextFlipped: true, skippedLockedCount: 0, skippedUnsupportedCount: 0 });
    expect(enabled.tracks[0]).toBe(rows[0]);
    expect(enabled.tracks[1].clips[0].isFlippedH).toBe(true);
    expect(enabled.tracks[1].clips[1]).toBe(rows[1].clips[1]);
    expect(enabled.tracks[2]).toBe(rows[2]);

    const disabled = batchToggleTrackSelectionFlip(enabled.tracks, selection, "horizontal");
    expect(disabled).toMatchObject({ updatedCount: 2, nextFlipped: false });
    expect(disabled.tracks.slice(0, 2).map(track => track.clips[0].isFlippedH)).toEqual([false, false]);
  });

  it("excludes locked tracks, non-video tracks and compound clips from the toggle decision", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      row("video", clip("selected", 0, { isFlippedV: true }), compound),
      { ...row("video", clip("locked")), id: "locked-video", isLocked: true },
      { ...row("audio", clip("locked")), id: "locked-audio", isLocked: true },
      row("audio", clip("unsupported")),
      row("bgm", clip("unsupported")),
      // Text and overlay are outside TrackType. Exercise the runtime transform guard.
      row("text" as TimelineTrack["type"], clip("unsupported")),
      row("overlay" as TimelineTrack["type"], clip("unsupported")),
    ];
    const selection = new Map(rows.map(track => [track.id, ids(...track.clips.map(item => item.id))]));
    selection.get("locked-video")?.add("missing");

    const result = batchToggleTrackSelectionFlip(rows, selection, "vertical");
    expect(result).toMatchObject({ updatedCount: 1, nextFlipped: false, skippedLockedCount: 2, skippedUnsupportedCount: 5 });
    expect(result.tracks[0].clips[0].isFlippedV).toBe(false);
    expect(result.tracks[0].clips[1]).toBe(compound);
    rows.slice(1).forEach((track, index) => expect(result.tracks[index + 1]).toBe(track));

    selection.set("video", ids("group"));
    const skipped = batchToggleTrackSelectionFlip(rows, selection, "vertical");
    expect(skipped).toMatchObject({ updatedCount: 0, nextFlipped: false, skippedLockedCount: 2, skippedUnsupportedCount: 5 });
    expect(skipped.tracks).toBe(rows);
  });

  it.each([new Map(), new Map([["video", ids("missing")]])])("preserves references for absent targets %s", selection => {
    const result = batchToggleTrackSelectionFlip(tracks, selection, "horizontal");
    expect(result).toMatchObject({ updatedCount: 0, nextFlipped: false, skippedLockedCount: 0, skippedUnsupportedCount: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch clip stabilization", () => {
  it("toggles stabilization on and off for a single selected clip", () => {
    const original = clip("selected");
    const unselected = clip("unselected");
    const rows = [row("video", original, unselected)];
    const selection = new Map([["video", ids("selected")]]);

    const enabled = batchToggleTrackSelectionStabilize(rows, selection);
    expect(enabled).toMatchObject({ updatedCount: 1, nextStabilized: true });
    expect(enabled.tracks[0].clips[0]).toEqual({ ...original, isStabilized: true });
    expect(enabled.tracks[0].clips[1]).toBe(unselected);

    const disabled = batchToggleTrackSelectionStabilize(enabled.tracks, selection);
    expect(disabled).toMatchObject({ updatedCount: 1, nextStabilized: false });
    expect(disabled.tracks[0].clips[0]).toEqual({ ...original, isStabilized: false });
    expect(original.isStabilized).toBeUndefined();
  });

  it("turns all editable clips on when the selection is mixed across tracks", () => {
    const stabilized = clip("same", 0, { isStabilized: true });
    const rows = [
      row("video", stabilized, clip("off", 0, { isStabilized: false })),
      { ...row("video", clip("same")), id: "second" },
      { ...row("video", clip("same")), id: "unselected" },
    ];
    const selection = new Map([["video", ids("same", "off")], ["second", ids("same")]]);

    const result = batchToggleTrackSelectionStabilize(rows, selection);
    expect(result).toMatchObject({ updatedCount: 2, nextStabilized: true, skippedLockedCount: 0, skippedUnsupportedCount: 0 });
    expect(result.tracks.slice(0, 2).flatMap(track => track.clips.map(item => item.isStabilized))).toEqual([true, true, true]);
    expect(result.tracks[0].clips[0]).toBe(stabilized);
    expect(result.tracks[2]).toBe(rows[2]);
  });

  it("counts and skips locked tracks, audio and BGM tracks, and compound clips", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      row("video", clip("selected", 0, { isStabilized: true }), compound),
      { ...row("video", clip("locked")), id: "locked-video", isLocked: true },
      row("audio", clip("unsupported")),
      row("bgm", clip("unsupported")),
      { ...row("audio", clip("locked")), id: "locked-audio", isLocked: true },
    ];
    const selection = new Map(rows.map(track => [track.id, ids(...track.clips.map(item => item.id))]));

    const result = batchToggleTrackSelectionStabilize(rows, selection);
    expect(result).toMatchObject({ updatedCount: 1, nextStabilized: false, skippedLockedCount: 2, skippedUnsupportedCount: 3 });
    expect(result.tracks[0].clips[0].isStabilized).toBe(false);
    expect(result.tracks[0].clips[1]).toBe(compound);
    rows.slice(1).forEach((track, index) => expect(result.tracks[index + 1]).toBe(track));

    selection.set("video", ids("group"));
    const skipped = batchToggleTrackSelectionStabilize(rows, selection);
    expect(skipped).toMatchObject({ updatedCount: 0, nextStabilized: false, skippedLockedCount: 2, skippedUnsupportedCount: 3 });
    expect(skipped.tracks).toBe(rows);
  });
});

describe("batch clip auto-duck", () => {
  it.each(["video", "audio", "bgm"] as const)("toggles a single selected %s clip on and off", type => {
    const selected = clip("selected");
    const unselected = clip("unselected");
    const rows = [row(type, selected, unselected)];
    const selection = new Map([[type, ids("selected")]]);

    const enabled = batchToggleTrackSelectionAutoDuck(rows, selection);
    expect(enabled).toMatchObject({ updatedCount: 1, nextAutoDuck: true, skippedLockedCount: 0, skippedUnsupportedCount: 0 });
    expect(enabled.tracks[0].clips[0]).toEqual({ ...selected, autoDuck: true });

    const disabled = batchToggleTrackSelectionAutoDuck(enabled.tracks, selection);
    expect(disabled).toMatchObject({ updatedCount: 1, nextAutoDuck: false });
    expect(disabled.tracks[0].clips[0]).toEqual({ ...selected, autoDuck: false });
    expect(disabled.tracks[0].clips[1]).toBe(unselected);
    expect(selected.autoDuck).toBeUndefined();
  });

  it("turns a mixed selection on across tracks, then turns it all off", () => {
    const enabledClip = clip("same", 0, { autoDuck: true });
    const rows = [
      row("video", enabledClip, clip("off", 0, { autoDuck: false })),
      row("audio", clip("same")),
      row("bgm", clip("music")),
    ];
    const selection = new Map([["video", ids("same", "off")], ["audio", ids("same")], ["bgm", ids("music")]]);

    const enabled = batchToggleTrackSelectionAutoDuck(rows, selection);
    expect(enabled).toMatchObject({ updatedCount: 3, nextAutoDuck: true });
    expect(enabled.tracks.flatMap(track => track.clips.map(item => item.autoDuck))).toEqual([true, true, true, true]);
    expect(enabled.tracks[0].clips[0]).toBe(enabledClip);

    const disabled = batchToggleTrackSelectionAutoDuck(enabled.tracks, selection);
    expect(disabled).toMatchObject({ updatedCount: 4, nextAutoDuck: false });
    expect(disabled.tracks.flatMap(track => track.clips.map(item => item.autoDuck))).toEqual([false, false, false, false]);
  });

  it("excludes locked and compound clips from the toggle and preserves identity when all are skipped", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      row("video", clip("selected", 0, { autoDuck: true }), compound),
      { ...row("audio", clip("locked")), isLocked: true },
    ];
    const selection = new Map([["video", ids("selected", "group")], ["audio", ids("locked")]]);

    const result = batchToggleTrackSelectionAutoDuck(rows, selection);
    expect(result).toMatchObject({ updatedCount: 1, nextAutoDuck: false, skippedLockedCount: 1, skippedUnsupportedCount: 1 });
    expect(result.tracks[0].clips[0].autoDuck).toBe(false);
    expect(result.tracks[0].clips[1]).toBe(compound);
    expect(result.tracks[1]).toBe(rows[1]);

    selection.set("video", ids("group"));
    const skipped = batchToggleTrackSelectionAutoDuck(rows, selection);
    expect(skipped).toMatchObject({ updatedCount: 0, nextAutoDuck: false, skippedLockedCount: 1, skippedUnsupportedCount: 1 });
    expect(skipped.tracks).toBe(rows);
    expect(batchToggleTrackSelectionAutoDuck(rows, new Map()).tracks).toBe(rows);
  });
});

describe("batch auto-duck amount cycle", () => {
  it("enables ducking at 20 on video and audio clips and cycles through all steps", () => {
    expect(AUTO_DUCK_AMOUNT_STEPS).toEqual([20, 50, 75]);
    let rows = [
      row("video", clip("video", 0, { autoDuck: false, autoDuckAmount: 75 })),
      row("audio", clip("audio")),
    ];
    const selection = new Map([["video", ids("video")], ["audio", ids("audio")]]);

    for (const amount of [20, 50, 75, 20]) {
      const result = batchCycleTrackSelectionAutoDuckAmount(rows, selection);
      expect(result).toMatchObject({ count: 2, amount, skippedLockedCount: 0, skippedUnsupportedCount: 0 });
      for (const track of result.tracks) expect(track.clips[0]).toMatchObject({ autoDuck: true, autoDuckAmount: amount });
      rows = result.tracks;
    }
  });

  it.each([
    [undefined, 75], [NaN, 75], [Infinity, 75], [-5, 20], [40, 50], [105, 20],
  ])("cycles an enabled clip from %s to %s", (current, amount) => {
    const rows = [row("audio", clip("audio", 0, { autoDuck: true, autoDuckAmount: current }))];
    const result = batchCycleTrackSelectionAutoDuckAmount(rows, new Map([["audio", ids("audio")]]));
    expect(result).toMatchObject({ count: 1, amount });
    expect(result.tracks[0].clips[0]).toMatchObject({ autoDuck: true, autoDuckAmount: amount });
  });

  it("skips a selected compound clip on a video track and preserves the tracks reference", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [row("video", compound)];
    const selection = new Map([["video", ids("group")]]);

    const result = batchCycleTrackSelectionAutoDuckAmount(rows, selection);
    expect(result).toMatchObject({ count: 0, skippedLockedCount: 0, skippedUnsupportedCount: 1 });
    expect(result.tracks).toBe(rows);
  });

  it("uses the first editable selected clip in track and clip order and preserves matching references", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const first = clip("first", 0, { autoDuck: true, autoDuckAmount: 20 });
    const matching = clip("matching", 0, { autoDuck: true, autoDuckAmount: 50 });
    const rows = [row("video", compound, first, matching), row("audio", clip("audio"))];
    const selection = new Map([["audio", ids("audio")], ["video", ids("matching", "first", "group")]]);

    const result = batchCycleTrackSelectionAutoDuckAmount(rows, selection);
    expect(result).toMatchObject({ count: 2, amount: 50, skippedUnsupportedCount: 1 });
    expect(result.tracks[0].clips[0]).toBe(compound);
    expect(result.tracks[0].clips[1]).toEqual({ ...first, autoDuckAmount: 50 });
    expect(result.tracks[0].clips[2]).toBe(matching);
    expect(result.tracks[1].clips[0]).toMatchObject({ autoDuck: true, autoDuckAmount: 50 });
  });

  it("counts locked clips before unsupported clips and preserves track identity when none can change", () => {
    const rows = [
      { ...row("bgm", clip("locked"), clip("also-locked")), id: "locked", isLocked: true },
      row("bgm", clip("unsupported")),
      row("audio", clip("editable")),
    ];
    const selection = new Map([["locked", ids("locked", "also-locked")], ["bgm", ids("unsupported")]]);
    const support = vi.spyOn(clipAttributes, "supportsAttribute").mockImplementation(type => type !== "bgm");

    try {
      const skipped = batchCycleTrackSelectionAutoDuckAmount(rows, selection);
      expect(skipped).toEqual({ tracks: rows, count: 0, skippedLockedCount: 2, skippedUnsupportedCount: 1 });
      expect(skipped.tracks).toBe(rows);
      expect(skipped).not.toHaveProperty("amount");

      selection.set("audio", ids("editable"));
      const result = batchCycleTrackSelectionAutoDuckAmount(rows, selection);
      expect(result).toMatchObject({ count: 1, amount: 20, skippedLockedCount: 2, skippedUnsupportedCount: 1 });
      expect(result.tracks[0]).toBe(rows[0]);
      expect(result.tracks[1]).toBe(rows[1]);
    } finally {
      support.mockRestore();
    }
  });
});

describe("batch default transition toggle", () => {
  const defaultTransition = { type: "fade", duration: 0.5 } as const;

  it("applies and clears the transition on a single selected clip", () => {
    const rows = [row("video", clip("selected"))];
    const selection = new Map([["video", ids("selected")]]);

    const applied = batchToggleTrackSelectionDefaultTransition(rows, selection, defaultTransition);
    expect(applied).toMatchObject({ count: 1, applied: true, skippedLocked: 0, skippedNonVideo: 0 });
    expect(applied.tracks[0].clips[0].transition).toEqual(defaultTransition);
    expect(rows[0].clips[0].transition).toBeUndefined();

    const cleared = batchToggleTrackSelectionDefaultTransition(applied.tracks, selection, defaultTransition);
    expect(cleared).toMatchObject({ count: 1, applied: false });
    expect(cleared.tracks[0].clips[0].transition).toBeUndefined();
    expect(applied.tracks[0].clips[0].transition).toEqual(defaultTransition);
  });

  it("fills missing or none transitions across selected tracks, preserves custom transitions, then clears all", () => {
    const custom = clip("same", 0, { transition: { type: "dissolve", duration: 0.8 } });
    const missing = clip("same");
    const none = clip("none", 1, { transition: { type: "none", duration: 0.2 } });
    const unselected = clip("unselected");
    const rows = [row("video", custom), { ...row("video", missing, none, unselected), id: "second" }];
    const selection = new Map([["video", ids("same")], ["second", ids("same", "none")]]);

    const applied = batchToggleTrackSelectionDefaultTransition(rows, selection, defaultTransition);
    expect(applied).toMatchObject({ count: 2, applied: true });
    expect(applied.tracks[0]).toBe(rows[0]);
    const [first, second, untouched] = applied.tracks[1].clips;
    expect(first.transition).toEqual(defaultTransition);
    expect(second.transition).toEqual(defaultTransition);
    expect(first.transition).not.toBe(second.transition);
    expect(first.transition).not.toBe(defaultTransition);
    expect(untouched).toBe(unselected);
    expect(rows[1].clips).toEqual([missing, none, unselected]);
    expect(missing.transition).toBeUndefined();
    expect(none.transition).toEqual({ type: "none", duration: 0.2 });

    const cleared = batchToggleTrackSelectionDefaultTransition(applied.tracks, selection, defaultTransition);
    expect(cleared).toMatchObject({ count: 3, applied: false });
    expect(cleared.tracks.flatMap(track => track.clips.map(item => item.transition))).toEqual(
      [undefined, undefined, undefined, undefined],
    );
    expect(custom.transition).toEqual({ type: "dissolve", duration: 0.8 });
  });

  it("counts locked clips before non-video clips and excludes both from the toggle decision", () => {
    const rows = [
      row("video", clip("same", 0, { transition: { ...defaultTransition } })),
      { ...row("video", clip("same")), id: "locked-video", isLocked: true },
      row("audio", clip("same")),
      row("bgm", clip("same")),
      { ...row("audio", clip("same")), id: "locked-audio", isLocked: true },
    ];
    const skipped = new Map(rows.slice(1).map(track => [track.id, ids("same", "missing")]));
    const result = batchToggleTrackSelectionDefaultTransition(rows, new Map([...skipped, ["video", ids("same")]]), defaultTransition);
    expect(result).toMatchObject({ count: 1, applied: false, skippedLocked: 2, skippedNonVideo: 2 });
    expect(result.tracks[0].clips[0].transition).toBeUndefined();
    rows.slice(1).forEach((track, index) => expect(result.tracks[index + 1]).toBe(track));

    const skippedResult = batchToggleTrackSelectionDefaultTransition(rows, skipped, defaultTransition);
    expect(skippedResult).toMatchObject({ count: 0, applied: false, skippedLocked: 2, skippedNonVideo: 2 });
    expect(skippedResult.tracks).toBe(rows);
  });

  it.each([new Map(), new Map([["video", ids("missing")]])])("preserves references for absent targets %s", selection => {
    const result = batchToggleTrackSelectionDefaultTransition(tracks, selection, defaultTransition);
    expect(result).toMatchObject({ count: 0, applied: false, skippedLocked: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch transition type cycle", () => {
  it.each([undefined, { type: "none", duration: 1.2 }] as const)("cycles every preset from %j and clears on wrap", transition => {
    let rows = [row("video", clip("selected", 0, { transition }))];
    const selection = new Map([["video", ids("selected")]]);
    const duration = transition?.duration ?? DEFAULT_BATCH_TRANSITION_DURATION;

    for (const { type, label } of [...TRANSITION_PRESETS.slice(1), TRANSITION_PRESETS[0]]) {
      const result = batchCycleTrackSelectionTransitionType(rows, selection);
      expect(result).toMatchObject({ count: 1, transitionType: type, transitionLabel: label });
      expect(result.tracks[0].clips[0].transition).toEqual(type === "none" ? undefined : { type, duration });
      rows = result.tracks;
    }
    expect(batchCycleTrackSelectionTransitionType(rows, selection).tracks[0].clips[0].transition)
      .toEqual({ type: "fade", duration: DEFAULT_BATCH_TRANSITION_DURATION });
  });

  it("uses the first eligible clip in track and clip order and preserves each valid duration", () => {
    const first = clip("first", 2, { transition: { type: "fade", duration: 1.2 } });
    const matching = clip("matching", 1, { transition: { type: "dissolve", duration: 0.7 } });
    const untouched = clip("untouched", 0, { transition: { type: "glitch", duration: 0.8 } });
    const other = clip("first", 0, { transition: { type: "glitch", duration: 0.4 } });
    const rows = [row("video", untouched, first, matching), { ...row("video", other), id: "upper" }];
    const selection = new Map([["upper", ids("first")], ["video", ids("matching", "first")]]);

    const result = batchCycleTrackSelectionTransitionType(rows, selection, 0.9);

    expect(result).toMatchObject({ count: 2, transitionType: "dissolve", transitionLabel: "ディゾルブ" });
    expect(result.tracks[0].clips[0]).toBe(untouched);
    expect(result.tracks[0].clips[1].transition).toEqual({ type: "dissolve", duration: 1.2 });
    expect(result.tracks[0].clips[2]).toBe(matching);
    expect(result.tracks[1].clips[0].transition).toEqual({ type: "dissolve", duration: 0.4 });
    expect(first.transition).toEqual({ type: "fade", duration: 1.2 });
    expect(other.transition).toEqual({ type: "glitch", duration: 0.4 });
  });

  it.each([undefined, NaN, Infinity, 0, -1, 0.01, 3])("sanitizes or replaces a duration of %s", duration => {
    const transition = duration === undefined ? undefined : { type: "fade" as const, duration };
    const rows = [row("video", clip("first", 0, { transition: { type: "fade", duration: 1.2 } }), clip("other", 1, { transition }))];
    const result = batchCycleTrackSelectionTransitionType(rows, new Map([["video", ids("first", "other")]]), 0.8);
    const expectedDuration = duration === 0.01 ? 0.1 : duration === 3 ? 2 : 0.8;
    expect(result.tracks[0].clips[1].transition).toEqual({ type: "dissolve", duration: expectedDuration });
  });

  it("cycles an unknown transition to fade and sanitizes the fallback duration", () => {
    const legacy = "legacy" as NonNullable<TimelineClip["transition"]>["type"];
    const rows = [row("video", clip("legacy", 0, { transition: { type: legacy, duration: 1.2 } }), clip("missing"))];
    const selection = new Map([["video", ids("legacy", "missing")]]);

    const result = batchCycleTrackSelectionTransitionType(rows, selection, NaN);

    expect(result).toMatchObject({ count: 2, transitionType: "fade", transitionLabel: "フェード" });
    expect(result.tracks[0].clips.map(item => item.transition)).toEqual([
      { type: "fade", duration: 1.2 }, { type: "fade", duration: DEFAULT_BATCH_TRANSITION_DURATION },
    ]);
  });

  it("supports compound clips and only clears selected clips that have a transition", () => {
    const group = clip("group", 0, {
      compound: { label: "group", clips: [clip("child")] }, transition: { type: "glitch", duration: 0.8 },
    });
    const clear = clip("clear");
    const rows = [row("video", group, clear)];
    const result = batchCycleTrackSelectionTransitionType(rows, new Map([["video", ids("group", "clear")]]));

    expect(result).toMatchObject({ count: 1, transitionType: "none", transitionLabel: "なし" });
    expect(result.tracks[0].clips[0].transition).toBeUndefined();
    expect(result.tracks[0].clips[0].compound).toBe(group.compound);
    expect(result.tracks[0].clips[1]).toBe(clear);
  });

  it("counts locked and non-video clips separately and ignores stale selections", () => {
    const blocked = clip("same", 0, { transition: { type: "glitch", duration: 1.2 } });
    const rows = [
      { ...row("video", blocked), id: "locked-video", isLocked: true },
      row("audio", blocked),
      row("bgm", blocked),
      { ...row("video", blocked), id: "text", type: "text" as TimelineTrack["type"] },
      { ...row("audio", blocked), id: "locked-audio", isLocked: true },
      row("video", clip("same")),
    ];
    const blockedSelection = new Map(rows.slice(0, -1).map(track => [track.id, ids("same", "missing")]));
    const selection = new Map([...blockedSelection, ["video", ids("same")]]);

    const result = batchCycleTrackSelectionTransitionType(rows, selection);
    expect(result).toMatchObject({ count: 1, transitionType: "fade", skippedLocked: 2, skippedNonVideo: 3 });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    const skipped = batchCycleTrackSelectionTransitionType(rows, blockedSelection);
    expect(skipped).toEqual({ tracks: rows, count: 0, skippedLocked: 2, skippedNonVideo: 3 });
    expect(skipped.tracks).toBe(rows);
  });

  it.each([new Map(), new Map([["video", ids("missing")]])])("preserves tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionTransitionType(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, skippedLocked: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch transition duration cycle", () => {
  it("cycles through all five steps and wraps", () => {
    expect(TRANSITION_DURATION_STEPS).toEqual([0.25, 0.5, 1, 1.5, 2]);
    let rows = [row("video", clip("first", 0, { transition: { type: "fade", duration: 0.25 } }))];
    const selection = new Map([["video", ids("first")]]);

    for (const duration of [0.5, 1, 1.5, 2, 0.25]) {
      const result = batchCycleTrackSelectionTransitionDuration(rows, selection);
      expect(result).toMatchObject({ count: 1, duration, skippedLocked: 0, skippedNonVideo: 0 });
      expect(result.tracks[0].clips[0].transition).toEqual({ type: "fade", duration });
      rows = result.tracks;
    }
  });

  it.each([
    ["wipe-left", "wipe-left"],
    ["none", "fade"],
    [undefined, "fade"],
  ] as const)("starts clips without an active transition at 0.25s using %s", (defaultType, type) => {
    const missing = clip("missing");
    const inactive = clip("inactive", 1, { transition: { type: "none", duration: 1 } });
    for (const clips of [[missing, inactive], [inactive, missing]]) {
      const rows = [row("video", ...clips)];
      const result = batchCycleTrackSelectionTransitionDuration(rows, new Map([["video", ids("missing", "inactive")]]), defaultType);

      expect(result).toMatchObject({ count: 2, duration: 0.25 });
      expect(result.tracks[0].clips.map(item => item.transition)).toEqual([
        { type, duration: 0.25 }, { type, duration: 0.25 },
      ]);
    }
  });

  it("takes the first editable clip in timeline track order and preserves each transition type", () => {
    const untouched = clip("untouched");
    const first = clip("first", 1, { transition: { type: "dissolve", duration: 0.5 } });
    const matching = clip("matching", 2, { transition: { type: "fade", duration: 1 } });
    const other = clip("other", 0, { transition: { type: "wipe-left", duration: 1.5 } });
    const rows = [row("video", untouched, first, matching), { ...row("video", other), id: "upper" }];
    const selection = new Map([["upper", ids("other")], ["video", ids("matching", "first")]]);

    const result = batchCycleTrackSelectionTransitionDuration(rows, selection);

    expect(result).toMatchObject({ count: 2, duration: 1 });
    expect(result.tracks[0].clips[0]).toBe(untouched);
    expect(result.tracks[0].clips[1].transition).toEqual({ type: "dissolve", duration: 1 });
    expect(result.tracks[0].clips[2]).toBe(matching);
    expect(result.tracks[1].clips[0].transition).toEqual({ type: "wipe-left", duration: 1 });
    expect(first.transition).toEqual({ type: "dissolve", duration: 0.5 });
  });

  it.each([
    [NaN, 1], [Infinity, 1], [0, 1], [-1, 1], [0.01, 0.25], [99, 0.25],
    [0.3, 0.5], [0.5 - 1e-10, 1],
  ])("steps safely from %s to %s seconds", (current, duration) => {
    const rows = [row("video", clip("first", 0, { transition: { type: "dissolve", duration: current } }))];
    const result = batchCycleTrackSelectionTransitionDuration(rows, new Map([["video", ids("first")]]));

    expect(result.duration).toBe(duration);
    expect(result.tracks[0].clips[0].transition).toEqual({ type: "dissolve", duration });
  });

  it("counts locked clips before non-video clips and preserves skipped tracks", () => {
    const blocked = clip("same", 0, { transition: { type: "dissolve", duration: 0.5 } });
    const rows = [
      { ...row("video", blocked, clip("second")), id: "locked-video", isLocked: true },
      { ...row("audio", blocked), id: "locked-audio", isLocked: true },
      row("audio", blocked),
      row("bgm", blocked, clip("second")),
      row("video", clip("same")),
    ];
    const blockedSelection = new Map(rows.slice(0, -1).map(track => [track.id, ids("same", "second", "missing")]));
    const selection = new Map([...blockedSelection, ["video", ids("same")]]);

    const result = batchCycleTrackSelectionTransitionDuration(rows, selection);
    expect(result).toMatchObject({ count: 1, duration: 0.25, skippedLocked: 3, skippedNonVideo: 3 });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));

    const skipped = batchCycleTrackSelectionTransitionDuration(rows, blockedSelection);
    expect(skipped).toEqual({ tracks: rows, count: 0, skippedLocked: 3, skippedNonVideo: 3 });
    expect(skipped.tracks).toBe(rows);
  });

  it.each([new Map(), new Map([["video", ids("missing")]])])("preserves tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionTransitionDuration(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, skippedLocked: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch blend mode cycle", () => {
  it.each([
    [undefined, "multiply", "乗算", "multiply"],
    ["normal", "multiply", "乗算", "multiply"],
    ["exclusion", "normal", "通常", undefined],
    ["invalid", "normal", "通常", undefined],
  ] as const)("cycles %s to %s", (current, mode, label, storedMode) => {
    const original = clip("selected", 0, { blendMode: current as TimelineClip["blendMode"] });
    const rows = [row("video", original)];
    const selection = new Map([["video", ids("selected")]]);

    const result = batchCycleTrackSelectionBlendMode(rows, selection);

    expect(result).toMatchObject({ count: 1, blendMode: mode, blendModeLabel: label, skippedLocked: 0, skippedNonVideo: 0 });
    expect(result.tracks[0].clips[0].blendMode).toBe(storedMode);
    expect(result.tracks[0].clips[0]).not.toBe(original);
    expect(rows[0].clips[0]).toBe(original);
    expect(original.blendMode).toBe(current);
  });

  it("uses track and clip order to synchronize selected video clips", () => {
    const untouched = clip("untouched", 0, { blendMode: "exclusion" });
    const first = clip("first", 1, { blendMode: "multiply" });
    const second = clip("second", 2, { blendMode: "lighten" });
    const third = clip("first", 0, { blendMode: "overlay" });
    const rows = [row("video", untouched, first, second), { ...row("video", third), id: "upper" }];
    const selection = new Map([["upper", ids("first")], ["video", ids("second", "first")]]);

    const result = batchCycleTrackSelectionBlendMode(rows, selection);

    expect(result).toMatchObject({ count: 3, blendMode: "screen", blendModeLabel: "スクリーン" });
    expect(result.tracks.map(track => track.clips.map(item => item.blendMode)))
      .toEqual([["exclusion", "screen", "screen"], ["screen"]]);
    expect(result.tracks[0].clips[0]).toBe(untouched);
    expect(rows[0].clips).toEqual([untouched, first, second]);
    expect([first.blendMode, second.blendMode, third.blendMode]).toEqual(["multiply", "lighten", "overlay"]);
  });

  it("counts locked and non-video clips separately and skips stale IDs", () => {
    const blocked = clip("same", 0, { blendMode: "exclusion" });
    const rows = [
      { ...row("video", blocked), id: "locked-video", isLocked: true },
      row("audio", blocked),
      row("bgm", blocked),
      { ...row("audio", blocked), id: "locked-audio", isLocked: true },
      row("video", clip("same")),
    ];
    const blockedSelection = new Map(rows.slice(0, -1).map(track => [track.id, ids("same", "missing")]));
    const selection = new Map([...blockedSelection, ["video", ids("same")]]);

    const result = batchCycleTrackSelectionBlendMode(rows, selection);

    expect(result).toMatchObject({ count: 1, blendMode: "multiply", skippedLocked: 2, skippedNonVideo: 2 });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    const skipped = batchCycleTrackSelectionBlendMode(rows, blockedSelection);
    expect(skipped).toEqual({ tracks: rows, count: 0, skippedLocked: 2, skippedNonVideo: 2, skippedCompound: 0 });
    expect(skipped.tracks).toBe(rows);
  });

  it("skips compound clips and cycles from the first regular video clip", () => {
    const compound = clip("group", 0, {
      blendMode: "exclusion",
      compound: { label: "group", clips: [clip("child")] },
    });
    const regular = clip("regular", 4, { blendMode: "multiply" });
    const rows = [row("video", compound, regular)];

    const compoundOnly = batchCycleTrackSelectionBlendMode(rows, new Map([["video", ids("group")]]));
    expect(compoundOnly).toMatchObject({ count: 0, skippedCompound: 1 });
    expect(compoundOnly.tracks).toBe(rows);

    const mixed = batchCycleTrackSelectionBlendMode(rows, new Map([["video", ids("group", "regular")]]));
    expect(mixed).toMatchObject({ count: 1, blendMode: "screen", skippedCompound: 1 });
    expect(mixed.tracks[0].clips[0]).toBe(compound);
    expect(mixed.tracks[0].clips[1].blendMode).toBe("screen");
  });

  it.each([new Map(), new Map([["video", ids("missing")]])])("preserves tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionBlendMode(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, skippedLocked: 0, skippedNonVideo: 0, skippedCompound: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch chroma key toggle", () => {
  it("preserves the legacy chroma key color when enabling a mixed selection", () => {
    const legacy = clip("a", 0, { chromaKey: { enabled: true, color: "#0047FF" } as never });
    const { tracks } = batchToggleTrackSelectionChromaKey(
      [row("video", legacy, clip("b"))], new Map([["video", ids("a", "b")]]),
    );
    expect(sanitizeChromaKey(tracks[0].clips[0].chromaKey)?.keyColor).toBe("#0047FF");
  });

  it("enables a mixed selection, then disables all selected clips while preserving tuned settings", () => {
    const tuned = { enabled: true, keyColor: "#0047FF", similarity: 11, smoothness: 22, spillSuppression: 33 };
    const original = clip("tuned", 0, { chromaKey: tuned });
    const plain = clip("plain");
    const otherPlain = clip("other-plain");
    const untouched = clip("untouched");
    const rows = [row("video", original, plain, untouched), { ...row("video", otherPlain), id: "upper" }];
    const selection = new Map([["video", ids("tuned", "plain")], ["upper", ids("other-plain")]]);

    const on = batchToggleTrackSelectionChromaKey(rows, selection);

    expect(on).toMatchObject({ count: 3, enabled: true, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
    const [tunedOn, plainOn] = on.tracks[0].clips;
    expect(tunedOn.chromaKey).toEqual(tuned);
    expect(tunedOn.chromaKey).not.toBe(tuned);
    expect(plainOn.chromaKey).toEqual({ ...DEFAULT_CHROMA_KEY, enabled: true });
    expect(plainOn.chromaKey).not.toBe(DEFAULT_CHROMA_KEY);
    expect(plainOn.chromaKey).not.toBe(on.tracks[1].clips[0].chromaKey);
    expect(on.tracks[0].clips[2]).toBe(untouched);

    const off = batchToggleTrackSelectionChromaKey(on.tracks, selection);

    expect(off).toMatchObject({ count: 3, enabled: false });
    expect(off.tracks[0].clips[0].chromaKey).toEqual({ ...tuned, enabled: false });
    expect(off.tracks[0].clips[0].chromaKey).not.toBe(tunedOn.chromaKey);
    expect(off.tracks[0].clips[1].chromaKey).toEqual(DEFAULT_CHROMA_KEY);
    expect(off.tracks[0].clips[1].chromaKey).not.toBe(off.tracks[1].clips[0].chromaKey);
    expect(batchToggleTrackSelectionChromaKey(off.tracks, selection).tracks[0].clips[0].chromaKey).toEqual(tuned);
    expect(rows[0].clips[0]).toBe(original);
    expect(rows[0].clips[1]).toBe(plain);
    expect(original.chromaKey).toBe(tuned);
    expect(tuned.enabled).toBe(true);
    expect(plain.chromaKey).toBeUndefined();
    expect(otherPlain.chromaKey).toBeUndefined();
  });

  it("counts locked, non-video and compound clips without letting them decide the toggle", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const enabled = clip("enabled", 0, { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true } });
    const rows = [
      { ...row("video", compound), id: "locked", isLocked: true },
      row("audio", compound), row("bgm", clip("group")), row("video", compound, enabled),
    ];
    const blocked = new Map(rows.map(track => [track.id, ids("group", "stale")]));

    const skipped = batchToggleTrackSelectionChromaKey(rows, blocked);
    expect(skipped).toEqual({ tracks: rows, count: 0, enabled: false, skippedLocked: 1, skippedCompound: 1, skippedNonVideo: 2 });
    expect(skipped.tracks).toBe(rows);

    const result = batchToggleTrackSelectionChromaKey(rows, new Map([...blocked, ["video", ids("group", "enabled")]]));
    expect(result).toMatchObject({ count: 1, enabled: false, skippedLocked: 1, skippedCompound: 1, skippedNonVideo: 2 });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[3].clips[0]).toBe(compound);
    expect(result.tracks[3].clips[1].chromaKey?.enabled).toBe(false);
  });

  it.each([new Map(), new Map([["video", ids("stale")]])])("returns the original tracks for absent targets %s", selection => {
    const result = batchToggleTrackSelectionChromaKey(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, enabled: false, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch chroma key color cycle", () => {
  it("enables selected clips at green and cycles through all presets while preserving per-clip settings", () => {
    const tuned = { enabled: false, keyColor: "#FFFFFF", similarity: 11, smoothness: 22, spillSuppression: 33 };
    const original = clip("tuned", 0, { chromaKey: tuned });
    const untouched = clip("untouched");
    let rows = [row("video", original, untouched), { ...row("video", clip("plain")), id: "upper" }];
    const selection = new Map([["upper", ids("plain")], ["video", ids("tuned")]]);

    for (const [keyColor, colorLabel] of [
      ["#00FF00", "グリーン"], ["#0047FF", "ブルー"], ["#FF00FF", "マゼンタ"],
      ["#FFFFFF", "ホワイト"], ["#00FF00", "グリーン"],
    ]) {
      const result = batchCycleTrackSelectionChromaKeyColor(rows, selection);
      expect(result).toMatchObject({ count: 2, keyColor, colorLabel, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
      expect(result.tracks[0].clips[0].chromaKey).toEqual({ ...tuned, enabled: true, keyColor });
      expect(result.tracks[0].clips[1]).toBe(untouched);
      expect(result.tracks[1].clips[0].chromaKey).toEqual({ ...DEFAULT_CHROMA_KEY, enabled: true, keyColor });
      rows = result.tracks;
    }
    expect(original.chromaKey).toBe(tuned);
    expect(tuned.enabled).toBe(false);
  });

  it.each([
    [{ enabled: true }, "#0047FF", "ブルー"],
    [{ enabled: true, keyColor: "", color: "#0047FF" }, "#FF00FF", "マゼンタ"],
    [{ enabled: true, color: "#0047ff" }, "#FF00FF", "マゼンタ"],
    [{ enabled: true, keyColor: "#0047ff", color: "#FFFFFF" }, "#FF00FF", "マゼンタ"],
    [{ enabled: true, keyColor: "#123456" }, "#00FF00", "グリーン"],
  ] as const)("cycles from %j to %s", (chromaKey, keyColor, colorLabel) => {
    const rows = [row("video", clip("selected", 0, { chromaKey: chromaKey as TimelineClip["chromaKey"] }))];
    const result = batchCycleTrackSelectionChromaKeyColor(rows, new Map([["video", ids("selected")]]));
    expect(result).toMatchObject({ count: 1, keyColor, colorLabel });
    expect(result.tracks[0].clips[0].chromaKey).toMatchObject({
      ...DEFAULT_CHROMA_KEY, enabled: true, keyColor,
    });
  });

  it("uses the first eligible clip and preserves clips already at the next preset", () => {
    const green = clip("green", 0, { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true } });
    const blue = clip("blue", 0, { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true, keyColor: "#0047ff" } });
    const rows = [row("video", green, blue)];
    const result = batchCycleTrackSelectionChromaKeyColor(rows, new Map([["video", ids("blue", "green")]]));
    expect(result).toMatchObject({ count: 1, keyColor: "#0047FF", colorLabel: "ブルー" });
    expect(result.tracks[0].clips[0].chromaKey?.keyColor).toBe("#0047FF");
    expect(result.tracks[0].clips[1]).toBe(blue);
  });

  it("repairs missing and non-finite settings on a clip already at the next color", () => {
    const green = clip("green", 0, { chromaKey: { ...DEFAULT_CHROMA_KEY, enabled: true } });
    const incomplete = { enabled: true, keyColor: "#0047FF", similarity: NaN, smoothness: Infinity };
    const blue = clip("blue", 0, { chromaKey: incomplete as TimelineClip["chromaKey"] });
    const rows = [row("video", green, blue)];
    const result = batchCycleTrackSelectionChromaKeyColor(rows, new Map([["video", ids("green", "blue")]]));

    expect(result.count).toBe(2);
    expect(result.tracks[0].clips[1].chromaKey).toEqual({
      ...DEFAULT_CHROMA_KEY, enabled: true, keyColor: "#0047FF",
    });
  });

  it("counts and preserves locked, non-video and compound selections", () => {
    const chromaKey = { ...DEFAULT_CHROMA_KEY, enabled: true };
    const skipped = clip("skip", 0, { chromaKey });
    const compound = clip("skip", 0, { chromaKey, compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      { ...row("video", compound), id: "locked", isLocked: true },
      { ...row("audio", skipped), id: "locked-audio", isLocked: true },
      row("audio", compound), row("bgm", skipped), row("video", compound, clip("eligible")),
    ];
    const selection = new Map(rows.map(track => [track.id, ids("skip", "stale")]));
    const counts = { skippedLocked: 2, skippedCompound: 1, skippedNonVideo: 2 };

    const blocked = batchCycleTrackSelectionChromaKeyColor(rows, selection);
    expect(blocked).toStrictEqual({ tracks: rows, count: 0, ...counts });
    expect(blocked.tracks).toBe(rows);

    selection.get("video")?.add("eligible");
    const result = batchCycleTrackSelectionChromaKeyColor(rows, selection);
    expect(result).toMatchObject({ count: 1, keyColor: "#00FF00", colorLabel: "グリーン", ...counts });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[4].clips[0]).toBe(compound);
    expect(result.tracks[4].clips[1].chromaKey).toEqual(chromaKey);
  });
});

describe("batch blur cycle", () => {
  it("cycles a single video from off to gaussian to mosaic and back off", () => {
    const original = clip("selected");
    const rows = [row("video", original)];
    const selection = new Map([["video", ids("selected")]]);

    const gaussian = batchCycleTrackSelectionBlur(rows, selection);
    expect(gaussian).toMatchObject({ count: 1, blurLabel: "ぼかし" });
    expect(gaussian.tracks[0].clips[0].blur).toEqual(DEFAULT_CLIP_BLUR);
    const mosaic = batchCycleTrackSelectionBlur(gaussian.tracks, selection);
    expect(mosaic).toMatchObject({ count: 1, blurLabel: "モザイク" });
    expect(mosaic.tracks[0].clips[0].blur).toEqual({ ...DEFAULT_CLIP_BLUR, mode: "mosaic" });
    const off = batchCycleTrackSelectionBlur(mosaic.tracks, selection);
    expect(off).toMatchObject({ count: 1, blurLabel: "オフ" });
    expect(off.tracks[0].clips[0].blur).toBeUndefined();
    expect(rows[0].clips[0]).toBe(original);
    expect(original.blur).toBeUndefined();
  });

  it("uses the first selected clip in track and clip order and preserves individual blur settings", () => {
    const tuned = { mode: "mosaic", intensity: 37, target: "mask" } as const;
    const plain = clip("plain");
    const custom = clip("custom", 1, { blur: tuned });
    const alreadyGaussian = clip("existing", 2, { blur: { ...DEFAULT_CLIP_BLUR, intensity: 65 } });
    const untouched = clip("untouched", 3, { blur: tuned });
    const upper = { ...row("video", alreadyGaussian), id: "upper" };
    const rows = [row("video", plain, custom, untouched), upper];
    const selection = new Map([["upper", ids("existing")], ["video", ids("custom", "plain")]]);

    const gaussian = batchCycleTrackSelectionBlur(rows, selection);
    expect(gaussian).toMatchObject({ count: 2, blurLabel: "ぼかし" });
    expect(gaussian.tracks[0].clips.map(item => item.blur)).toEqual([DEFAULT_CLIP_BLUR, { ...tuned, mode: "gaussian" }, tuned]);
    expect(gaussian.tracks[0].clips[2]).toBe(untouched);
    expect(gaussian.tracks[1]).toBe(upper);
    expect(gaussian.tracks[1].clips[0]).toBe(alreadyGaussian);

    const mosaic = batchCycleTrackSelectionBlur(gaussian.tracks, selection);
    expect(mosaic).toMatchObject({ count: 3, blurLabel: "モザイク" });
    expect(mosaic.tracks[0].clips[1].blur).toEqual(tuned);
    expect(mosaic.tracks[1].clips[0].blur).toEqual({ ...DEFAULT_CLIP_BLUR, mode: "mosaic", intensity: 65 });
    const off = batchCycleTrackSelectionBlur(mosaic.tracks, selection);
    expect(off).toMatchObject({ count: 3, blurLabel: "オフ" });
    expect(off.tracks[0].clips.map(item => item.blur)).toEqual([undefined, undefined, tuned]);
    expect(off.tracks[1].clips[0].blur).toBeUndefined();
  });

  it.each([0, Number.NaN])("treats invalid intensity %s as off and clears it when turning off", intensity => {
    const invalid = clip("invalid", 0, { blur: { mode: "mosaic", intensity, target: "mask" } });
    const legacy = clip("legacy", 1, { blur: { mode: "gaussian", intensity: 120 } as TimelineClip["blur"] });
    const gaussian = batchCycleTrackSelectionBlur(
      [row("video", invalid, legacy)], new Map([["video", ids("invalid", "legacy")]]),
    );
    expect(gaussian).toMatchObject({ count: 2, blurLabel: "ぼかし" });
    expect(gaussian.tracks[0].clips.map(item => item.blur)).toEqual([DEFAULT_CLIP_BLUR, { ...DEFAULT_CLIP_BLUR, intensity: 100 }]);

    const mosaic = clip("mosaic", 0, { blur: { ...DEFAULT_CLIP_BLUR, mode: "mosaic" } });
    const plain = clip("plain");
    const off = batchCycleTrackSelectionBlur(
      [row("video", mosaic, invalid, plain)], new Map([["video", ids("mosaic", "invalid", "plain")]]),
    );
    expect(off).toMatchObject({ count: 2, blurLabel: "オフ" });
    expect(off.tracks[0].clips.map(item => item.blur)).toEqual([undefined, undefined, undefined]);
    expect(off.tracks[0].clips[2]).toBe(plain);
  });

  it("counts locked, compound and non-video clips without letting them determine the mode", () => {
    const blur = { ...DEFAULT_CLIP_BLUR, mode: "mosaic" } as const;
    const skipped = clip("skip", 0, { blur });
    const compound = clip("skip", 0, { blur, compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      { ...row("video", compound), id: "locked", isLocked: true },
      { ...row("audio", skipped), id: "locked-audio", isLocked: true },
      row("audio", skipped), row("bgm", skipped), row("text" as TimelineTrack["type"], skipped),
      row("video", compound, clip("eligible")),
    ];
    const selection = new Map(rows.map(track => [track.id, ids("skip", "stale")]));
    const counts = { skippedLocked: 2, skippedCompound: 1, skippedNonVideo: 3 };

    const blocked = batchCycleTrackSelectionBlur(rows, selection);
    expect(blocked).toEqual({ tracks: rows, count: 0, ...counts });
    expect(blocked.tracks).toBe(rows);
    selection.get("video")?.add("eligible");
    const result = batchCycleTrackSelectionBlur(rows, selection);
    expect(result).toMatchObject({ count: 1, blurLabel: "ぼかし", ...counts });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[5].clips[0]).toBe(compound);
    expect(result.tracks[5].clips[1].blur).toEqual(DEFAULT_CLIP_BLUR);
  });

  it.each([new Map(), new Map([["video", ids("stale")]])])("preserves tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionBlur(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch blur intensity cycle", () => {
  it("cycles off to 25, 50, 75, 100 and back to 25 percent", () => {
    const original = clip("selected");
    let rows = [row("video", original)];
    const selection = new Map([["video", ids("selected")]]);

    for (const intensity of [25, 50, 75, 100, 25]) {
      const result = batchCycleTrackSelectionBlurIntensity(rows, selection);
      expect(result).toMatchObject({ count: 1, intensity, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
      expect(result.tracks[0].clips[0].blur).toEqual({ ...DEFAULT_CLIP_BLUR, intensity });
      rows = result.tracks;
    }
    expect(original.blur).toBeUndefined();
  });

  it("uses track and clip order for the shared step and retains individual modes, targets and unchanged references", () => {
    const mosaicMask = { mode: "mosaic", intensity: 30, target: "mask" } as const;
    const mosaic = clip("mosaic", 0, { blur: mosaicMask });
    const off = clip("off", 1);
    const legacy = clip("legacy", 2, { blur: { mode: "gaussian", intensity: 50 } as TimelineClip["blur"] });
    const untouched = clip("untouched", 3, { blur: mosaicMask });
    const alreadyAtStep = clip("existing", 0, { blur: { ...mosaicMask, intensity: 50 } });
    const upper = { ...row("video", alreadyAtStep), id: "upper" };
    const rows = [row("video", mosaic, off, legacy, untouched), upper];
    const selection = new Map([["upper", ids("existing")], ["video", ids("off", "legacy", "mosaic")]]);

    const result = batchCycleTrackSelectionBlurIntensity(rows, selection);
    expect(result).toMatchObject({ count: 3, intensity: 50 });
    expect(result.tracks[0].clips.map(item => item.blur)).toEqual([
      { ...mosaicMask, intensity: 50 }, DEFAULT_CLIP_BLUR, DEFAULT_CLIP_BLUR, mosaicMask,
    ]);
    expect(result.tracks[0].clips[2]).not.toBe(legacy);
    expect(result.tracks[0].clips[3]).toBe(untouched);
    expect(result.tracks[1]).toBe(upper);
    expect(result.tracks[1].clips[0]).toBe(alreadyAtStep);
  });

  it.each([30, 90, 0])("cycles custom or invalid intensity %s from the sanitized value", intensity => {
    const blur = { mode: "mosaic", intensity, target: "mask" } as const;
    const rows = [row("video", clip("selected", 0, { blur }))];
    const expectedIntensity = intensity === 0 ? 25 : intensity === 30 ? 50 : 100;
    const result = batchCycleTrackSelectionBlurIntensity(rows, new Map([["video", ids("selected")]]));
    expect(result).toMatchObject({ count: 1, intensity: expectedIntensity });
    expect(result.tracks[0].clips[0].blur).toEqual({ ...(intensity === 0 ? DEFAULT_CLIP_BLUR : blur), intensity: expectedIntensity });
  });

  it("counts all skipped clips without using their intensity or changing their references", () => {
    const blur = { ...DEFAULT_CLIP_BLUR, intensity: 50 };
    const skipped = clip("skip", 0, { blur });
    const compound = clip("skip", 0, { blur, compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      { ...row("video", compound), id: "locked", isLocked: true },
      { ...row("audio", skipped), id: "locked-audio", isLocked: true },
      row("audio", skipped), row("bgm", skipped), row("video", compound, clip("eligible")),
    ];
    const selection = new Map(rows.map(track => [track.id, ids("skip", "stale")]));
    const counts = { skippedLocked: 2, skippedCompound: 1, skippedNonVideo: 2 };

    const blocked = batchCycleTrackSelectionBlurIntensity(rows, selection);
    expect(blocked).toStrictEqual({ tracks: rows, count: 0, ...counts });
    expect(blocked.tracks).toBe(rows);
    selection.get("video")?.add("eligible");
    const result = batchCycleTrackSelectionBlurIntensity(rows, selection);
    expect(result).toMatchObject({ count: 1, intensity: 25, ...counts });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[4].clips[0]).toBe(compound);
    expect(result.tracks[4].clips[1].blur).toEqual({ ...DEFAULT_CLIP_BLUR, intensity: 25 });
  });

  it.each([new Map(), new Map([["video", ids("stale")]])])("returns the original tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionBlurIntensity(tracks, selection);
    expect(result).toStrictEqual({ tracks, count: 0, skippedLocked: 0, skippedCompound: 0, skippedNonVideo: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch blur target toggle", () => {
  it("toggles from off to mask, then to clip and back to mask", () => {
    const original = clip("selected");
    const rows = [row("video", original)];
    const selection = new Map([["video", ids("selected")]]);
    const mask = batchToggleTrackSelectionBlurTarget(rows, selection);
    const whole = batchToggleTrackSelectionBlurTarget(mask.tracks, selection);
    const maskAgain = batchToggleTrackSelectionBlurTarget(whole.tracks, selection);

    expect(mask).toMatchObject({ count: 1, target: "mask", targetLabel: "マスク範囲", missingMaskCount: 1 });
    expect(mask.tracks[0].clips[0].blur).toEqual({ ...DEFAULT_CLIP_BLUR, target: "mask" });
    expect(whole).toMatchObject({ count: 1, target: "clip", targetLabel: "クリップ全体", missingMaskCount: 0 });
    expect(whole.tracks[0].clips[0].blur).toEqual(DEFAULT_CLIP_BLUR);
    expect(maskAgain).toMatchObject({ count: 1, target: "mask", missingMaskCount: 1 });
    expect(maskAgain.tracks[0].clips[0].blur).toEqual({ ...DEFAULT_CLIP_BLUR, target: "mask" });
    expect(original.blur).toBeUndefined();
  });

  it("uses track and clip order, preserves individual settings, and counts unchanged clips without a valid mask", () => {
    const mask = { id: "rectangle", shape: "rectangle", x: 10, y: 10, width: 50, height: 50, feather: 0, inverted: false } as const;
    const mosaic = { mode: "mosaic", intensity: 80, target: "clip" } as const;
    const first = clip("first", 0, { blur: mosaic, masks: [mask] });
    const invalid = clip("invalid", 1, { blur: { ...DEFAULT_CLIP_BLUR, intensity: 35 }, masks: [{ ...mask, width: NaN }] });
    const alreadyMask = clip("existing", 2, { blur: { ...mosaic, target: "mask" }, masks: [] });
    const untouched = clip("untouched");
    const upper = { ...row("video", alreadyMask), id: "upper" };
    const rows = [row("video", first, invalid, alreadyMask, untouched), upper];
    const selection = new Map([["upper", ids("existing")], ["video", ids("existing", "invalid", "first")]]);

    const region = batchToggleTrackSelectionBlurTarget(rows, selection);
    expect(region).toMatchObject({ count: 2, target: "mask", missingMaskCount: 3 });
    expect(region.tracks[0].clips[0].blur).toEqual({ ...mosaic, target: "mask" });
    expect(region.tracks[0].clips[0].masks).toBe(first.masks);
    expect(region.tracks[0].clips[1].blur).toEqual({ ...DEFAULT_CLIP_BLUR, intensity: 35, target: "mask" });
    expect(region.tracks[0].clips[2]).toBe(alreadyMask);
    expect(region.tracks[0].clips[3]).toBe(untouched);
    expect(region.tracks[1]).toBe(upper);

    const whole = batchToggleTrackSelectionBlurTarget(region.tracks, selection);
    expect(whole).toMatchObject({ count: 4, target: "clip", missingMaskCount: 0 });
    expect(whole.tracks[0].clips[0].blur).toEqual(mosaic);
    expect(whole.tracks[0].clips[0].masks).toBe(first.masks);
    expect(whole.tracks[0].clips[1].blur).toEqual({ ...DEFAULT_CLIP_BLUR, intensity: 35 });
  });

  it("counts all skipped clips without using their targets or changing their references", () => {
    const blur = { ...DEFAULT_CLIP_BLUR, target: "mask" } as const;
    const skipped = clip("skip", 0, { blur });
    const compound = clip("skip", 0, { blur, compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      { ...row("video", compound), id: "locked", isLocked: true },
      { ...row("audio", skipped), id: "locked-audio", isLocked: true },
      row("audio", skipped), row("bgm", skipped), row("video", compound, clip("eligible")),
    ];
    const selection = new Map(rows.map(track => [track.id, ids("skip", "stale")]));
    const counts = { skippedLocked: 2, skippedCompound: 1, skippedNonVideo: 2 };

    const blocked = batchToggleTrackSelectionBlurTarget(rows, selection);
    expect(blocked).toStrictEqual({ tracks: rows, count: 0, missingMaskCount: 0, ...counts });
    expect(blocked.tracks).toBe(rows);
    selection.get("video")?.add("eligible");
    const result = batchToggleTrackSelectionBlurTarget(rows, selection);
    expect(result).toMatchObject({ count: 1, target: "mask", missingMaskCount: 1, ...counts });
    rows.slice(0, -1).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[4].clips[0]).toBe(compound);
    expect(result.tracks[4].clips[1].blur).toEqual(blur);
  });
});

describe("batch noise reduction cycle", () => {
  it("cycles none, light, medium, strong and back to none across video, audio and BGM", () => {
    const untouched = clip("untouched");
    const originals = [clip("selected"), clip("selected", 0, { audioEq: { lowDb: 2, midDb: -1, highDb: 3 } }), clip("selected")];
    const rows = [row("video", untouched, originals[0]), row("audio", originals[1]), row("bgm", originals[2])];
    const selection = new Map(rows.map(track => [track.id, ids("selected")]));
    const [none, light, medium, strong] = AUDIO_NOISE_REDUCTION_PROFILES;

    let state = rows;
    for (const profile of [light, medium, strong, none]) {
      const result = batchCycleTrackSelectionNoiseReduction(state, selection);
      expect(result).toMatchObject({ count: 3, profileId: profile.id, profileLabel: profile.label, skippedLocked: 0, skippedCompound: 0 });
      const eqs = [result.tracks[0].clips[1].audioEq, result.tracks[1].clips[0].audioEq, result.tracks[2].clips[0].audioEq];
      expect(eqs).toEqual([profile.eq, profile.eq, profile.eq]);
      expect(new Set([profile.eq, ...eqs]).size).toBe(4);
      expect(result.tracks[0].clips[0]).toBe(untouched);
      state = result.tracks;
    }
    expect(rows[0].clips[1]).toBe(originals[0]);
    expect(rows[1].clips[0]).toBe(originals[1]);
    expect(rows[2].clips[0]).toBe(originals[2]);
    expect(originals.map(item => item.audioEq)).toEqual([undefined, { lowDb: 2, midDb: -1, highDb: 3 }, undefined]);
  });

  it.each([
    [{ lowDb: 2, midDb: -1, highDb: 3 }, "light"],
    [{ lowDb: -20, midDb: 3, highDb: -6 }, "none"],
  ] as const)("cycles from the first eligible clip's effective EQ %o to %s", (audioEq, nextId) => {
    const [, light, medium, strong] = AUDIO_NOISE_REDUCTION_PROFILES;
    const compound = clip("group", 0, { audioEq: light.eq, compound: { label: "group", clips: [clip("child")] } });
    const first = clip("first", 0, { audioEq });
    const second = clip("second", 0, { audioEq: medium.eq });
    const rows = [
      { ...row("audio", clip("locked", 0, { audioEq: strong.eq })), id: "locked", isLocked: true },
      row("video", compound, first, second), row("bgm", clip("bgm", 0, { audioEq: medium.eq })),
    ];
    const blocked = new Map([["locked", ids("locked", "stale")], ["video", ids("group")]]);
    const skipped = batchCycleTrackSelectionNoiseReduction(rows, blocked);
    expect(skipped).toEqual({ tracks: rows, count: 0, skippedLocked: 1, skippedCompound: 1 });
    expect(skipped.tracks).toBe(rows);

    const selection = new Map([["bgm", ids("bgm")], ...blocked, ["video", ids("second", "first", "group")]]);
    const result = batchCycleTrackSelectionNoiseReduction(rows, selection);
    expect(result).toMatchObject({ count: 3, profileId: nextId, skippedLocked: 1, skippedCompound: 1 });
    expect(result.tracks[0]).toBe(rows[0]);
    expect(result.tracks[1].clips[0]).toBe(compound);
    expect(result.tracks[1].clips[1].audioEq).toEqual(nextId === "light" ? light.eq : DEFAULT_AUDIO_EQ);
    expect(first.audioEq).toBe(audioEq);
  });

  it.each([new Map(), new Map([["video", ids("stale")]])])("returns the original tracks for absent targets %s", selection => {
    const result = batchCycleTrackSelectionNoiseReduction(tracks, selection);
    expect(result).toEqual({ tracks, count: 0, skippedLocked: 0, skippedCompound: 0 });
    expect(result.tracks).toBe(tracks);
  });
});

describe("batch audio finishing preset cycle", () => {
  it("cycles default settings through narration, BGM ducking, outdoor clean, reset and narration", () => {
    const originals = [row("video", clip("selected"))];
    const selection = new Map([["video", ids("selected")]]);
    const expected = [
      ["narration", "ナレーション"], ["bgm-duck", "BGMダッキング"], ["outdoor-clean", "環境音カット"],
      ["reset", "リセット"], ["narration", "ナレーション"],
    ];
    expect(matchAudioFinishingPreset(originals[0].clips[0])).toBe("reset");

    let rows = originals;
    for (const [presetId, presetLabel] of expected) {
      const result = batchCycleTrackSelectionAudioFinishingPreset(rows, selection);
      expect(result).toMatchObject({ count: 1, presetId, presetLabel, skippedLocked: 0, skippedCompound: 0 });
      expect(matchAudioFinishingPreset(result.tracks[0].clips[0])).toBe(presetId);
      rows = result.tracks;
    }
    expect(originals[0].clips[0].audioEq).toBeUndefined();
  });

  it("starts with narration for custom settings even when the EQ matches narration", () => {
    const custom = clip("custom", 0, { ...AUDIO_FINISHING_PRESETS[0].createPatch(), audioFadeOut: 2, volume: 0.7 });
    expect(matchAudioFinishingPreset(custom)).toBeNull();
    const result = batchCycleTrackSelectionAudioFinishingPreset([row("audio", custom)], new Map([["audio", ids("custom")]]));
    expect(result).toMatchObject({ count: 1, presetId: "narration" });
    expect(result.tracks[0].clips[0]).toEqual({ ...custom, ...AUDIO_FINISHING_PRESETS[0].createPatch() });
  });

  it("uses the first eligible clip in timeline order and gives every selected clip a fresh EQ object", () => {
    const untouched = clip("untouched");
    const [narration, ducking, outdoor] = AUDIO_FINISHING_PRESETS;
    const rows = [
      row("video", clip("first", 0, narration.createPatch()), untouched),
      row("audio", clip("second", 0, outdoor.createPatch())),
      row("bgm", clip("third")),
    ];
    const selection = new Map([["bgm", ids("third")], ["audio", ids("second")], ["video", ids("first")]]);
    const result = batchCycleTrackSelectionAudioFinishingPreset(rows, selection);
    expect(result).toMatchObject({ count: 3, presetId: "bgm-duck" });
    expect(result.tracks[0].clips[1]).toBe(untouched);
    expect(result.tracks.map(track => matchAudioFinishingPreset(track.clips[0]))).toEqual(Array(3).fill("bgm-duck"));

    const [videoEq, audioEq, bgmEq] = result.tracks.map(track => track.clips[0].audioEq!);
    expect(new Set([videoEq, audioEq, bgmEq]).size).toBe(3);
    videoEq.lowDb = 11;
    expect(audioEq).toEqual(ducking.createPatch().audioEq);
    expect(bgmEq).toEqual(ducking.createPatch().audioEq);
    expect(rows.map(track => track.clips[0].audioEq)).toEqual([
      narration.createPatch().audioEq, outdoor.createPatch().audioEq, undefined,
    ]);
  });

  it("counts locked mixer clips and compounds while ignoring text and adjustment tracks", () => {
    const compound = clip("group", 0, { compound: { label: "group", clips: [clip("child")] } });
    const rows = [
      { ...row("audio", clip("locked"), compound, clip("unselected")), isLocked: true },
      { ...row("text" as TimelineTrack["type"], clip("text")), isLocked: true },
      row("adjustment" as TimelineTrack["type"], clip("adjustment")),
      row("video", compound, clip("eligible")),
    ];
    const selection = new Map([
      ["audio", ids("locked", "group", "stale")], ["text", ids("text")],
      ["adjustment", ids("adjustment")], ["video", ids("group")],
    ]);
    const skipped = { skippedLocked: 2, skippedCompound: 1 };
    const blocked = batchCycleTrackSelectionAudioFinishingPreset(rows, selection);
    expect(blocked).toEqual({ tracks: rows, count: 0, ...skipped });
    expect(blocked.tracks).toBe(rows);

    selection.set("video", ids("group", "eligible"));
    const result = batchCycleTrackSelectionAudioFinishingPreset(rows, selection);
    expect(result).toMatchObject({ count: 1, presetId: "narration", ...skipped });
    rows.slice(0, 3).forEach((track, index) => expect(result.tracks[index]).toBe(track));
    expect(result.tracks[3].clips[0]).toBe(compound);
    expect(matchAudioFinishingPreset(result.tracks[3].clips[1])).toBe("narration");
  });
});

describe("batch edits", () => {
  it("disables a mixed selection and removes the flag when enabling all", () => {
    const off = clip("off", 0, { isDisabled: true });
    const rows = [row("video", off, clip("on")), { ...row("audio", clip("on")), isLocked: true }];
    const selected = ids("off", "on");
    const first = batchToggleClipsDisabled(rows, selected);
    expect(first).toMatchObject({ disabled: true, updatedCount: 1 });
    expect(first.tracks[0].clips[0]).toBe(off);
    expect(first.tracks[0].clips[1].isDisabled).toBe(true);
    expect(first.tracks[1]).toBe(rows[1]);
    const second = batchToggleClipsDisabled(first.tracks, selected);
    expect(second).toMatchObject({ disabled: false, updatedCount: 2 });
    for (const item of second.tracks[0].clips) expect(item).not.toHaveProperty("isDisabled");
    expect(off.isDisabled).toBe(true);
  });

  it("chooses one direction across tracks, ignoring locked and unselected copies of an ID", () => {
    const rows = [row("video", clip("x", 0, { isDisabled: true })), row("audio", clip("x"), clip("y")),
      { ...row("bgm", clip("x")), isLocked: true }];
    const selected = new Map([["video", ids("x")], ["audio", ids("y")], ["bgm", ids("x")]]);
    const first = batchToggleTrackSelectionDisabled(rows, selected);
    expect(first).toMatchObject({ disabled: true, count: 1 });
    expect(first.tracks[0]).toBe(rows[0]);
    expect(first.tracks[1].clips[0]).toBe(rows[1].clips[0]);
    expect(first.tracks[1].clips[1].isDisabled).toBe(true);
    expect(first.tracks[2]).toBe(rows[2]);
    const second = batchToggleTrackSelectionDisabled(first.tracks, selected);
    expect(second).toMatchObject({ disabled: false, count: 2 });
    expect(second.tracks[0].clips[0]).not.toHaveProperty("isDisabled");
    expect(second.tracks[1].clips[1]).not.toHaveProperty("isDisabled");
    const locked = batchToggleTrackSelectionDisabled(rows, new Map([["bgm", ids("x")]]));
    expect(locked).toMatchObject({ count: 0, disabled: false });
    expect(locked.tracks).toBe(rows);
  });

  it("duplicates only the forward selection on each track", () => {
    const result = applyTrackSelection(tracks, selectClipsFromPlayhead(tracks, 6), batchDuplicateClips);
    expect(result.count).toBe(2);
    expect(result.tracks[0].clips.at(-1)).toMatchObject({ id: "b_copy_1", timelineOffset: 7 });
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(result.tracks[2].clips.at(-1)).toMatchObject({ id: "d_copy_1", timelineOffset: 11 });
  });

  it.each([ids(), ids("gone")])("preserves references for no targets %s", selected => {
    const toggle = batchToggleClipsDisabled(tracks, selected);
    expect(toggle).toMatchObject({ updatedCount: 0, disabled: false });
    expect(toggle.tracks).toBe(tracks);
    expect(batchDeleteClips(tracks, selected, { ripple: true }).tracks).toBe(tracks);
    expect(batchShiftClips(tracks, selected, 1).tracks).toBe(tracks);
    expect(batchSetClipVolume(tracks, selected, 0).tracks).toBe(tracks);
    expect(batchSetClipSpeed(tracks, selected, 2).tracks).toBe(tracks);
  });

  it("deletes without shifting or copying unaffected clips", () => {
    const result = batchDeleteClips(tracks, ids("a", "d"));
    expect(result.deletedCount).toBe(2);
    expect(result.tracks[0].clips[0]).toBe(tracks[0].clips[1]);
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(result.tracks[2].clips).toEqual([]);
    expect(tracks[0].clips[0]).toBe(ramp);
  });

  it("sums earlier durations per track regardless of array order and clamps overlaps", () => {
    const video = row("video", clip("end", 12), clip("early"), clip("fast", 6, { speed: 4 }), ramp, clip("mid", 4));
    const audio = row("audio", clip("later", 2), clip("drop", 1), clip("same", 1));
    const result = batchDeleteClips([video, audio], ids("fast", "a", "drop"), { ripple: true });
    expect(result.deletedCount).toBe(3);
    expect(result.tracks.map(track => track.clips.map(c => c.timelineOffset))).toEqual([[9, 0, 2], [0, 1]]);
    expect(video.clips[0].timelineOffset).toBe(12);
    expect(result.tracks[0].clips[1]).toBe(video.clips[1]);
  });

  it.each([Infinity, -Infinity, NaN])("ignores nonfinite %s", value => {
    expect(batchShiftClips(tracks, ids("a"), value).tracks).toBe(tracks);
    expect(batchSetClipVolume(tracks, ids("a"), value).tracks).toBe(tracks);
    expect(batchSetClipSpeed(tracks, ids("a"), value).tracks).toBe(tracks);
  });

  it("moves independently, counts actual changes and clamps at zero", () => {
    expect(batchShiftClips(tracks, ids("a"), 0).tracks).toBe(tracks);
    const result = batchShiftClips(tracks, ids("a", "c"), -1.5);
    expect(result.movedCount).toBe(2);
    expect(result.tracks[0].clips[0].timelineOffset).toBe(0);
    expect(result.tracks[1].clips[0].timelineOffset).toBe(0.5);
    expect(batchShiftClips(result.tracks, ids("a"), -1).tracks).toBe(result.tracks);
    expect(ramp.timelineOffset).toBe(1);
  });

  it.each([[-1, 0], [0.5, 0.5], [3, 2]])("sets volume %s across media", (value, expected) => {
    const result = batchSetClipVolume(tracks, ids("b", "c", "d"), value);
    expect(result.updatedCount).toBe(3);
    expect(result.tracks.map(track => track.clips.at(-1)?.volume)).toEqual([expected, expected, expected]);
    expect(batchSetClipVolume(result.tracks, ids("b"), expected).tracks).toBe(result.tracks);
  });

  it.each([[-1, 0.25, 0.5], [10, 4, 2]])("limits constant speed %s and protects audio", (value, normal, nested) => {
    const group = clip("g", 0, { speedCurve: { name: "custom", points }, speedRamp: ramp.speedRamp,
      compound: { label: "group", clips: [clip("slow", 0, { speed: 0.125 }), clip("fast", 0, { speed: 8 })] } });
    const result = batchSetClipSpeed([row("video", ramp, group), ...tracks.slice(1)], ids("a", "g", "c", "d"), value);
    expect(result.updatedCount).toBe(2);
    expect(result.tracks[0].clips.map(c => c.speed)).toEqual([normal, nested]);
    expect(result.tracks[0].clips[1]).not.toHaveProperty("speedRamp");
    expect(result.tracks[0].clips[1]).not.toHaveProperty("speedCurve");
    expect(group.speedRamp).toBeDefined();
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(result.tracks[2]).toBe(tracks[2]);
  });

  it("scopes paste to selected tracks even when IDs repeat", () => {
    const rows = [row("video", clip("x")), row("audio", clip("x")), row("bgm", clip("y"))];
    const copied = clipAttributes.copyClipAttributes(clip("source", 0, { volume: 0, isFlippedH: true }));
    const result = applyTrackSelection(rows, new Map([["video", ids("x")], ["bgm", ids("y")]]),
      (subset, selected) => clipAttributes.pasteAttributesToTracks(subset, selected, copied, ["audio", "transform"]));
    expect(result.count).toBe(2);
    expect(result.tracks[0].clips[0].isFlippedH).toBe(true);
    expect(result.tracks[1]).toBe(rows[1]);
    expect(result.tracks[2].clips[0].volume).toBe(0);
    expect(result.tracks[2].clips[0].isFlippedH).toBeUndefined();
  });

  it("undoes one entire command at a time even after a recent edit", () => {
    const project: VideoProject = {
      id: "p", title: "t", videoUri: "file://a", thumbnailUri: null, duration: 15,
      createdAt: "", updatedAt: "", trimStart: 2, trimEnd: 6, filter: null, textOverlay: null,
      textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
    };
    const state: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, isLoading: false, activePanel: "none",
      past: [], future: [], historyRevision: 0, openRevision: 0, projectsRevision: 0, lastSyncAt: null,
    };
    const selection = new Map([["video", ids("a", "b")], ["audio", ids("c")]]);
    const shifted = editorReducer({ ...state, lastSyncAt: Date.now() }, { type: "UPDATE_TRACKS",
      updater: prev => applyTrackSelection(prev, selection, (subset, selected) => batchShiftClips(subset, selected, 0.5)).tracks });
    expect(shifted.past).toHaveLength(1);
    expect(shifted.currentProject?.tracks?.[1].clips[0].timelineOffset).toBe(2.5);
    const blended = editorReducer(shifted, { type: "UPDATE_TRACKS",
      updater: prev => batchCycleTrackSelectionBlendMode(prev, selection).tracks });
    expect(blended.past).toHaveLength(2);
    expect(blended.currentProject?.tracks?.[0].clips.map(item => item.blendMode)).toEqual(["multiply", "multiply"]);
    const deleted = editorReducer(blended, { type: "UPDATE_TRACKS",
      updater: prev => applyTrackSelection(prev, selection, batchDeleteClips).tracks });
    expect(deleted.past).toHaveLength(3);
    const restored = editorReducer(deleted, { type: "UNDO" });
    expect(restored.currentProject?.tracks).toEqual(blended.currentProject?.tracks);
    const unblended = editorReducer(restored, { type: "UNDO" });
    expect(unblended.currentProject?.tracks).toEqual(shifted.currentProject?.tracks);
    expect(editorReducer(unblended, { type: "UNDO" }).currentProject?.tracks).toEqual(tracks);
    expect(editorReducer(unblended, { type: "REDO" }).currentProject?.tracks).toEqual(blended.currentProject?.tracks);
    expect(editorReducer(restored, { type: "REDO" }).currentProject?.tracks).toEqual(deleted.currentProject?.tracks);
  });
});
