import { describe, expect, it } from "vitest";
import { CAPTION_STYLE_PRESETS, isTextOverlayVisibleAt } from "../lib/auto-captions";
import { CAPTION_ENTRANCE_PRESETS, evaluateTextAnimation } from "../lib/text-animation";
import {
  DEFAULT_COLOR_ADJUSTMENTS,
  LOUDNESS_PRESETS,
  TEXT_ANIMATION_PRESETS,
  TRANSITION_PRESETS,
  type ColorAdjustments,
  type TextOverlay,
  type TimelineClip,
  type TimelineTrack,
  type VideoProject,
} from "../lib/editor-context";
import { presetLooks } from "../lib/engine/looks";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan, PlanError } from "../lib/render-plan";
import {
  applySnsTemplate,
  getSnsTemplateById,
  SNS_STYLE_TEMPLATES,
  type ApplySnsTemplateOptions,
  type SnsStyleTemplate,
} from "../lib/sns-templates";

const T0 = "2026-01-01T00:00:00.000Z";
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GRADING_KEYS = Object.keys(DEFAULT_COLOR_ADJUSTMENTS) as (keyof ColorAdjustments)[];
const RENDER_SETTINGS: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

function makeClip(id: string, overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 4,
    trimStart: 0,
    trimEnd: 4,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...overrides,
  };
}

function makeTrack(
  id: string,
  type: TimelineTrack["type"],
  clips: TimelineClip[],
): TimelineTrack {
  return {
    id,
    type,
    label: id,
    clips,
    isMuted: false,
    isSolo: false,
    volume: 1,
    color: "#000000",
  };
}

function makeProject(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project-1",
    title: "Test Project",
    videoUri: "file:///c1.mp4",
    thumbnailUri: null,
    duration: 8,
    createdAt: T0,
    updatedAt: T0,
    trimStart: 0,
    trimEnd: 8,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [
      makeTrack("v1", "video", [
        makeClip("c1", { sourceUri: "file:///c1.mp4", timelineOffset: 0 }),
        makeClip("c2", { sourceUri: "file:///c2.mp4", timelineOffset: 4 }),
      ]),
      makeTrack("a1", "audio", [
        makeClip("a1-clip", { sourceUri: "file:///c1.mp4", duration: 8, trimEnd: 8 }),
      ]),
    ],
    aspectRatio: "16:9",
    ...overrides,
  };
}

function makeOverlay(id: string, overrides: Partial<TextOverlay> = {}): TextOverlay {
  return {
    id,
    text: `text-${id}`,
    fontSize: 24,
    color: "#FFFFFF",
    position: "bottom",
    bold: false,
    italic: false,
    x: 10,
    y: 82,
    rotation: 0,
    startTime: 0,
    endTime: 2,
    ...overrides,
  };
}

function apply(
  project: VideoProject,
  template: SnsStyleTemplate,
  options?: ApplySnsTemplateOptions,
): VideoProject {
  return { ...project, ...applySnsTemplate(project, template, options) };
}

const template = (id: string): SnsStyleTemplate => {
  const found = getSnsTemplateById(id);
  if (!found) throw new Error(`Missing template ${id}`);
  return found;
};

describe("SNS_STYLE_TEMPLATES", () => {
  it("exports the 6 curated templates with unique kebab-case IDs", () => {
    expect(SNS_STYLE_TEMPLATES).toHaveLength(6);
    const ids = SNS_STYLE_TEMPLATES.map(({ id }) => id);
    expect(ids).toEqual([
      "tiktok-karaoke",
      "cinematic-vlog",
      "youtube-explainer",
      "product-short",
      "reels-minimal",
      "square-sns-ad",
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(KEBAB);
    expect(getSnsTemplateById("tiktok-karaoke")).toBe(SNS_STYLE_TEMPLATES[0]);
    expect(getSnsTemplateById("does-not-exist")).toBeUndefined();
  });

  it.each(SNS_STYLE_TEMPLATES)("$id references only valid presets and metadata", (tpl) => {
    expect(tpl.id).toMatch(KEBAB);
    expect(tpl.name.trim().length).toBeGreaterThan(0);
    expect(tpl.category).toMatch(/^(shorts|vlog|youtube|promo)$/);
    expect(tpl.categoryLabel.trim().length).toBeGreaterThan(0);
    expect(tpl.summary.trim().length).toBeGreaterThan(0);
    expect(tpl.accentColor).toMatch(HEX_COLOR);
    expect(["9:16", "16:9", "1:1", "4:5"]).toContain(tpl.aspectRatio);

    if (tpl.filter !== null) {
      expect(presetLooks.has(tpl.filter.id), `unknown presetLooks id: ${tpl.filter.id}`).toBe(true);
      expect(tpl.filter.name.trim().length).toBeGreaterThan(0);
      expect(Number.isFinite(tpl.filter.intensity)).toBe(true);
      expect(tpl.filter.intensity).toBeGreaterThanOrEqual(0);
      expect(tpl.filter.intensity).toBeLessThanOrEqual(100);
      expect(tpl.filter.customLutData).toBeUndefined();
    }

    for (const [key, value] of Object.entries(tpl.colorAdjustments)) {
      expect(GRADING_KEYS).toContain(key);
      expect(typeof value).toBe("number");
      expect(Number.isFinite(value)).toBe(true);
      const min = key === "sharpness" || key === "fade" || key === "vignetteAmount" ? 0 : -100;
      expect(value).toBeGreaterThanOrEqual(min);
      expect(value).toBeLessThanOrEqual(100);
    }

    expect(["streaming", "podcast", "broadcast"]).toContain(tpl.loudnessTarget);
    expect(LOUDNESS_PRESETS.some(({ target }) => target === tpl.loudnessTarget)).toBe(true);

    if (tpl.transition) {
      expect(TRANSITION_PRESETS.some(({ type }) => type === tpl.transition?.type)).toBe(true);
      expect(tpl.transition.duration).toBeGreaterThan(0);
      expect(tpl.transition.duration).toBeLessThanOrEqual(2);
    }

    expect(
      CAPTION_STYLE_PRESETS.some(({ id }) => id === tpl.captionStyle.presetId),
      `unknown caption style: ${tpl.captionStyle.presetId}`,
    ).toBe(true);
    expect(
      CAPTION_ENTRANCE_PRESETS.some(({ id }) => id === tpl.captionStyle.entranceId),
      `unknown caption entrance: ${tpl.captionStyle.entranceId}`,
    ).toBe(true);

    if (tpl.captionStyle.wordHighlight) {
      const highlight = tpl.captionStyle.wordHighlight;
      expect(highlight.enabled).toBe(true);
      expect(highlight.activeColor).toMatch(HEX_COLOR);
      if (highlight.activeBackgroundColor !== undefined) {
        expect(highlight.activeBackgroundColor).toMatch(HEX_COLOR);
      }
    }

    if (tpl.titleCard) {
      expect(tpl.titleCard.text.trim().length).toBeGreaterThan(0);
      expect(tpl.titleCard.durationSec).toBeGreaterThan(0);
      expect(tpl.titleCard.y).toBeGreaterThanOrEqual(0);
      expect(tpl.titleCard.y).toBeLessThanOrEqual(100);
      expect(tpl.titleCard.fontSize).toBeGreaterThan(0);
      expect(tpl.titleCard.color).toMatch(HEX_COLOR);
      expect(typeof tpl.titleCard.bold).toBe("boolean");
      if (tpl.titleCard.animationIn) {
        expect(
          TEXT_ANIMATION_PRESETS.some(({ type }) => type === tpl.titleCard?.animationIn?.type),
        ).toBe(true);
        expect(tpl.titleCard.animationIn.duration).toBeGreaterThan(0);
      }
    }
  });

  it("covers the required aspect ratios, loudness targets, and categories", () => {
    const byId = new Map(SNS_STYLE_TEMPLATES.map((tpl) => [tpl.id, tpl]));
    expect(byId.get("tiktok-karaoke")?.aspectRatio).toBe("9:16");
    expect(byId.get("tiktok-karaoke")?.loudnessTarget).toBe("streaming");
    expect(byId.get("tiktok-karaoke")?.category).toBe("shorts");

    expect(byId.get("cinematic-vlog")?.aspectRatio).toBe("16:9");
    expect(byId.get("cinematic-vlog")?.loudnessTarget).toBe("streaming");
    expect(byId.get("cinematic-vlog")?.category).toBe("vlog");

    expect(byId.get("youtube-explainer")?.aspectRatio).toBe("16:9");
    expect(byId.get("youtube-explainer")?.loudnessTarget).toBe("podcast");
    expect(byId.get("youtube-explainer")?.category).toBe("youtube");

    expect(byId.get("product-short")?.aspectRatio).toBe("9:16");
    expect(byId.get("product-short")?.loudnessTarget).toBe("streaming");
    expect(byId.get("product-short")?.category).toBe("promo");

    expect(byId.get("reels-minimal")?.aspectRatio).toBe("4:5");
    expect(byId.get("reels-minimal")?.loudnessTarget).toBe("streaming");
    expect(byId.get("reels-minimal")?.category).toBe("shorts");

    expect(byId.get("square-sns-ad")?.aspectRatio).toBe("1:1");
    expect(byId.get("square-sns-ad")?.loudnessTarget).toBe("streaming");
    expect(byId.get("square-sns-ad")?.category).toBe("promo");
  });
});

describe("applySnsTemplate", () => {
  it("never mutates the project or template", () => {
    const project = deepFreeze(
      makeProject({
        filter: { id: "vivid", name: "ビビッド", intensity: 90, customLutData: "AAAA" },
        colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, fade: 50, temperature: 30 },
        textOverlays: [
          makeOverlay("caption-1", { isCaption: true, wordHighlight: { enabled: true, activeColor: "#FFFFFF" } }),
          makeOverlay("existing", { text: "既存" }),
        ],
      }),
    );
    const tpl = deepFreeze(JSON.parse(JSON.stringify(template("tiktok-karaoke"))) as SnsStyleTemplate);
    const beforeProject = JSON.stringify(project);
    const beforeTemplate = JSON.stringify(tpl);

    const updates = applySnsTemplate(project, tpl, { includeTitleCard: true });

    expect(JSON.stringify(project)).toBe(beforeProject);
    expect(JSON.stringify(tpl)).toBe(beforeTemplate);
    const updatedFilter = updates.filter as { id: string; name: string; intensity: number };
    expect(updatedFilter).not.toBe(tpl.filter);
    expect(updates.colorAdjustments).not.toBe(tpl.colorAdjustments);
    expect(updates.tracks).toBeDefined();
    expect(updates.tracks).not.toBe(project.tracks);
    expect(updates.textOverlays).not.toBe(project.textOverlays);
  });

  it("sets the aspect ratio and can skip it", () => {
    const project = makeProject();
    for (const tpl of SNS_STYLE_TEMPLATES) {
      const updates = applySnsTemplate(project, tpl);
      expect(updates.aspectRatio).toBe(tpl.aspectRatio);
    }
    const skipped = applySnsTemplate(project, template("reels-minimal"), { applyAspectRatio: false });
    expect(Object.prototype.hasOwnProperty.call(skipped, "aspectRatio")).toBe(false);
  });

  it("replaces custom LUT data and resets leftover color adjustments to neutral defaults", () => {
    const project = makeProject({
      filter: { id: "custom-lut", name: "My LUT", intensity: 80, customLutData: "AAAA" },
      colorAdjustments: {
        brightness: 90,
        contrast: 80,
        saturation: 70,
        exposure: 60,
        temperature: 50,
        highlights: 40,
        shadows: 30,
        sharpness: 20,
        fade: 10,
        vignetteAmount: 95,
      },
    });
    const tpl = template("tiktok-karaoke");
    const updates = applySnsTemplate(project, tpl);

    expect(updates.filter).toEqual({
      id: tpl.filter?.id,
      name: tpl.filter?.name,
      intensity: tpl.filter?.intensity,
    });
    expect(updates.filter).not.toBe(tpl.filter);
    expect(updates.filter && "customLutData" in updates.filter).toBe(false);
    expect(updates.colorAdjustments).toEqual({
      ...DEFAULT_COLOR_ADJUSTMENTS,
      ...tpl.colorAdjustments,
    });
    // Leftover values not specified by the template are reset to 0.
    expect(updates.colorAdjustments?.fade).toBe(0);
    expect(updates.colorAdjustments?.exposure).toBe(0);
    expect(updates.colorAdjustments?.vignetteAmount).toBe(0);
  });

  it("supports an original (null) filter template and skipping the look", () => {
    const project = makeProject({
      filter: { id: "warm", name: "ウォーム", intensity: 50 },
      colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, fade: 40 },
    });
    const originalTpl: SnsStyleTemplate = { ...template("reels-minimal"), filter: null };
    const updates = applySnsTemplate(project, originalTpl);
    expect(updates.filter).toBeNull();
    expect(updates.colorAdjustments).toEqual({
      ...DEFAULT_COLOR_ADJUSTMENTS,
      ...originalTpl.colorAdjustments,
    });

    const skipped = applySnsTemplate(project, template("reels-minimal"), { applyLook: false });
    expect(Object.prototype.hasOwnProperty.call(skipped, "filter")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(skipped, "colorAdjustments")).toBe(false);
  });

  it("applies loudness settings from LOUDNESS_PRESETS and can skip them", () => {
    const project = makeProject({
      loudnessSettings: { target: "broadcast", targetLUFS: -24, truePeakLimit: -2 },
    });
    const streaming = applySnsTemplate(project, template("tiktok-karaoke"));
    expect(streaming.loudnessSettings).toEqual({
      target: "streaming",
      targetLUFS: -14,
      truePeakLimit: -1,
    });

    const podcast = applySnsTemplate(project, template("youtube-explainer"));
    expect(podcast.loudnessSettings).toEqual({
      target: "podcast",
      targetLUFS: -16,
      truePeakLimit: -1.5,
    });

    const skipped = applySnsTemplate(project, template("tiktok-karaoke"), { applyLoudness: false });
    expect(Object.prototype.hasOwnProperty.call(skipped, "loudnessSettings")).toBe(false);
  });

  it("styles only caption overlays, preserving id/text/timing and leaving other overlays untouched", () => {
    const caption1 = makeOverlay("caption-1", {
      isCaption: true,
      text: "こんにちは",
      startTime: 1,
      endTime: 2.5,
      italic: true,
      outline: { color: "#FF0000", width: 9 },
      background: { color: "#000000", opacity: 0.5, paddingH: 2, paddingV: 2, borderRadius: 2 },
      animationIn: { type: "wave", duration: 0.9 },
      wordHighlight: { enabled: true, activeColor: "#123456" },
    });
    const caption2 = makeOverlay("caption-2", {
      text: "テスト",
      startTime: 3,
      endTime: 4,
      animationOut: { type: "fade-out", duration: 0.2 },
    });
    const regular = makeOverlay("title-1", {
      text: "既存タイトル",
      startTime: 0,
      endTime: 8,
      outline: { color: "#00FF00", width: 1 },
      animationIn: { type: "bounce", duration: 0.5 },
    });
    const project = makeProject({ textOverlays: [caption1, caption2, regular] });
    const tpl = template("tiktok-karaoke");
    const updates = applySnsTemplate(project, tpl);
    const styled = updates.textOverlays;
    expect(styled).toBeDefined();
    expect(styled).toHaveLength(3);

    for (const [index, original] of [caption1, caption2].entries()) {
      const next = styled![index];
      expect(next).not.toBe(original);
      expect(next.id).toBe(original.id);
      expect(next.text).toBe(original.text);
      expect(next.startTime).toBe(original.startTime);
      expect(next.endTime).toBe(original.endTime);
      expect(next.italic).toBe(original.italic);
      expect(next.color).toBe("#62FFE4");
      expect(next.fontSize).toBe(32);
      expect(next.bold).toBe(true);
      expect(next.y).toBe(80);
      expect(next.alignment).toBe("center");
      expect(next.outline).toEqual({ color: "#50209C", width: 3 });
      expect(next.background).toBeUndefined();
      expect(next.animationIn).toEqual({ type: "scale-up", duration: 0.25 });
      expect(next.wordHighlight).toEqual({
        enabled: true,
        activeColor: "#FFE600",
        activeBackgroundColor: "#111111",
      });
    }
    // Non-caption overlay is the exact same object and unchanged.
    expect(styled![2]).toBe(regular);
    // Original project captions remain untouched.
    expect(project.textOverlays[0]).toBe(caption1);
    expect(caption1.color).toBe("#FFFFFF");
    expect(caption1.animationIn).toEqual({ type: "wave", duration: 0.9 });
  });

  it("clears stale caption background/wordHighlight when a template does not use them", () => {
    const caption = makeOverlay("caption-1", {
      isCaption: true,
      background: { color: "#000000", opacity: 0.5, paddingH: 2, paddingV: 2, borderRadius: 2 },
      outline: { color: "#FFFFFF", width: 4 },
      wordHighlight: { enabled: true, activeColor: "#FFFFFF" },
      animationIn: { type: "scale-up", duration: 0.2 },
    });
    const project = makeProject({ textOverlays: [caption] });
    const updates = applySnsTemplate(project, template("cinematic-vlog"));
    const next = updates.textOverlays![0];

    expect(next.color).toBe("#FFFFFF");
    expect(next.fontSize).toBe(24);
    expect(next.bold).toBe(false);
    expect(next.y).toBe(84);
    expect(next.alignment).toBe("center");
    expect(next.background).toEqual({
      color: "#000000",
      opacity: 0.88,
      paddingH: 12,
      paddingV: 5,
      borderRadius: 4,
    });
    expect(Object.prototype.hasOwnProperty.call(next, "outline")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(next, "wordHighlight")).toBe(false);
    expect(next.animationIn).toEqual({ type: "fade-in", duration: 0.3 });
  });

  it("can skip caption styling", () => {
    const caption = makeOverlay("caption-1", { isCaption: true, color: "#ABCDEF" });
    const project = makeProject({ textOverlays: [caption] });
    const updates = applySnsTemplate(project, template("tiktok-karaoke"), { applyCaptions: false });
    expect(Object.prototype.hasOwnProperty.call(updates, "textOverlays")).toBe(false);
    expect(project.textOverlays[0]).toBe(caption);
  });

  it("clamps transitions on the primary video track only, leaving clip 0 and other tracks untouched", () => {
    const clip0 = makeClip("c0", {
      duration: 2,
      trimEnd: 2,
      transition: { type: "fade", duration: 0.9 },
    });
    const clip1 = makeClip("c1", { duration: 0.4, trimEnd: 0.4 });
    const clip2 = makeClip("c2", {
      duration: 2,
      trimEnd: 2,
      transition: { type: "flash", duration: 1 },
    });
    const clip3 = makeClip("c3", { duration: 0, trimEnd: 0 });
    const primary = makeTrack("v1", "video", [clip0, clip1, clip2, clip3]);
    const overlayVideo = makeTrack("v2", "video", [
      makeClip("ov0", { duration: 1, trimEnd: 1 }),
      makeClip("ov1", { duration: 1, trimEnd: 1 }),
    ]);
    const audio = makeTrack("a1", "audio", [
      makeClip("a0", { duration: 1, trimEnd: 1 }),
      makeClip("a1-clip", { duration: 1, trimEnd: 1 }),
    ]);
    const project = makeProject({ tracks: [primary, overlayVideo, audio] });
    const tpl = template("cinematic-vlog");
    expect(tpl.transition).toEqual({ type: "fade", duration: 0.6 });

    const updates = applySnsTemplate(project, tpl);
    expect(updates.tracks).toBeDefined();
    expect(updates.tracks).not.toBe(project.tracks);
    const nextTracks = updates.tracks!;
    expect(nextTracks[0].clips[0]).toBe(clip0);
    expect(nextTracks[0].clips[0].transition).toEqual({ type: "fade", duration: 0.9 });
    // c1 clamped to min(prev 2, cur 0.4) / 2 = 0.2, and to template duration 0.6.
    expect(nextTracks[0].clips[1].transition).toEqual({ type: "fade", duration: 0.2 });
    // c2 clamped to min(prev 0.4, cur 2) / 2 = 0.2.
    expect(nextTracks[0].clips[2].transition).toEqual({ type: "fade", duration: 0.2 });
    expect(nextTracks[0].clips[2].transition).not.toEqual(clip2.transition);
    // c3 has duration 0 and is left untouched.
    expect(nextTracks[0].clips[3]).toBe(clip3);
    // Other tracks keep their exact references.
    expect(nextTracks[1]).toBe(overlayVideo);
    expect(nextTracks[2]).toBe(audio);
    // Original track/clips are unchanged.
    expect(primary.clips[1].transition).toBeUndefined();

    const shortTemplate = template("tiktok-karaoke");
    const applied = applySnsTemplate(project, shortTemplate);
    // transition 0.2 <= 0.2 half-duration limit.
    expect(applied.tracks![0].clips[1].transition).toEqual({ type: "slide-left", duration: 0.2 });
  });

  it("clamps transition duration relative to neighboring clip lengths", () => {
    const project = makeProject({
      tracks: [
        makeTrack("v1", "video", [
          makeClip("c0", { duration: 4, trimEnd: 4 }),
          makeClip("c1", { duration: 1, trimEnd: 1 }),
          makeClip("c2", { duration: 1.2, trimEnd: 1.2 }),
        ]),
      ],
    });
    const tpl = template("cinematic-vlog"); // duration 0.6
    const updates = applySnsTemplate(project, tpl);
    const clips = updates.tracks![0].clips;
    expect(clips[1].transition?.duration).toBeLessThanOrEqual(Math.min(4, 1) / 2);
    expect(clips[1].transition?.duration).toBe(0.5);
    expect(clips[2].transition?.duration).toBeLessThanOrEqual(Math.min(1, 1.2) / 2);
    expect(clips[2].transition?.duration).toBe(0.5);
  });

  it("can skip transitions and handles missing template transitions", () => {
    const project = makeProject();
    const skipped = applySnsTemplate(project, template("tiktok-karaoke"), { applyTransitions: false });
    expect(Object.prototype.hasOwnProperty.call(skipped, "tracks")).toBe(false);

    const noTransition: SnsStyleTemplate = { ...template("tiktok-karaoke"), transition: undefined };
    const updates = applySnsTemplate(project, noTransition);
    expect(Object.prototype.hasOwnProperty.call(updates, "tracks")).toBe(false);
  });

  it("does not add a title card unless includeTitleCard is true", () => {
    const project = makeProject({ textOverlays: [] });
    expect(Object.prototype.hasOwnProperty.call(applySnsTemplate(project, template("tiktok-karaoke")), "textOverlays")).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(
        applySnsTemplate(project, template("tiktok-karaoke"), { includeTitleCard: false }),
        "textOverlays",
      ),
    ).toBe(false);

    const withTitle = applySnsTemplate(project, template("tiktok-karaoke"), { includeTitleCard: true });
    expect(withTitle.textOverlays).toHaveLength(1);
    const card = template("tiktok-karaoke").titleCard!;
    const overlay = withTitle.textOverlays![0];
    expect(overlay.id).toMatch(KEBAB);
    expect(overlay.text).toBe(card.text);
    expect(overlay.startTime).toBe(0);
    expect(overlay.endTime).toBe(card.durationSec);
    expect(overlay.y).toBe(card.y);
    expect(overlay.fontSize).toBe(card.fontSize);
    expect(overlay.color).toBe(card.color);
    expect(overlay.bold).toBe(card.bold);
    expect(overlay.animationIn).toEqual(card.animationIn);
    expect(overlay.animationIn).not.toBe(card.animationIn);
    expect(overlay.isCaption).not.toBe(true);
  });

  it("clamps the title card end time to the project duration", () => {
    const tpl = template("tiktok-karaoke");
    const card = tpl.titleCard!;
    const short = applySnsTemplate(makeProject({ duration: 1 }), tpl, { includeTitleCard: true });
    expect(short.textOverlays![0].endTime).toBe(1);

    const tiny = applySnsTemplate(makeProject({ duration: 0.2 }), tpl, { includeTitleCard: true });
    expect(tiny.textOverlays![0].endTime).toBe(0.2);

    const long = applySnsTemplate(makeProject({ duration: 30 }), tpl, { includeTitleCard: true });
    expect(long.textOverlays![0].endTime).toBe(card.durationSec);
  });

  it("appends a title card non-destructively and preserves existing overlays", () => {
    const caption = makeOverlay("caption-1", { isCaption: true });
    const existing = makeOverlay("existing-title", { text: "既存", startTime: 0, endTime: 8 });
    const project = makeProject({ textOverlays: [caption, existing] });
    const updates = applySnsTemplate(project, template("product-short"), {
      applyCaptions: false,
      includeTitleCard: true,
    });
    expect(updates.textOverlays).toHaveLength(3);
    expect(updates.textOverlays![0]).toBe(caption);
    expect(updates.textOverlays![1]).toBe(existing);
    expect(updates.textOverlays![2].text).toBe(template("product-short").titleCard!.text);
  });

  it("generates collision-free title card IDs and does not duplicate on re-apply", () => {
    const tpl = template("tiktok-karaoke");
    const baseId = `sns-title-${tpl.id}`;
    const project = makeProject({
      textOverlays: [makeOverlay(baseId, { text: "別の既存タイトル", startTime: 0, endTime: 3 })],
    });

    const once = apply(project, tpl, { includeTitleCard: true });
    expect(once.textOverlays).toHaveLength(2);
    const added = once.textOverlays![1];
    expect(added.id).not.toBe(baseId);
    expect(new Set(once.textOverlays!.map(({ id }) => id)).size).toBe(2);
    expect(added.text).toBe(tpl.titleCard!.text);

    const twice = apply(once, tpl, { includeTitleCard: true });
    expect(twice.textOverlays).toHaveLength(2);
    expect(twice.textOverlays!.map(({ id }) => id)).toEqual(once.textOverlays!.map(({ id }) => id));

    // Also idempotent when no collision exists.
    const empty = makeProject();
    const first = apply(empty, tpl, { includeTitleCard: true });
    const second = apply(first, tpl, { includeTitleCard: true });
    expect(second.textOverlays).toHaveLength(1);
    expect(second.textOverlays![0].id).toBe(baseId);
  });

  it("ignores includeTitleCard when the template has no titleCard", () => {
    const tpl: SnsStyleTemplate = { ...template("tiktok-karaoke"), titleCard: undefined };
    const updates = applySnsTemplate(makeProject(), tpl, { includeTitleCard: true });
    expect(Object.prototype.hasOwnProperty.call(updates, "textOverlays")).toBe(false);
  });

  it("supports disabling every option at once", () => {
    const project = makeProject({
      filter: { id: "warm", name: "ウォーム", intensity: 50 },
      colorAdjustments: { ...DEFAULT_COLOR_ADJUSTMENTS, saturation: 20 },
      textOverlays: [makeOverlay("caption-1", { isCaption: true })],
      loudnessSettings: { target: "streaming", targetLUFS: -14, truePeakLimit: -1 },
    });
    const updates = applySnsTemplate(project, template("tiktok-karaoke"), {
      applyAspectRatio: false,
      applyLook: false,
      applyLoudness: false,
      applyCaptions: false,
      applyTransitions: false,
      includeTitleCard: false,
    });
    expect(updates).toEqual({});
  });
});

describe("buildRenderPlan integration", () => {
  it("produces a valid RenderPlan for every template applied to a 2-clip project", () => {
    const project = makeProject({
      textOverlays: [
        makeOverlay("caption-1", {
          isCaption: true,
          text: "今日の動画",
          startTime: 0,
          endTime: 2,
        }),
        makeOverlay("existing-overlay", {
          text: "チャンネル登録よろしく",
          startTime: 2,
          endTime: 5,
        }),
      ],
    });

    for (const tpl of SNS_STYLE_TEMPLATES) {
      const applied = apply(project, tpl, { includeTitleCard: true });
      let plan: ReturnType<typeof buildRenderPlan> | undefined;
      expect(() => {
        plan = buildRenderPlan(applied, RENDER_SETTINGS);
      }, `${tpl.id} should produce a RenderPlan`).not.toThrow(PlanError);
      expect(plan?.videoLayers[0].segments.length).toBeGreaterThanOrEqual(2);
      expect(applied.textOverlays?.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("produces a valid RenderPlan even when transitions are clamped on very short clips", () => {
    const project = makeProject({
      duration: 0.4,
      tracks: [
        makeTrack("v1", "video", [
          makeClip("c1", { duration: 0.2, trimEnd: 0.2, timelineOffset: 0 }),
          makeClip("c2", { duration: 0.2, trimEnd: 0.2, timelineOffset: 0.2 }),
        ]),
      ],
    });
    for (const tpl of SNS_STYLE_TEMPLATES) {
      const applied = apply(project, tpl, { includeTitleCard: true });
      const expectedMax = 0.1;
      const transition = applied.tracks?.[0]?.clips[1]?.transition;
      if (tpl.transition) {
        expect(transition, tpl.id).toBeDefined();
        expect(transition!.duration, tpl.id).toBeLessThanOrEqual(expectedMax);
      }
      expect(() => buildRenderPlan(applied, RENDER_SETTINGS), tpl.id).not.toThrow(PlanError);
    }
  });

  it("leaves a 0.1s + 4s join unchanged when a template fade cannot fit", () => {
    const shortClip = makeClip("c1", { duration: 0.1, trimEnd: 0.1 });
    const longClip = makeClip("c2", { timelineOffset: 0.1 });
    const project = makeProject({ tracks: [makeTrack("v1", "video", [shortClip, longClip])] });
    const tpl = template("cinematic-vlog");

    const applied = apply(project, tpl);
    expect(applied.tracks).toBe(project.tracks);
    expect(buildRenderPlan(applied, RENDER_SETTINGS).videoLayers[0].segments[1].transitionIn).toBeUndefined();

    const authoredClip = { ...longClip, transition: { type: "fade", duration: 0.4 } } satisfies TimelineClip;
    const authored = makeProject({ tracks: [makeTrack("v1", "video", [shortClip, authoredClip])] });
    const appliedWithAuthored = apply(authored, tpl);
    expect(appliedWithAuthored.tracks).toBe(authored.tracks);
    expect(buildRenderPlan(appliedWithAuthored, RENDER_SETTINGS).videoLayers[0].segments[1].transitionIn).toEqual({
      type: "fade", durationSec: 0.4,
    });
  });

  it("applies a 0.1s fade to a 0.2s + 4s join in both the project and RenderPlan", () => {
    const project = makeProject({
      tracks: [
        makeTrack("v1", "video", [
          makeClip("c1", { duration: 0.2, trimEnd: 0.2, timelineOffset: 0.5 }),
          makeClip("c2", { timelineOffset: 0.7 }),
        ]),
      ],
    });
    const applied = apply(project, template("cinematic-vlog"));
    expect(applied.tracks![0].clips[1].transition).toEqual({ type: "fade", duration: 0.1 });
    expect(buildRenderPlan(applied, RENDER_SETTINGS).videoLayers[0].segments[1].transitionIn).toEqual({
      type: "fade", durationSec: 0.1,
    });
  });
});

describe("review blockers", () => {
  const karaoke = () => template("tiktok-karaoke");

  it("blocker1: never adds a title card past the end or without a positive duration", () => {
    const tiny = applySnsTemplate(makeProject({ duration: 0.2 }), karaoke(), { includeTitleCard: true });
    expect(tiny.textOverlays![0].endTime).toBe(0.2);
    for (const duration of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const updates = applySnsTemplate(makeProject({ duration }), karaoke(), { includeTitleCard: true });
      expect(Object.prototype.hasOwnProperty.call(updates, "textOverlays"), String(duration)).toBe(false);
    }
  });

  it("blocker2: clamps transitions to half of the trimmed, speed-adjusted clip length", () => {
    const project = makeProject({
      tracks: [
        makeTrack("v1", "video", [
          makeClip("c1", { duration: 10, trimStart: 0.5, trimEnd: 1.5, speed: 2 }),
          makeClip("c2", { duration: 10, trimEnd: 10, timelineOffset: 0.5 }),
        ]),
      ],
    });
    const updates = applySnsTemplate(project, template("cinematic-vlog"));
    expect(updates.tracks![0].clips[1].transition?.duration).toBe(0.25);
  });

  it("blocker3: pairs clips by timeline order without reordering the array", () => {
    const later = makeClip("later", { timelineOffset: 4 });
    const first = makeClip("first", { timelineOffset: 0 });
    const project = makeProject({ tracks: [makeTrack("v1", "video", [later, first])] });
    const updates = applySnsTemplate(project, template("cinematic-vlog"));
    const clips = updates.tracks![0].clips;
    expect(clips.map(({ id }) => id)).toEqual(["later", "first"]);
    expect(clips[1]).toBe(first);
    expect(clips[1].transition).toBeUndefined();
    expect(clips[0].transition).toEqual({ type: "fade", duration: 0.6 });
  });

  it("blocker4: keeps legacy single text in the render when a title card is added", () => {
    const legacy = makeOverlay("legacy-text", {
      text: "旧テキスト", fontSize: 30, color: "#FF0000", position: "top", bold: true, startTime: 1, endTime: 2,
    });
    const project = makeProject({
      duration: 4,
      trimEnd: 4,
      tracks: [makeTrack("v1", "video", [makeClip("c1"), makeClip("c2", { timelineOffset: 4 })])],
      textOverlay: legacy,
      textOverlays: [],
    });
    const before = buildRenderPlan(project, RENDER_SETTINGS).texts.find(({ text }) => text === "旧テキスト");
    expect(before).toMatchObject({ start: 0, end: 8 });

    // Same canvas as `before`, so the layer must be pixel-identical.
    const applied = apply(project, karaoke(), { applyAspectRatio: false, includeTitleCard: true });
    expect(applied.textOverlays).toHaveLength(2);
    expect(applied.textOverlays![0]).toMatchObject({ text: "旧テキスト", startTime: 0, endTime: 8 });
    const after = buildRenderPlan(applied, RENDER_SETTINGS).texts.find(({ text }) => text === "旧テキスト");
    expect({ ...after, id: undefined }).toEqual({ ...before, id: undefined });
    expect(apply(applied, karaoke(), { applyAspectRatio: false, includeTitleCard: true }).textOverlays).toEqual(applied.textOverlays);
  });

  it("blocker5: hides the title card after its end time in the preview", () => {
    const updates = applySnsTemplate(makeProject({ duration: 8 }), karaoke(), { includeTitleCard: true });
    const titleOverlay = updates.textOverlays![0];
    expect(titleOverlay.endTime).toBe(2.5);
    expect(isTextOverlayVisibleAt(titleOverlay, 1)).toBe(true);
    expect(isTextOverlayVisibleAt(titleOverlay, 5)).toBe(false);
    expect(evaluateTextAnimation(titleOverlay, 5).opacity).toBe(0);
  });
});
