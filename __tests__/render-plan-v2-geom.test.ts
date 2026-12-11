/**
 * RenderPlan v2 slice 1 (geom.crop + geom.flip): frozen RED suite. Authoritative source is
 * .omc/plans/render-plan-v2-geom-spec.md section 5. Do not edit; escalate a SPEC amendment instead.
 *
 * Baseline (d3502e2) behaviour: buildRenderPlan ignores `crop`/`isFlippedH`/`isFlippedV` and its third
 * argument, so the CP-* / XV-01 tests fail on assertions while LG-01 / LG-02 pass as regression guards.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";

// The third argument and the v2 fields do not exist in the baseline types; keep this file tsc-clean.
type Omit3 = { omit?: readonly string[] | "v2" };
type BuildAny = (project: VideoProject, settings: ExportSettings, opts?: Omit3) => any;
const build = buildRenderPlan as unknown as BuildAny;

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const S_MEDIUM: ExportSettings = { quality: "medium", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "geom fixture",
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

/** One video track holding a single clip "c1" built from `o`. */
const one = (o: Record<string, unknown> = {}, settings: ExportSettings = S) =>
  build(project({ tracks: [track("video", [clip("c1", o)])] }), settings);

const segOf = (plan: any, index = 0) => plan.videoLayers[0].segments[index];
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const C = { top: 10, right: 20, bottom: 30, left: 35 };
const C_WIRE = { t: 0.1, r: 0.2, b: 0.3, l: 0.35 };

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

describe("RenderPlan v2 geom (CP)", () => {
  it("CP-01 plain clip stays version 1 with no requires and no geom key", () => {
    const plan = one();
    expect(plan.version).toBe(1);
    expect(hasKey(plan, "requires")).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("geom");
    expect(hasKey(segOf(plan), "geom")).toBe(false);
  });

  it("CP-01 isFlippedH makes version 2 requiring geom.flip", () => {
    const plan = one({ isFlippedH: true });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["geom.flip"]);
  });

  it("CP-01 crop on one clip makes version 2 requiring geom.crop", () => {
    const plan = one({ crop: { top: 10, right: 0, bottom: 0, left: 0 } });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["geom.crop"]);
  });

  it("CP-01 flip on clip 1 and crop on clip 2 require both features, strictly ascending", () => {
    const plan = build(
      project({
        tracks: [track("video", [
          clip("c1", { isFlippedH: true }),
          clip("c2", { timelineOffset: 10, crop: { top: 5, right: 0, bottom: 0, left: 0 } }),
        ])],
      }),
      S,
    );
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip"]);
  });

  it("CP-01 two flipped clips do not duplicate the feature", () => {
    const plan = build(
      project({
        tracks: [track("video", [
          clip("c1", { isFlippedH: true }),
          clip("c2", { timelineOffset: 10, isFlippedV: true }),
        ])],
      }),
      S,
    );
    expect(plan.requires).toStrictEqual(["geom.flip"]);
  });

  it("CP-01 a fully covered flipped clip that emits no segment keeps the plan at version 1", () => {
    const plan = build(
      project({
        tracks: [track("video", [
          clip("cover"),
          clip("buried", { timelineOffset: 1, trimEnd: 5, isFlippedH: true, crop: { top: 10, right: 0, bottom: 0, left: 0 } }),
        ])],
      }),
      S,
    );
    expect(plan.videoLayers[0].segments.map((s: any) => s.clipId)).toStrictEqual(["cover"]);
    expect(plan.version).toBe(1);
    expect(hasKey(plan, "requires")).toBe(false);
    expect(JSON.stringify(plan)).not.toContain("geom");
  });

  it("CP-02 maps crop percentages to unit fractions without rounding", () => {
    const plan = one({ crop: { top: 10, right: 5, bottom: 0, left: 45 } });
    expect(segOf(plan).geom).toStrictEqual({ crop: { t: 0.1, r: 0.05, b: 0, l: 0.45 } });
    expect(plan.requires).toStrictEqual(["geom.crop"]);
  });

  it("CP-02 all-zero crop emits no geom", () => {
    const plan = one({ crop: { top: 0, right: 0, bottom: 0, left: 0 } });
    expect(plan.version).toBe(1);
    expect(hasKey(segOf(plan), "geom")).toBe(false);
  });

  const sides = [
    ["top", "t"],
    ["right", "r"],
    ["bottom", "b"],
    ["left", "l"],
  ] as const;
  const sideValues: [string, unknown, number][] = [
    ["60", 60, 0.45],
    ["45.0001", 45.0001, 0.45],
    ["45", 45, 0.45],
    ["12.5", 12.5, 0.125],
    ["-5", -5, 0],
    ["-0", -0, 0],
    ["null", null, 0],
    ["undefined", undefined, 0],
    ["NaN", Number.NaN, 0],
    ["Infinity", Number.POSITIVE_INFINITY, 0],
    ["-Infinity", Number.NEGATIVE_INFINITY, 0],
    ['"10"', "10", 0],
  ];
  for (const [input, key] of sides) {
    for (const [label, value, expected] of sideValues) {
      it(`CP-02 side ${input}=${label} gives ${Object.is(expected, 0) ? "+0" : expected}`, () => {
        // A second side is fixed so a crop object is always emitted and the probed side is visible.
        const [otherInput, otherKey] = sides.find(([name]) => name !== input)!;
        const plan = one({ crop: { top: 0, right: 0, bottom: 0, left: 0, [otherInput]: 10, [input]: value } });
        const crop = segOf(plan).geom?.crop;
        expect(crop, "crop must be present because the other side is 10").toBeDefined();
        expect(Object.keys(crop).sort()).toStrictEqual(["b", "l", "r", "t"]);
        expect(Object.is(crop[key], expected)).toBe(true);
        expect(crop[otherKey]).toBe(0.1);
        for (const side of ["t", "r", "b", "l"]) expect(Object.is(crop[side], -0)).toBe(false);
      });
    }
  }

  it("CP-02 a lone non-finite or negative side leaves no geom", () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "10", -5, -0]) {
      const plan = one({ crop: { top: value, right: 0, bottom: 0, left: 0 } });
      expect(plan.version).toBe(1);
      expect(hasKey(segOf(plan), "geom")).toBe(false);
    }
  });

  it("CP-02 a crop of null, a string or an array leaves no geom", () => {
    for (const crop of [null, "x", []]) {
      const plan = one({ crop });
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);
      expect(hasKey(segOf(plan), "geom")).toBe(false);
    }
  });

  it("CP-03 isFlippedV alone emits only flipV:true", () => {
    const plan = one({ isFlippedV: true });
    expect(segOf(plan).geom).toStrictEqual({ flipV: true });
    expect(plan.requires).toStrictEqual(["geom.flip"]);
  });

  it("CP-03 isFlippedH alone emits only flipH:true", () => {
    expect(segOf(one({ isFlippedH: true })).geom).toStrictEqual({ flipH: true });
  });

  it("CP-03 both flips false leave no geom", () => {
    const plan = one({ isFlippedH: false, isFlippedV: false });
    expect(plan.version).toBe(1);
    expect(hasKey(segOf(plan), "geom")).toBe(false);
  });

  it("CP-03 only the exact boolean true flips (1 and \"true\" do not)", () => {
    for (const value of [1, "true", "yes", {}, []]) {
      const plan = one({ isFlippedH: value, isFlippedV: value });
      expect(plan.version).toBe(1);
      expect(hasKey(segOf(plan), "geom")).toBe(false);
    }
  });

  it("CP-03 crop with both flips emits crop, flipH and flipV together", () => {
    const plan = one({ crop: C, isFlippedH: true, isFlippedV: true });
    expect(segOf(plan).geom).toStrictEqual({ crop: C_WIRE, flipH: true, flipV: true });
    expect(plan.version).toBe(2);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip"]);
  });

  describe("CP-G4 audio, text and timing are independent of geometry", () => {
    const base = (extra: Record<string, unknown>) => {
      const main = clip("main", { sourceUri: "file:///main.mp4", ...extra });
      return project({
        videoUri: "file:///main.mp4",
        textOverlays: [overlay("caption", { text: "caption", startTime: 1, endTime: 5 })],
        tracks: [
          track("video", [main], { id: "video" }),
          track("audio", [clip("main-audio", { sourceUri: "file:///main.mp4", volume: 0.5 })], { id: "audio" }),
          track("bgm", [clip("bgm", { duration: 20, trimStart: 3, trimEnd: 19, speed: 2, timelineOffset: 2 })], { id: "bgm" }),
        ],
      });
    };

    it("output, audioLayers and texts are identical with and without crop+flip", () => {
      const plain = build(base({}), S);
      const geom = build(base({ crop: C, isFlippedH: true, isFlippedV: true }), S);
      expect(plain.audioLayers.length).toBeGreaterThan(0);
      expect(plain.texts.length).toBeGreaterThan(0);
      expect(geom.version).toBe(2);
      expect(geom.output).toStrictEqual(plain.output);
      expect(geom.audioLayers).toStrictEqual(plain.audioLayers);
      expect(geom.texts).toStrictEqual(plain.texts);
    });

    it("video segments are equal after deleting geom, and no audio segment has geom", () => {
      const plain = build(base({}), S);
      const geom = build(base({ crop: C, isFlippedH: true, isFlippedV: true }), S);
      expect(hasKey(segOf(geom), "geom")).toBe(true);
      const stripped = structuredClone(geom.videoLayers);
      for (const layer of stripped) for (const segment of layer.segments) delete segment.geom;
      expect(stripped).toStrictEqual(plain.videoLayers);
      for (const layer of geom.audioLayers) {
        for (const segment of layer.segments) expect(hasKey(segment, "geom")).toBe(false);
      }
    });
  });

  it("CP-G5 geometry belongs to the clip that owns the visible segment", () => {
    const plan = build(
      project({
        tracks: [track("video", [
          clip("A", { trimEnd: 4, isFlippedH: true }),
          clip("B", { timelineOffset: 2, crop: C }),
          clip("C", { timelineOffset: 12, trimEnd: 3 }),
        ])],
      }),
      S,
    );
    const segments = plan.videoLayers[0].segments;
    expect(segments.map((s: any) => [s.clipId, s.start, s.end])).toStrictEqual([
      ["A", 0, 4],
      ["B", 4, 12],
      ["C", 12, 15],
    ]);
    expect(segments[1].sourceIn).toBe(2);
    expect(segments[0].geom).toStrictEqual({ flipH: true });
    expect(segments[1].geom).toStrictEqual({ crop: C_WIRE });
    expect(hasKey(segments[2], "geom")).toBe(false);
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip"]);
  });

  describe("CP-G6 omit", () => {
    const withGeom = () => project({ tracks: [track("video", [clip("c1", { crop: C, isFlippedH: true, isFlippedV: true })])] });
    const stripped = () => project({ tracks: [track("video", [clip("c1")])] });

    it("omit geom.flip removes flip keys and requires only geom.crop", () => {
      const plan = build(withGeom(), S, { omit: ["geom.flip"] });
      expect(plan.version).toBe(2);
      expect(plan.requires).toStrictEqual(["geom.crop"]);
      expect(segOf(plan).geom).toStrictEqual({ crop: C_WIRE });
    });

    it("omit geom.crop removes crop and requires only geom.flip", () => {
      const plan = build(withGeom(), S, { omit: ["geom.crop"] });
      expect(plan.requires).toStrictEqual(["geom.flip"]);
      expect(segOf(plan).geom).toStrictEqual({ flipH: true, flipV: true });
    });

    it("omitting a feature a project does not use recomputes to version 1", () => {
      const plan = build(project({ tracks: [track("video", [clip("c1", { isFlippedH: true })])] }), S, { omit: ["geom.flip"] });
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);
      expect(JSON.stringify(plan)).not.toContain("geom");
    });

    it("omitting both features equals the plan of the stripped project", () => {
      const expected = build(stripped(), S);
      expect(build(withGeom(), S, { omit: ["geom.crop", "geom.flip"] })).toStrictEqual(expected);
      expect(build(withGeom(), S, { omit: ["geom.flip", "geom.crop"] })).toStrictEqual(expected);
    });

    it('omit "v2" equals the plan of the stripped project', () => {
      const plan = build(withGeom(), S, { omit: "v2" });
      expect(plan).toStrictEqual(build(stripped(), S));
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);
    });

    it("omit [] and unknown names change nothing", () => {
      const expected = build(withGeom(), S);
      expect(expected.version).toBe(2);
      expect(build(withGeom(), S, { omit: [] })).toStrictEqual(expected);
      expect(build(withGeom(), S, { omit: ["look.lut", "adjustment", "geom"] })).toStrictEqual(expected);
      expect(build(withGeom(), S, {})).toStrictEqual(expected);
    });
  });

  describe("CP-G7 serialisation and purity", () => {
    const geomProject = () =>
      project({ tracks: [track("video", [clip("c1", { crop: C, isFlippedH: true }), clip("c2", { timelineOffset: 10, isFlippedV: true })])] });

    it("round-trips through JSON unchanged", () => {
      const plan = build(geomProject(), S);
      expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    });

    it("contains no null and no undefined-valued keys in the video layers", () => {
      const plan = build(geomProject(), S);
      expect(JSON.stringify(plan.videoLayers)).not.toContain("null");
      expect(JSON.stringify(plan)).not.toContain("undefined");
      expect(Object.keys(plan)).not.toContain("undefined");
      for (const segment of plan.videoLayers[0].segments) {
        for (const [key, value] of Object.entries(segment)) expect([key, value === undefined]).toStrictEqual([key, false]);
      }
    });

    it("does not throw on a deeply frozen project and does not mutate it", () => {
      const input = deepFreeze(geomProject());
      const before = JSON.stringify(input);
      expect(() => build(input, S)).not.toThrow();
      expect(() => build(input, S, { omit: ["geom.flip"] })).not.toThrow();
      expect(JSON.stringify(input)).toBe(before);
      expect(build(input, S).version).toBe(2);
    });

    it("two calls produce equal plans", () => {
      const input = geomProject();
      expect(build(input, S)).toStrictEqual(build(input, S));
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Regression guards (green on the baseline, must stay green) and cross-vector check
// ---------------------------------------------------------------------------------------------

type Golden = { name: string; project: VideoProject; settings: ExportSettings; planJson: string };
const goldenPath = join(__dirname, "fixtures", "plan-v1-golden.json");

function loadGoldens(): { baseCommit: string; entries: Golden[] } {
  let text: string;
  try {
    text = readFileSync(goldenPath, "utf8");
  } catch (error) {
    throw new Error(
      `plan-v1-golden.json is missing (${goldenPath}). Generate it from the UNMODIFIED baseline with ` +
        `/tmp/video-editor-handoff-qa/generate-plan-v1-golden.ts before running this suite: ${String(error)}`,
    );
  }
  return JSON.parse(text);
}

describe("RenderPlan v1 byte stability (LG)", () => {
  it("LG-01 the golden fixture holds at least 12 distinct baseline plans", () => {
    const { baseCommit, entries } = loadGoldens();
    expect(baseCommit).toBe("d3502e22a0c784f8bb7e04083c46d6099fe7809c");
    expect(entries.length).toBeGreaterThanOrEqual(12);
    expect(new Set(entries.map((entry) => entry.name)).size).toBe(entries.length);
    for (const entry of entries) {
      expect(JSON.parse(entry.planJson).version, entry.name).toBe(1);
      expect(entry.planJson, entry.name).not.toContain("geom");
      expect(entry.planJson, entry.name).not.toContain("requires");
    }
  });

  it("LG-01 buildRenderPlan reproduces every golden byte for byte, with and without omit v2", () => {
    const { entries } = loadGoldens();
    expect(entries.length).toBeGreaterThanOrEqual(12);
    for (const { name, project: p, settings, planJson } of entries) {
      expect(JSON.stringify(build(p, settings)), `${name} (plain)`).toBe(planJson);
      expect(JSON.stringify(build(p, settings, { omit: "v2" })), `${name} (omit v2)`).toBe(planJson);
    }
  });

  it("LG-02 zero crop and false flips give the same bytes as the project without those fields", () => {
    const zero = { top: 0, right: 0, bottom: 0, left: 0 };
    const cases: Record<string, unknown>[] = [
      { crop: zero },
      { crop: { top: -0, right: -0, bottom: -0, left: -0 } },
      { isFlippedH: false },
      { isFlippedV: false },
      { crop: zero, isFlippedH: false, isFlippedV: false },
      { crop: { top: Number.NaN, right: Number.POSITIVE_INFINITY, bottom: null, left: undefined } },
    ];
    const plain = JSON.stringify(one());
    for (const extra of cases) {
      const plan = one(extra);
      expect(JSON.stringify(plan), JSON.stringify(extra)).toBe(plain);
      expect(plan.version).toBe(1);
    }
    const twoClips = (extra: Record<string, unknown>) =>
      JSON.stringify(build(project({
        tracks: [track("video", [clip("a", extra), clip("b", { timelineOffset: 10, ...extra })]), track("audio", [clip("m")])],
        textOverlays: [overlay("t")],
      }), S_MEDIUM));
    expect(twoClips({ crop: zero, isFlippedH: false, isFlippedV: false })).toBe(twoClips({}));
  });
});

describe("cross-implementation vector (XV)", () => {
  it("XV-01 the JS plan for crop 10/20/30/35 + isFlippedH deep-equals vector PV-01's plan", () => {
    const vectorFile = join(__dirname, "..", "modules", "native-export", "test-vectors", "geom-v2.json");
    const vectors = JSON.parse(readFileSync(vectorFile, "utf8"));
    const pv01 = vectors.parse.find((v: { id: string }) => v.id === "PV-01");
    expect(pv01, "PV-01 must exist in geom-v2.json").toBeDefined();

    // The native base plan is 1280x720, so this case uses the medium preset (SPEC 5 gives S = high only for the CP/LG rows).
    const plan = build(
      project({
        tracks: [track(
          "video",
          [clip("c1", { duration: 1, trimEnd: 1, crop: C, isFlippedH: true })],
          { isMuted: true },
        )],
      }),
      S_MEDIUM,
    );
    expect(plan).toStrictEqual(JSON.parse(pv01.plan));
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip"]);
  });
});
