/**
 * RenderPlan v2 slice 2 (look.lut33), JS builder side. SPEC .omc/plans/render-plan-v2-lut-spec.md sections 1, 2, 6.3.
 * Test-author RED suite written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
 *
 * Covered here: CL-01..CL-07, CL-09 (LUT part), CL-10..CL-12, LG-03, LG-04, XV-02.
 *
 * PENDING D1 (user decision, SPEC section 10): CL-08, the "omit the two declaration-only names" part of CL-09, the
 * sharpness/vignette part of LG-04 (colour controls + omit of all three look names). Insertion points are marked
 * `D1-INSERT` below. None of the tests here depends on how D1 is decided: every project in this file keeps
 * sharpness and vignetteAmount at 0 (or non-finite), which declares nothing under either answer.
 *
 * Baseline behaviour (accepted geometry candidate b383260): buildRenderPlan ignores `filter` and `colorAdjustments`, so
 * the CL tests fail on assertions while LG-03 / LG-04 / CL-05 / the "no look" halves of CL-04, CL-06 pass as guards.
 *
 * Inputs the baseline types cannot express (a string intensity, a NaN adjustment, the third argument, `luts`) are fed
 * through casts in the helpers below; nothing in the product is touched.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import { bakeLut } from "../lib/engine/lut";
import type { LutEffect } from "../lib/engine/lut";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";

type Omit3 = { omit?: readonly string[] | "v2" };
type BuildAny = (project: VideoProject, settings: ExportSettings, opts?: Omit3) => any;
const build = buildRenderPlan as unknown as BuildAny;

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const S_MEDIUM: ExportSettings = { quality: "medium", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "look fixture",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}
/** project() for inputs the types forbid (string intensity, NaN adjustments, ...). */
const P = (overrides: Record<string, unknown> = {}) => project(overrides as unknown as Partial<VideoProject>);

function clip(id: string, overrides: Record<string, unknown> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...overrides,
  } as TimelineClip;
}

function track(type: TimelineTrack["type"], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff", ...overrides };
}

function overlay(id: string, overrides: Partial<TextOverlay> = {}): TextOverlay {
  return {
    id, text: id, fontSize: 10, color: "#fff", position: "center", bold: false, italic: false,
    x: 25, y: 50, rotation: 0, startTime: 0, endTime: 10, ...overrides,
  };
}

const C = { top: 10, right: 20, bottom: 30, left: 35 };
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const segOf = (plan: any, index = 0) => plan.videoLayers[0].segments[index];

const ZERO_ADJ = {
  brightness: 0, contrast: 0, saturation: 0, exposure: 0, temperature: 0,
  highlights: 0, shadows: 0, sharpness: 0, fade: 0, vignetteAmount: 0,
};
const LUT_KEYS = ["brightness", "contrast", "saturation", "exposure", "temperature", "highlights", "shadows", "fade"] as const;
const adj = (overrides: Record<string, unknown> = {}) => ({ ...ZERO_ADJ, ...overrides });
const filt = (id: unknown, intensity: unknown = 100) => ({ id, name: typeof id === "string" ? id : "x", intensity });

/** One video track holding a single clip "c1"; `extra` overrides project fields (filter, colorAdjustments, ...). */
const one = (clipOptions: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, settings: ExportSettings = S) =>
  build(P({ tracks: [track("video", [clip("c1", clipOptions)])], ...extra }), settings);

const plainJson = () => JSON.stringify(one());
const lutIdOf = (plan: any): string => {
  const ids = Object.keys(plan.luts ?? {});
  expect(ids, "exactly one luts member").toHaveLength(1);
  return ids[0];
};
const decode = (data: string) => Buffer.from(data, "base64");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const node = (bytes: Uint8Array, r: number, g: number, b: number) => {
  const i = ((b * 33 + g) * 33 + r) * 3;
  return [bytes[i], bytes[i + 1], bytes[i + 2]];
};
const bakePreset = (presetId: string, intensity: number) => bakeLut([{ type: "preset", presetId, intensity }]);
const bakeColor = (params: Record<string, number>) => bakeLut([{ type: "color", params } as LutEffect]);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

/** A plan is exactly the plain plan: version 1, no requires, no look, no luts. */
function expectPlain(plan: any, label: string) {
  expect(JSON.stringify(plan), label).toBe(plainJson());
  expect(plan.version, label).toBe(1);
  expect(hasKey(plan, "requires"), label).toBe(false);
  expect(hasKey(plan, "luts"), label).toBe(false);
  expect(hasKey(segOf(plan), "look"), label).toBe(false);
}

describe("RenderPlan v2 look (CL)", () => {
  it("CL-01 a plain project stays version 1 with no look and no luts", () => {
    const plan = one();
    expect(plan.version).toBe(1);
    expect(hasKey(plan, "requires")).toBe(false);
    expect(hasKey(plan, "luts")).toBe(false);
    expect(hasKey(segOf(plan), "look")).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("look");
    expect(JSON.stringify(plan)).not.toContain("luts");
  });

  it("CL-01 filter warm 100 makes version 2 requiring only look.lut33", () => {
    const plan = one({}, { filter: filt("warm", 100) });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
    expect(hasKey(segOf(plan), "look")).toBe(true);
    expect(hasKey(plan, "luts")).toBe(true);
  });

  it("CL-01 with crop and flip the requires list is geom.crop, geom.flip, look.lut33 in that order", () => {
    const plan = one({ crop: C, isFlippedH: true }, { filter: filt("warm", 100) });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    expect(segOf(plan).geom).toStrictEqual({ crop: { t: 0.1, r: 0.2, b: 0.3, l: 0.35 }, flipH: true });
  });

  it("CL-01 flip only plus a colour control requires geom.flip and look.lut33", () => {
    const plan = one({ isFlippedV: true }, { colorAdjustments: adj({ contrast: 30 }) });
    expect(plan.requires).toStrictEqual(["geom.flip", "look.lut33"]);
  });

  describe("CL-02 canonical form", () => {
    const plan = () => one({ crop: C, isFlippedH: true }, { filter: filt("warm", 100) });

    it("root, segment and entry key orders", () => {
      const p = plan();
      expect(Object.keys(p)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts", "luts"]);
      expect(Object.keys(segOf(p))).toStrictEqual(
        ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "geom", "look"],
      );
      const entry = p.luts[lutIdOf(p)];
      expect(Object.keys(entry)).toStrictEqual(["size", "format", "data"]);
      expect(entry.size).toBe(33);
      expect(entry.format).toBe("u8rgb");
    });

    it("segment key order without geometry ends with look", () => {
      const p = one({}, { filter: filt("sepia", 100) });
      expect(Object.keys(segOf(p))).toStrictEqual(
        ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit", "look"],
      );
    });

    it("data is 143,748 Base64 characters without padding, and the id is the SHA-256 of the decoded bytes", () => {
      const p = plan();
      const id = lutIdOf(p);
      const { data } = p.luts[id];
      expect(typeof data).toBe("string");
      expect(data.length).toBe(143_748);
      expect(/^[A-Za-z0-9+/]+$/.test(data)).toBe(true);
      const bytes = decode(data);
      expect(bytes.length).toBe(107_811);
      expect(bytes.toString("base64")).toBe(data);
      expect(/^[0-9a-f]{64}$/.test(id)).toBe(true);
      expect(id).toBe(sha256(bytes));
    });

    it("look is exactly {lutId} and names the single luts member", () => {
      const p = plan();
      expect(segOf(p).look).toStrictEqual({ lutId: lutIdOf(p) });
      expect(Object.keys(segOf(p).look)).toStrictEqual(["lutId"]);
    });
  });

  describe("CL-03 each preset at 100 bakes to bakeLut of that single preset", () => {
    for (const presetId of ["vivid", "mono", "sepia", "warm", "cool", "dramatic", "fade"]) {
      it(presetId, () => {
        const plan = one({}, { filter: filt(presetId, 100) });
        const baked = bakePreset(presetId, 100);
        expect(plan.version).toBe(2);
        expect(plan.requires).toStrictEqual(["look.lut33"]);
        expect(lutIdOf(plan)).toBe(baked.lutId);
        expect(plan.luts[baked.lutId]).toStrictEqual({ size: 33, format: "u8rgb", data: baked.data });
        expect(segOf(plan).look).toStrictEqual({ lutId: baked.lutId });
      });
    }

    it("an intensity of 40 bakes at 40", () => {
      const plan = one({}, { filter: filt("warm", 40) });
      expect(lutIdOf(plan)).toBe(bakePreset("warm", 40).lutId);
    });
  });

  describe("CL-04 filter intensity", () => {
    for (const value of [0, -20, -0.5]) {
      it(`intensity ${value} leaves no look`, () => {
        expectPlain(one({}, { filter: filt("warm", value) }), `intensity ${value}`);
      });
    }

    const at100 = () => JSON.stringify(one({}, { filter: filt("warm", 100) }));
    const odd: [string, unknown][] = [
      ["150", 150],
      ["null", null],
      ["undefined", undefined],
      ["NaN", Number.NaN],
      ['"50"', "50"],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
    ];
    for (const [label, value] of odd) {
      it(`intensity ${label} exports as 100`, () => {
        const plan = one({}, { filter: filt("warm", value) });
        expect(plan.version).toBe(2);
        expect(JSON.stringify(plan)).toBe(at100());
        expect(lutIdOf(plan)).toBe(bakePreset("warm", 100).lutId);
      });
    }

    it("a filter object without an intensity key exports as 100", () => {
      const plan = one({}, { filter: { id: "warm", name: "warm" } });
      expect(JSON.stringify(plan)).toBe(at100());
    });
  });

  describe("CL-05 unusable filters give the plain plan and never throw", () => {
    const cases: [string, unknown][] = [
      ['id "noir"', filt("noir")],
      ['id "__proto__"', filt("__proto__")],
      ['id ""', filt("")],
      ["id 5", filt(5)],
      ["id null", filt(null)],
      ['filter "warm" (a string)', "warm"],
      ["filter 7", 7],
      ["filter []", []],
    ];
    for (const [label, filter] of cases) {
      it(label, () => {
        let plan: any;
        expect(() => {
          plan = one({}, { filter });
        }).not.toThrow();
        expectPlain(plan, label);
      });
    }
  });

  describe("CL-06 the eight colour controls", () => {
    for (const key of LUT_KEYS) {
      it(`${key} 40 makes a look equal to the bake of that single colour effect`, () => {
        const plan = one({}, { colorAdjustments: adj({ [key]: 40 }) });
        expect(plan.version, key).toBe(2);
        expect(plan.requires, key).toStrictEqual(["look.lut33"]);
        expect(lutIdOf(plan), key).toBe(bakeColor({ [key]: 40 }).lutId);
        expect(plan.luts[lutIdOf(plan)].data, key).toBe(bakeColor({ [key]: 40 }).data);
      });
    }

    it("negative values are honoured for the seven signed controls", () => {
      for (const key of LUT_KEYS.filter((name) => name !== "fade")) {
        const plan = one({}, { colorAdjustments: adj({ [key]: -40 }) });
        expect(lutIdOf(plan), key).toBe(bakeColor({ [key]: -40 }).lutId);
      }
    });

    it("values are clamped: exposure 300 is exposure 100, contrast -250 is -100, fade 500 is 100", () => {
      expect(JSON.stringify(one({}, { colorAdjustments: adj({ exposure: 300 }) })))
        .toBe(JSON.stringify(one({}, { colorAdjustments: adj({ exposure: 100 }) })));
      expect(lutIdOf(one({}, { colorAdjustments: adj({ exposure: 300 }) }))).toBe(bakeColor({ exposure: 100 }).lutId);
      expect(lutIdOf(one({}, { colorAdjustments: adj({ contrast: -250 }) }))).toBe(bakeColor({ contrast: -100 }).lutId);
      expect(lutIdOf(one({}, { colorAdjustments: adj({ fade: 500 }) }))).toBe(bakeColor({ fade: 100 }).lutId);
    });

    it("fade -10 is below its range and leaves no look", () => {
      expectPlain(one({}, { colorAdjustments: adj({ fade: -10 }) }), "fade -10");
    });

    const notFinite: [string, unknown][] = [
      ["NaN", Number.NaN],
      ["null", null],
      ['"10"', "10"],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
      ["undefined", undefined],
    ];
    for (const key of LUT_KEYS) {
      for (const [label, value] of notFinite) {
        it(`${key} = ${label} counts as 0`, () => {
          expectPlain(one({}, { colorAdjustments: adj({ [key]: value }) }), `${key}=${label}`);
        });
      }
    }

    it("a malformed control does not disturb a valid one", () => {
      const plan = one({}, { colorAdjustments: adj({ brightness: Number.NaN, contrast: 30, saturation: "10" }) });
      expect(lutIdOf(plan)).toBe(bakeColor({ contrast: 30 }).lutId);
    });

    it("all eight controls at once bake as one colour effect", () => {
      const params = { brightness: 5, contrast: 10, saturation: -15, exposure: 20, temperature: 25, highlights: -30, shadows: 35, fade: 40 };
      const plan = one({}, { colorAdjustments: adj(params) });
      expect(lutIdOf(plan)).toBe(bakeColor(params).lutId);
    });
  });

  it("CL-07 mono 100 plus temperature 50 stacks preset then colour: node (32,0,0) decodes to (70,54,38)", () => {
    const plan = one({}, { filter: filt("mono", 100), colorAdjustments: adj({ temperature: 50 }) });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["look.lut33"]);
    const id = lutIdOf(plan);
    const bytes = decode(plan.luts[id].data);
    expect(bytes.length).toBe(107_811);
    expect(node(bytes, 32, 0, 0)).toStrictEqual([70, 54, 38]);
    const stacked = bakeLut([
      { type: "preset", presetId: "mono", intensity: 100 },
      { type: "color", params: { temperature: 50 } },
    ]);
    expect(id).toBe(stacked.lutId);
  });

  // D1-INSERT CL-08: sharpness / vignetteAmount are declared as look.sharpness / look.vignette (or silently dropped).
  // Pending the user's answer to D1; see the final report for the exact tests.

  describe("CL-09 omit", () => {
    const tracks = () => [track("video", [clip("c1", { crop: C, isFlippedH: true, isFlippedV: true })])];
    const warm40 = () => filt("warm", 40);
    const colour = () => adj({ brightness: 10, contrast: -5 });

    it("omit look.lut33 on crop plus filter equals the same project with filter null", () => {
      const withFilter = build(P({ tracks: tracks(), filter: warm40() }), S, { omit: ["look.lut33"] });
      const without = build(P({ tracks: tracks(), filter: null }), S);
      expect(JSON.stringify(withFilter)).toBe(JSON.stringify(without));
      expect(withFilter.version).toBe(2);
      expect(withFilter.requires).toStrictEqual(["geom.crop", "geom.flip"]);
      expect(hasKey(withFilter, "luts")).toBe(false);
      expect(hasKey(segOf(withFilter), "look")).toBe(false);
      // Without the omit, the filter is really there, so the equality above is not vacuous.
      expect(build(P({ tracks: tracks(), filter: warm40() }), S).requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    });

    it("omit look.lut33 drops the colour controls too", () => {
      const withBoth = build(P({ tracks: tracks(), filter: warm40(), colorAdjustments: colour() }), S, { omit: ["look.lut33"] });
      const without = build(P({ tracks: tracks() }), S);
      expect(JSON.stringify(withBoth)).toBe(JSON.stringify(without));
      const onlyControls = build(P({ tracks: tracks(), colorAdjustments: colour() }), S, { omit: ["look.lut33"] });
      expect(JSON.stringify(onlyControls)).toBe(JSON.stringify(without));
    });

    it("omit look.lut33 on a project whose only feature is the look gives the v1 plain plan", () => {
      const plan = one({}, { filter: warm40(), colorAdjustments: colour() });
      expect(plan.version).toBe(2);
      const omitted = build(P({ tracks: [track("video", [clip("c1")])], filter: warm40(), colorAdjustments: colour() }), S, { omit: ["look.lut33"] });
      expect(JSON.stringify(omitted)).toBe(plainJson());
      expect(omitted.version).toBe(1);
    });

    it("omit geometry names keeps the look and equals the project without geometry", () => {
      const omitted = build(P({ tracks: tracks(), filter: warm40() }), S, { omit: ["geom.crop", "geom.flip"] });
      const expected = build(P({ tracks: [track("video", [clip("c1")])], filter: warm40() }), S);
      expect(JSON.stringify(omitted)).toBe(JSON.stringify(expected));
      expect(omitted.requires).toStrictEqual(["look.lut33"]);
    });

    it('omit "v2" equals the fully stripped project (no crop, no flips, no filter, no controls)', () => {
      const plan = build(P({ tracks: tracks(), filter: warm40(), colorAdjustments: colour() }), S, { omit: "v2" });
      const stripped = build(P({ tracks: [track("video", [clip("c1")])] }), S);
      expect(JSON.stringify(plan)).toBe(JSON.stringify(stripped));
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);
      expect(hasKey(plan, "luts")).toBe(false);
    });

    it("omit [] and unknown names (including the old look.lut) change nothing", () => {
      const expected = JSON.stringify(build(P({ tracks: tracks(), filter: warm40() }), S));
      expect(JSON.stringify(build(P({ tracks: tracks(), filter: warm40() }), S, { omit: [] }))).toBe(expected);
      expect(JSON.stringify(build(P({ tracks: tracks(), filter: warm40() }), S, { omit: ["look.lut", "look", "adjustment"] }))).toBe(expected);
      expect(JSON.stringify(build(P({ tracks: tracks(), filter: warm40() }), S, {}))).toBe(expected);
    });
    // D1-INSERT CL-09b: omit of look.sharpness / look.vignette equals those sliders at 0. Pending D1.
  });

  describe("CL-10 the look is project level", () => {
    const multi = (extra: Record<string, unknown> = {}) =>
      P({
        videoUri: "file:///main.mp4",
        textOverlays: [overlay("caption", { text: "caption", startTime: 1, endTime: 5 })],
        tracks: [
          track("video", [
            clip("a", { trimEnd: 4 }),
            clip("b", { timelineOffset: 4, trimEnd: 4, isFlippedH: true }),
            clip("c", { timelineOffset: 8, trimEnd: 2 }),
          ], { id: "video" }),
          track("audio", [clip("a-audio", { sourceUri: "file:///a.mp4", volume: 0.5 })], { id: "audio" }),
          track("bgm", [clip("bgm", { duration: 20, trimStart: 3, trimEnd: 19, speed: 2, timelineOffset: 2 })], { id: "bgm" }),
        ],
        ...extra,
      });

    it("three clips (one flipped): every video segment has the same look and luts has one key", () => {
      const plain = build(multi(), S);
      const plan = build(multi({ filter: filt("warm", 60), colorAdjustments: adj({ contrast: 20 }) }), S);
      const segments = plan.videoLayers[0].segments;
      expect(segments).toHaveLength(3);
      const id = lutIdOf(plan);
      for (const segment of segments) expect(segment.look).toStrictEqual({ lutId: id });
      expect(Object.keys(plan.luts)).toStrictEqual([id]);
      expect(plan.requires).toStrictEqual(["geom.flip", "look.lut33"]);
      expect(id).toBe(bakeLut([
        { type: "preset", presetId: "warm", intensity: 60 },
        { type: "color", params: { contrast: 20 } },
      ]).lutId);

      expect(plain.audioLayers.length).toBeGreaterThan(0);
      expect(plain.texts.length).toBeGreaterThan(0);
      for (const layer of plan.audioLayers) {
        for (const segment of layer.segments) expect(hasKey(segment, "look")).toBe(false);
      }
      expect(plan.output).toStrictEqual(plain.output);
      expect(plan.audioLayers).toStrictEqual(plain.audioLayers);
      expect(plan.texts).toStrictEqual(plain.texts);

      const stripped = structuredClone(plan.videoLayers);
      for (const layer of stripped) for (const segment of layer.segments) delete segment.look;
      expect(stripped).toStrictEqual(plain.videoLayers);
    });

    it("the legacy path without tracks carries the look on its single segment", () => {
      const plain = build(P({ tracks: [] }), S);
      const plan = build(P({ tracks: [], filter: filt("cool", 100) }), S);
      expect(plan.version).toBe(2);
      expect(plan.requires).toStrictEqual(["look.lut33"]);
      expect(plan.videoLayers[0].segments).toHaveLength(1);
      expect(segOf(plan).uri).toBe("file:///legacy.mp4");
      expect(segOf(plan).look).toStrictEqual({ lutId: bakePreset("cool", 100).lutId });
      expect(Object.keys(plan.luts)).toHaveLength(1);
      expect(plan.output).toStrictEqual(plain.output);
      expect(plan.audioLayers).toStrictEqual(plain.audioLayers);
      expect(plan.texts).toStrictEqual(plain.texts);
    });

    it("a fully covered clip emits no segment and does not change the single look", () => {
      const plan = build(P({
        filter: filt("sepia", 100),
        tracks: [track("video", [clip("cover"), clip("buried", { timelineOffset: 1, trimEnd: 5 })])],
      }), S);
      expect(plan.videoLayers[0].segments.map((s: any) => s.clipId)).toStrictEqual(["cover"]);
      expect(Object.keys(plan.luts)).toHaveLength(1);
    });
  });

  describe("CL-11 / LG-03 colour controls that bake nothing give the plain plan", () => {
    const filters: [string, unknown][] = [
      ["filter null", null],
      ["filter original", filt("original", 100)],
      ["filter vivid at 0", filt("vivid", 0)],
      ["filter with an unknown id", filt("noir", 100)],
    ];
    for (const [label, filter] of filters) {
      it(label, () => expectPlain(one({}, { filter }), label));
    }

    const adjustments: [string, Record<string, unknown>][] = [
      ["adjustments absent", {}],
      ["adjustments default", { colorAdjustments: adj() }],
      ["adjustments all NaN", { colorAdjustments: Object.fromEntries(Object.keys(ZERO_ADJ).map((key) => [key, Number.NaN])) }],
      ["adjustments {brightness: 0.001} bake the identity table", { colorAdjustments: adj({ brightness: 0.001 }) }],
      ["adjustments null", { colorAdjustments: null }],
    ];
    for (const [label, extra] of adjustments) {
      it(label, () => expectPlain(one({}, extra), label));
    }

    it("a no-op filter next to a no-op control is still the plain plan", () => {
      expectPlain(one({}, { filter: filt("original"), colorAdjustments: adj({ brightness: 0.001 }) }), "combined");
    });

    it("a multi-clip project with only no-op controls equals the same project without them", () => {
      const tracks = () => [track("video", [clip("a", { trimEnd: 4 }), clip("b", { timelineOffset: 4, trimEnd: 4 })]), track("audio", [clip("m")])];
      const plain = JSON.stringify(build(P({ tracks: tracks(), textOverlays: [overlay("t")] }), S_MEDIUM));
      const noop = JSON.stringify(build(P({
        tracks: tracks(), textOverlays: [overlay("t")], filter: filt("original"), colorAdjustments: adj({ brightness: 0.001 }),
      }), S_MEDIUM));
      expect(noop).toBe(plain);
    });
  });

  describe("CL-12 serialisation and purity", () => {
    const lookProject = () => P({
      filter: filt("warm", 70),
      colorAdjustments: adj({ saturation: 20 }),
      tracks: [track("video", [clip("c1", { crop: C, isFlippedH: true }), clip("c2", { timelineOffset: 10, isFlippedV: true })])],
    });

    it("round-trips through JSON unchanged", () => {
      const plan = build(lookProject(), S);
      expect(plan.version).toBe(2);
      expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    });

    it("has no null and no undefined-valued keys in videoLayers and luts", () => {
      const plan = build(lookProject(), S);
      // Structural walk: a text search of the Base64 payload could match "null" by chance.
      const nullish = (value: unknown): boolean =>
        value === null || value === undefined ||
        (typeof value === "object" && Object.values(value as object).some(nullish));
      expect(nullish(plan.videoLayers)).toBe(false);
      expect(nullish(plan.luts)).toBe(false);
      expect(JSON.stringify(plan.videoLayers)).not.toContain("null");
      expect(JSON.stringify(plan.videoLayers)).not.toContain("undefined");
      for (const key of Object.keys(plan)) expect([key, plan[key] === undefined]).toStrictEqual([key, false]);
      for (const segment of plan.videoLayers[0].segments) {
        for (const [key, value] of Object.entries(segment)) expect([key, value === undefined]).toStrictEqual([key, false]);
      }
      for (const entry of Object.values<any>(plan.luts)) {
        for (const [key, value] of Object.entries(entry)) expect([key, value === undefined]).toStrictEqual([key, false]);
      }
    });

    it("does not throw on a deeply frozen project and does not mutate it", () => {
      const input = deepFreeze(lookProject());
      const before = JSON.stringify(input);
      expect(() => build(input, S)).not.toThrow();
      expect(() => build(input, S, { omit: ["look.lut33"] })).not.toThrow();
      expect(() => build(input, S, { omit: "v2" })).not.toThrow();
      expect(JSON.stringify(input)).toBe(before);
      expect(build(input, S).requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    });

    it("two calls produce equal plans", () => {
      const input = lookProject();
      expect(build(input, S)).toStrictEqual(build(input, S));
      expect(JSON.stringify(build(input, S))).toBe(JSON.stringify(build(input, S)));
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Regression guard on the accepted geometry candidate (LG-04)
// ---------------------------------------------------------------------------------------------

type Golden = { name: string; project: VideoProject; settings: ExportSettings; planJson: string };
function loadGeomGoldens(): { candidate: string; entries: Golden[] } {
  const file = join(__dirname, "fixtures", "plan-v2-geom-golden.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(
      `plan-v2-geom-golden.json is missing (${file}). It is captured from the unmodified accepted candidate b383260 ` +
        `(shape {candidate, entries:[{name, project, settings, planJson}]}): ${String(error)}`,
    );
  }
  return JSON.parse(text);
}

describe("geometry-only plans stay byte-identical (LG-04)", () => {
  const colouredCopy = (source: VideoProject): VideoProject =>
    P({
      ...(source as unknown as Record<string, unknown>),
      filter: filt("warm", 40),
      colorAdjustments: adj({ brightness: 10, contrast: 20, saturation: -20, temperature: 40, fade: 20 }),
    });

  it("LG-04 the fixture holds at least 8 distinct captured plans from the candidate", () => {
    const { candidate, entries } = loadGeomGoldens();
    expect(candidate).toBe("b38326033801aaf1a12395ebeda71b7efd0b95d7");
    expect(entries.length).toBeGreaterThanOrEqual(8);
    expect(new Set(entries.map((entry) => entry.name)).size).toBe(entries.length);
    for (const entry of entries) {
      expect(typeof entry.planJson, entry.name).toBe("string");
      const golden = JSON.parse(entry.planJson);
      expect(hasKey(golden, "luts"), `${entry.name}: golden has no luts`).toBe(false);
      expect(golden.requires ?? [], `${entry.name}: golden does not require look.lut33`).not.toContain("look.lut33");
      for (const layer of golden.videoLayers) {
        for (const segment of layer.segments) expect(hasKey(segment, "look"), `${entry.name}: golden segment has no look`).toBe(false);
      }
      // The captured projects predate colour export: a project that carried a filter or controls would
      // legitimately change its plan, so the byte comparison below would be meaningless.
      const source = entry.project as unknown as Record<string, unknown>;
      expect(source.filter ?? null, `${entry.name}: golden projects must carry no filter`).toBeNull();
      expect(source.colorAdjustments === undefined || source.colorAdjustments === null, `${entry.name}: golden projects must carry no colorAdjustments`).toBe(true);
    }
    expect(entries.some((entry) => JSON.parse(entry.planJson).version === 2), "at least one golden is a v2 geometry plan").toBe(true);
  });

  it("LG-04 buildRenderPlan reproduces every golden byte for byte", () => {
    const { entries } = loadGeomGoldens();
    expect(entries.length).toBeGreaterThanOrEqual(8);
    for (const { name, project: p, settings, planJson } of entries) {
      expect(JSON.stringify(build(p, settings)), `${name} (plain)`).toBe(planJson);
    }
  });

  it("LG-04 with a filter and colour controls added, omit look.lut33 gives the golden bytes again", () => {
    const { entries } = loadGeomGoldens();
    for (const { name, project: p, settings, planJson } of entries) {
      expect(JSON.stringify(build(colouredCopy(p), settings, { omit: ["look.lut33"] })), `${name} (omit look.lut33)`).toBe(planJson);
      expect(JSON.stringify(build(colouredCopy(p), settings, { omit: ["look.lut33", "geom.crop", "geom.flip"] })), `${name} (omit look.lut33 + geometry)`)
        .toBe(JSON.stringify(build(colouredCopy(p), settings, { omit: "v2" })));
    }
  });

  it("LG-04 the colour controls really take effect without omit (the byte equality above is not vacuous)", () => {
    const { entries } = loadGeomGoldens();
    for (const { name, project: p, settings, planJson } of entries) {
      const plan = build(colouredCopy(p), settings);
      expect(JSON.stringify(plan), name).not.toBe(planJson);
      expect(plan.version, name).toBe(2);
      expect(plan.requires, name).toContain("look.lut33");
      expect(Object.keys(plan.luts), name).toHaveLength(1);
      for (const layer of plan.videoLayers) {
        for (const segment of layer.segments) expect(segment.look, name).toStrictEqual({ lutId: Object.keys(plan.luts)[0] });
      }
      // Removing the look from the coloured plan leaves exactly the geometry plan.
      const parsed = JSON.parse(JSON.stringify(plan));
      delete parsed.luts;
      for (const layer of parsed.videoLayers) for (const segment of layer.segments) delete segment.look;
      parsed.requires = parsed.requires.filter((feature: string) => feature !== "look.lut33");
      const golden = JSON.parse(planJson);
      if (parsed.requires.length === 0) {
        delete parsed.requires;
        parsed.version = 1;
      }
      expect(parsed, `${name}: coloured plan minus the look`).toStrictEqual(golden);
    }
  });
  // D1-INSERT LG-04b: colour controls including sharpness/vignetteAmount plus omit of all three look names. Pending D1.
});

// ---------------------------------------------------------------------------------------------
// Cross-implementation vector (XV-02)
// ---------------------------------------------------------------------------------------------

type Blobs = Record<string, { id: string; data?: string }>;
function loadLookVectors(): { blobs: Blobs; parse: { id: string; plan: string }[] } {
  const file = join(__dirname, "..", "modules", "native-export", "test-vectors", "look-v2.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`look-v2.json is missing (${file}). Generate it first: node scripts/gen-look-vectors.mjs. ${String(error)}`);
  }
  return JSON.parse(text);
}

/** Placeholder expansion shared in spirit with the Swift and Kotlin harnesses (SPEC 6.1). */
function expandTemplate(template: string, blobs: Blobs): string {
  return template.replace(
    /\{\{([A-Za-z][A-Za-z0-9]*)\.(id|ID|data)(?::(drop4|add4|set\((\d+),(.)\)))?\}\}/g,
    (_match, name: string, field: string, mod: string | undefined, index: string | undefined, character: string | undefined) => {
      const blob = blobs[name];
      if (!blob) throw new Error(`unknown blob ${name}`);
      if (field === "id") return blob.id;
      if (field === "ID") return blob.id.toUpperCase();
      if (typeof blob.data !== "string") throw new Error(`blob ${name} has no data`);
      let data = blob.data;
      if (mod === "drop4") data = data.slice(0, -4);
      else if (mod === "add4") data += "AAAA";
      else if (mod && index !== undefined && character !== undefined) data = data.slice(0, Number(index)) + character + data.slice(Number(index) + 1);
      return data;
    },
  );
}

describe("cross-implementation vector (XV)", () => {
  it("XV-02 the JS plan for crop C + flipH + warm 40 equals the expanded plan of vector LV-01, as object and as text", () => {
    const { blobs, parse } = loadLookVectors();
    const lv01 = parse.find((vector) => vector.id === "LV-01");
    expect(lv01, "LV-01 must exist in look-v2.json").toBeDefined();
    const expanded = expandTemplate(lv01!.plan, blobs);
    expect(expanded).not.toContain("{{");

    // The native base plan is 1280x720, so this case uses the medium preset (as XV-01 does).
    const plan = build(
      P({
        filter: filt("warm", 40),
        tracks: [track(
          "video",
          [clip("c1", { duration: 1, trimEnd: 1, crop: C, isFlippedH: true })],
          { isMuted: true },
        )],
      }),
      S_MEDIUM,
    );
    expect(plan).toStrictEqual(JSON.parse(expanded));
    expect(JSON.stringify(plan)).toBe(expanded);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    expect(lutIdOf(plan)).toBe(blobs.WARM40.id);
    expect(plan.luts[blobs.WARM40.id].data).toBe(blobs.WARM40.data);
  });
});
