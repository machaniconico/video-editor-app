/**
 * RenderPlan v2 slice 3 (time.freeze), JS builder side. SPEC .omc/plans/render-plan-v2-freeze-spec.md sections 1 and 6.1,
 * as amended by .omc/plans/render-plan-v2-freeze-acceptance-amendment.md B.1 (negative values are ignored).
 * Test-author RED suite written from the SPEC only. Do not edit; escalate a SPEC amendment instead.
 *
 * Covered here: CF-01..CF-10, LG-05, XV-03.
 *
 * Baseline behaviour (LUT core candidate): buildRenderPlan ignores `freezeFrameAt`, so every test that expects `freeze`
 * or "time.freeze" fails on an assertion, while the tests that expect no freeze pass as guards. Tests that compare two
 * plans for equality first assert that the freeze is really there, so they cannot pass vacuously.
 *
 * No project in this file has a positive finite sharpness or vignetteAmount (amendment B.4).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan } from "../lib/render-plan";
import type { Feature } from "../lib/render-plan/types";

type BuildAny = (project: VideoProject, settings: ExportSettings, opts?: { omit?: readonly string[] | "v2" }) => any;
const build = buildRenderPlan as unknown as BuildAny;

// The one type diagnostic that `pnpm check` may report before implementation (amendment B.4).
const FREEZE: Feature = "time.freeze";

const S: ExportSettings = { quality: "high", fps: 30, codec: "h264" };
const S_MEDIUM: ExportSettings = { quality: "medium", fps: 30, codec: "h264" };

/** project() accepts inputs the types forbid (a string freezeFrameAt, a project-level one, ...). */
function P(overrides: Record<string, unknown> = {}): VideoProject {
  return {
    id: "project",
    title: "freeze fixture",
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
  } as unknown as VideoProject;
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
  } as unknown as TimelineClip;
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
const warm = (intensity = 40) => ({ id: "warm", name: "warm", intensity });
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const segOf = (plan: any, index = 0) => plan.videoLayers[0].segments[index];
const BASE_SEGMENT_KEYS = ["clipId", "uri", "start", "end", "sourceIn", "sourceOut", "speed", "fit"];

/** SPEC 6.1 clip K: segment [2, 3.5) with sourceIn 1. */
const K = { duration: 4, trimStart: 1, trimEnd: 4, timelineOffset: 2, speed: 2 };
const kProject = (clipExtra: Record<string, unknown> = {}, projectExtra: Record<string, unknown> = {}) =>
  P({ tracks: [track("video", [clip("c1", { ...K, ...clipExtra })])], ...projectExtra });
const k = (clipExtra: Record<string, unknown> = {}, projectExtra: Record<string, unknown> = {}) =>
  build(kProject(clipExtra, projectExtra), S);

/** The freeze member of one video segment. Fails by assertion when there is none. */
function freezeOf(plan: any, index = 0): { at: number } {
  const segment = segOf(plan, index);
  expect(segment, `video segment ${index} exists`).toBeDefined();
  expect(hasKey(segment, "freeze"), `video segment ${index} (${segment.clipId}) carries freeze`).toBe(true);
  return segment.freeze;
}

function expectNoFreeze(plan: any, label: string) {
  for (const layer of plan.videoLayers) {
    for (const segment of layer.segments) expect(hasKey(segment, "freeze"), `${label}: ${segment.clipId}`).toBe(false);
  }
  expect(plan.requires ?? [], label).not.toContain("time.freeze");
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

describe("RenderPlan v2 time.freeze (CF)", () => {
  describe("CF-01 version and requires", () => {
    it("CF-01 plain clip K stays version 1 with no freeze", () => {
      const plan = k();
      expect(plan.version).toBe(1);
      expect(hasKey(plan, "requires")).toBe(false);
      expect(segOf(plan)).toStrictEqual({
        clipId: "c1", uri: "file:///c1.mp4", start: 2, end: 3.5, sourceIn: 1, sourceOut: 4, speed: 2, fit: "contain",
      });
      expect(JSON.stringify(plan)).not.toContain("freeze");
    });

    it("CF-01 K with f=0.5 is version 2, requires only time.freeze, and adds freeze {at: 2.5} to the plain segment", () => {
      const plan = k({ freezeFrameAt: 0.5 });
      expect(plan.version).toBe(2);
      expect(plan.requires).toStrictEqual([FREEZE]);
      expect(segOf(plan)).toStrictEqual({ ...segOf(k()), freeze: { at: 2.5 } });
    });

    it("CF-01 with crop, flip and warm the four names are listed ascending", () => {
      const plan = k({ freezeFrameAt: 0.5, crop: C, isFlippedH: true }, { filter: warm() });
      expect(plan.version).toBe(2);
      expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", FREEZE]);
    });
  });

  describe("CF-02 zero (amended by B.1)", () => {
    it("CF-02 f=0 gives at 2", () => {
      expect(freezeOf(k({ freezeFrameAt: 0 }))).toStrictEqual({ at: 2 });
    });

    it("CF-02 f=-0 gives exactly 2", () => {
      expect(Object.is(freezeOf(k({ freezeFrameAt: -0 })).at, 2)).toBe(true);
    });

    it("CF-02 clip at timelineOffset 0 with f=-0 gives +0, not -0", () => {
      const plan = k({ timelineOffset: 0, freezeFrameAt: -0 });
      expect(Object.is(freezeOf(plan).at, 0)).toBe(true);
    });
  });

  describe("CF-03 unusable and negative values leave the plan unfrozen (amended by B.1)", () => {
    const cases: [string, unknown][] = [
      ["undefined", undefined],
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["-Infinity", Number.NEGATIVE_INFINITY],
      ["null", null],
      ['"0.5"', "0.5"],
      ["true", true],
      ["{}", {}],
      ["-1", -1],
      ["-3", -3],
      ["-1e-9", -1e-9],
    ];
    for (const [label, value] of cases) {
      it(`CF-03 f=${label}: version 1, no freeze, bytes equal plain, no throw`, () => {
        let plan: any;
        expect(() => {
          plan = k({ freezeFrameAt: value });
        }).not.toThrow();
        expect(plan.version).toBe(1);
        expectNoFreeze(plan, label);
        expect(JSON.stringify(plan)).toBe(JSON.stringify(k()));
      });
    }

    it("CF-03 a negative value at timelineOffset 0 is also ignored", () => {
      expect(JSON.stringify(k({ timelineOffset: 0, freezeFrameAt: -1e-9 }))).toBe(JSON.stringify(k({ timelineOffset: 0 })));
    });
  });

  describe("CF-04 the clip's end", () => {
    for (const value of [1.5, 99]) {
      it(`CF-04 f=${value} is at or past the end: no freeze, bytes equal plain`, () => {
        const plan = k({ freezeFrameAt: value });
        expectNoFreeze(plan, `f=${value}`);
        expect(JSON.stringify(plan)).toBe(JSON.stringify(k()));
      });
    }

    it("CF-04 f=1.4999 is emitted, unrounded", () => {
      const plan = k({ freezeFrameAt: 1.4999 });
      expect(freezeOf(plan)).toStrictEqual({ at: 2 + 1.4999 });
      expect(plan.requires).toStrictEqual([FREEZE]);
    });
  });

  describe("CF-05 overlapped clips", () => {
    const two = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      build(P({
        tracks: [track("video", [
          clip("A", { duration: 4, trimEnd: 4, ...a }),
          clip("B", { duration: 4, trimEnd: 4, timelineOffset: 2, ...b }),
        ])],
      }), S);

    it("CF-05 B with f=1 is pushed to start 4, sourceIn 2, and keeps freeze.at 3 before its own start", () => {
      const plan = two({}, { freezeFrameAt: 1 });
      expect(segOf(plan, 1).start).toBe(4);
      expect(segOf(plan, 1).sourceIn).toBe(2);
      expect(freezeOf(plan, 1)).toStrictEqual({ at: 3 });
      expect(hasKey(segOf(plan, 0), "freeze")).toBe(false);
      expect(plan.requires).toStrictEqual([FREEZE]);
    });

    it("CF-05 B with f=2.5 gives at 4.5", () => {
      expect(freezeOf(two({}, { freezeFrameAt: 2.5 }), 1)).toStrictEqual({ at: 4.5 });
    });

    it("CF-05 A frozen and B plain: only A has freeze", () => {
      const plan = two({ freezeFrameAt: 1 }, {});
      expect(freezeOf(plan, 0)).toStrictEqual({ at: 1 });
      expect(hasKey(segOf(plan, 1), "freeze")).toBe(false);
      expect(plan.requires).toStrictEqual([FREEZE]);
    });

    it("CF-05 a fully covered frozen clip emits nothing, so the plan stays version 1", () => {
      const covered = (extra: Record<string, unknown>) =>
        build(P({ tracks: [track("video", [clip("cover"), clip("buried", { timelineOffset: 1, trimEnd: 5, ...extra })])] }), S);
      const plan = covered({ freezeFrameAt: 1 });
      expect(plan.videoLayers[0].segments.map((s: any) => s.clipId)).toStrictEqual(["cover"]);
      expect(plan.version).toBe(1);
      expectNoFreeze(plan, "covered");
      expect(JSON.stringify(plan)).toBe(JSON.stringify(covered({})));
    });
  });

  it("CF-06 output, audio and texts do not depend on freezeFrameAt, and no audio segment has freeze", () => {
    const rich = (extra: Record<string, unknown>) =>
      P({
        videoUri: "file:///main.mp4",
        textOverlays: [overlay("caption", { startTime: 1, endTime: 5 })],
        bgmTrack: { id: "song", title: "song", category: "test", uri: "file:///song.m4a", duration: 20, volume: 0.5 },
        voiceOvers: [{ uri: "file:///voice.m4a", startTime: 1, duration: 2, volume: 1 }],
        tracks: [
          track("video", [clip("main", { sourceUri: "file:///main.mp4", ...extra })], { id: "video" }),
          track("audio", [clip("main-audio", { sourceUri: "file:///main.mp4", volume: 0.5 })], { id: "audio" }),
        ],
      });
    const plain = build(rich({}), S);
    const frozen = build(rich({ freezeFrameAt: 2 }), S);

    expect(freezeOf(frozen)).toStrictEqual({ at: 2 });
    expect(plain.audioLayers.map((layer: any) => layer.kind)).toStrictEqual(["clip", "bgm", "voiceOver"]);
    expect(plain.texts).toHaveLength(1);
    expect(frozen.output).toStrictEqual(plain.output);
    expect(frozen.audioLayers).toStrictEqual(plain.audioLayers);
    expect(frozen.texts).toStrictEqual(plain.texts);

    const stripped = structuredClone(frozen.videoLayers);
    for (const layer of stripped) for (const segment of layer.segments) delete segment.freeze;
    expect(stripped).toStrictEqual(plain.videoLayers);
    for (const layer of frozen.audioLayers) {
      for (const segment of layer.segments) expect(hasKey(segment, "freeze")).toBe(false);
    }
  });

  describe("CF-07 only clips of the selected video track are read", () => {
    const video = () => track("video", [clip("c1")], { id: "video" });
    const cases: [string, (extra: Record<string, unknown>) => VideoProject][] = [
      ["an audio-track clip", (extra) => P({ tracks: [video(), track("audio", [clip("voice", extra)])] })],
      [
        "an audio-track clip linked to the video source",
        (extra) => P({ tracks: [video(), track("audio", [clip("linked", { sourceUri: "file:///c1.mp4", ...extra })])] }),
      ],
      ["a BGM clip", (extra) => P({ tracks: [video(), track("bgm", [clip("song", extra)])] })],
      [
        "a clip on a hidden video track",
        (extra) => P({ tracks: [track("video", [clip("ghost", extra)], { id: "hidden", isHidden: true }), video()] }),
      ],
      [
        "a clip on an unselected second video track",
        (extra) => P({ tracks: [video(), track("video", [clip("other", extra)], { id: "second" })] }),
      ],
      ["a property of a legacy project without tracks", (extra) => P({ tracks: [], ...extra })],
      [
        "a clip with no source, which emits no segment",
        (extra) => P({ tracks: [track("video", [clip("c1"), clip("empty", { sourceUri: "", timelineOffset: 10, ...extra })], { id: "video" })] }),
      ],
    ];
    for (const [label, make] of cases) {
      it(`CF-07 ${label}: bytes equal the project without it`, () => {
        const single = label === "a clip on an unselected second video track" ? { omit: ["layer.multi"] } : undefined;
        const plan = build(make({ freezeFrameAt: 1 }), S, single);
        expect(JSON.stringify(plan)).toBe(JSON.stringify(build(make({}), S, single)));
        expect(plan.version).toBe(1);
        expectNoFreeze(plan, label);
      });
    }
  });

  describe("CF-08 key order", () => {
    it("CF-08 a segment with geometry and a look ends geom, look, freeze; freeze has only `at`; root order unchanged", () => {
      const plan = k({ freezeFrameAt: 0.5, crop: C, isFlippedH: true }, { filter: warm() });
      const freeze = freezeOf(plan);
      expect(Object.keys(segOf(plan))).toStrictEqual([...BASE_SEGMENT_KEYS, "geom", "look", "freeze"]);
      expect(Object.keys(freeze)).toStrictEqual(["at"]);
      expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts", "luts"]);
    });

    it("CF-08 a freeze-only segment is the eight keys then freeze; root and output key order match the unfrozen plan", () => {
      const plan = k({ freezeFrameAt: 0.5 });
      freezeOf(plan);
      expect(Object.keys(segOf(plan))).toStrictEqual([...BASE_SEGMENT_KEYS, "freeze"]);
      expect(Object.keys(plan)).toStrictEqual(["version", "requires", "output", "videoLayers", "audioLayers", "texts"]);
      expect(Object.keys(plan.output)).toStrictEqual(Object.keys(k().output));
    });
  });

  describe("CF-09 omit", () => {
    const full = (f: Record<string, unknown> = { freezeFrameAt: 0.5 }) =>
      kProject({ crop: C, isFlippedH: true, ...f }, { filter: warm() });
    /** Guard against a vacuous equality: without omit the freeze really is in the plan. */
    const expectFrozenWithoutOmit = () => expect(build(full(), S).requires).toContain(FREEZE);

    it("CF-09 omit time.freeze equals the project with f deleted, byte for byte", () => {
      expectFrozenWithoutOmit();
      const plan = build(full(), S, { omit: [FREEZE] });
      expect(JSON.stringify(plan)).toBe(JSON.stringify(build(full({}), S)));
      expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33"]);
    });

    it("CF-09 omit time.freeze on a freeze-only project gives the version 1 plan", () => {
      expect(k({ freezeFrameAt: 0.5 }).version).toBe(2);
      const plan = build(kProject({ freezeFrameAt: 0.5 }), S, { omit: [FREEZE] });
      expect(JSON.stringify(plan)).toBe(JSON.stringify(k()));
      expect(plan.version).toBe(1);
    });

    it('CF-09 omit "v2" gives the fully stripped project, and equals omitting all four names', () => {
      expectFrozenWithoutOmit();
      const plan = build(full(), S, { omit: "v2" });
      expect(JSON.stringify(plan)).toBe(JSON.stringify(k()));
      expect(plan.version).toBe(1);
      expect(JSON.stringify(build(full(), S, { omit: ["geom.crop", "geom.flip", "look.lut33", FREEZE] }))).toBe(JSON.stringify(plan));
    });

    for (const omit of [["geom.crop"], ["geom.flip"], ["look.lut33"], ["geom.crop", "geom.flip", "look.lut33"]]) {
      it(`CF-09 omit ${omit.join(" + ")} keeps freeze`, () => {
        const plan = build(full(), S, { omit });
        expect(freezeOf(plan)).toStrictEqual({ at: 2.5 });
        expect(plan.requires).toContain(FREEZE);
        for (const name of omit) expect(plan.requires).not.toContain(name);
      });
    }

    it("CF-09 omit [] and unknown names change nothing", () => {
      expectFrozenWithoutOmit();
      const expected = JSON.stringify(build(full(), S));
      expect(JSON.stringify(build(full(), S, { omit: [] }))).toBe(expected);
      expect(JSON.stringify(build(full(), S, { omit: ["time.reverse", "kind.still", "time", "freeze"] }))).toBe(expected);
    });
  });

  describe("CF-10 serialisation and purity", () => {
    const frozenProject = () =>
      P({
        filter: warm(),
        tracks: [track("video", [
          clip("c1", { crop: C, freezeFrameAt: 2 }),
          clip("c2", { timelineOffset: 10, isFlippedV: true, freezeFrameAt: 0 }),
        ])],
      });
    const expectBothFrozen = (plan: any) => {
      expect(freezeOf(plan, 0)).toStrictEqual({ at: 2 });
      expect(freezeOf(plan, 1)).toStrictEqual({ at: 10 });
    };

    it("CF-10 round-trips through JSON unchanged", () => {
      const plan = build(frozenProject(), S);
      expectBothFrozen(plan);
      expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
    });

    it("CF-10 has no null and no undefined in the video layers", () => {
      const plan = build(frozenProject(), S);
      expectBothFrozen(plan);
      const nullish = (value: unknown): boolean =>
        value === null || value === undefined ||
        (typeof value === "object" && Object.values(value as object).some(nullish));
      expect(nullish(plan.videoLayers)).toBe(false);
    });

    it("CF-10 does not throw on a deeply frozen project and does not mutate it", () => {
      const input = deepFreeze(frozenProject());
      const before = JSON.stringify(input);
      expect(() => build(input, S)).not.toThrow();
      expect(() => build(input, S, { omit: [FREEZE] })).not.toThrow();
      expect(() => build(input, S, { omit: "v2" })).not.toThrow();
      expect(JSON.stringify(input)).toBe(before);
      expectBothFrozen(build(input, S));
    });

    it("CF-10 two calls produce equal plans", () => {
      const input = frozenProject();
      const first = build(input, S);
      expectBothFrozen(first);
      expect(JSON.stringify(build(input, S))).toBe(JSON.stringify(first));
    });

    const ignored: [string, Record<string, unknown>][] = [
      ["speedCurve", { speedCurve: { name: "custom", points: [{ position: 0, speed: 0.5 }, { position: 1, speed: 2 }] } }],
    ];
    for (const [label, extra] of ignored) {
      it(`CF-10 ${label} changes no byte of an unfrozen plan`, () => {
        expect(JSON.stringify(k(extra))).toBe(JSON.stringify(k()));
      });

      it(`CF-10 ${label} changes no byte of a frozen plan`, () => {
        const frozen = k({ freezeFrameAt: 0.5 });
        expect(freezeOf(frozen)).toStrictEqual({ at: 2.5 });
        expect(JSON.stringify(k({ freezeFrameAt: 0.5, ...extra }))).toBe(JSON.stringify(frozen));
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Byte stability of the captured plans (LG-05)
// ---------------------------------------------------------------------------------------------

type Golden = { name: string; project: VideoProject; settings: ExportSettings; planJson: string };
const goldens = (file: string): Golden[] => JSON.parse(readFileSync(join(__dirname, "fixtures", file), "utf8")).entries;

describe("captured plans stay byte-identical with an unusable freezeFrameAt (LG-05)", () => {
  for (const [label, value] of [["NaN", Number.NaN], ["-1", -1]] as const) {
    for (const file of ["plan-v1-golden.json", "plan-v2-geom-golden.json"]) {
      it(`LG-05 ${file} with freezeFrameAt ${label} on every clip reproduces byte for byte`, () => {
        const entries = goldens(file);
        expect(entries.length).toBeGreaterThanOrEqual(8);
        let touched = 0;
        for (const { name, project, settings, planJson } of entries) {
          const copy = structuredClone(project) as any;
          for (const t of copy.tracks ?? []) {
            for (const c of t.clips) {
              c.freezeFrameAt = value;
              touched++;
            }
          }
          expect(JSON.stringify(build(copy, settings)), name).toBe(planJson);
        }
        expect(touched, "at least one clip received the field").toBeGreaterThan(0);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Cross-implementation vector (XV-03)
// ---------------------------------------------------------------------------------------------

const vectorJson = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "..", "modules", "native-export", "test-vectors", name), "utf8"));

function expandedPlan(file: string, id: string): string {
  const { blobs } = vectorJson("look-v2.json");
  const vector = vectorJson(file).parse.find((v: { id: string }) => v.id === id);
  expect(vector, `${id} must exist in ${file}`).toBeDefined();
  const text: string = vector.plan.replace(/\{\{(\w+)\.(id|data)\}\}/g, (_m: string, blob: string, field: string) => blobs[blob][field]);
  expect(text).not.toContain("{{");
  return text;
}

describe("shared freeze vectors", () => {
  it("freeze-v2.json holds exactly 40 parse, 8 timing and 7 source-range vectors with unique ids", () => {
    const vectors = vectorJson("freeze-v2.json");
    expect(vectors.parse).toHaveLength(40);
    expect(vectors.timing).toHaveLength(8);
    expect(vectors.sourceRange).toHaveLength(7);
    const ids = [...vectors.parse, ...vectors.timing, ...vectors.sourceRange].map((v: { id: string }) => v.id);
    expect(new Set(ids).size).toBe(55);
  });

  it("XV-03 guard: FV-01 without its two additions is the locked vector LV-01, byte for byte", () => {
    const withoutFreeze = expandedPlan("freeze-v2.json", "FV-01")
      .replace(',"time.freeze"', "")
      .replace(',"freeze":{"at":0.5}', "");
    expect(withoutFreeze).toBe(expandedPlan("look-v2.json", "LV-01"));
  });

  it("XV-03 the JS plan for crop C + flipH + warm 40 + f=0.5 equals the expanded text of FV-01", () => {
    const expected = expandedPlan("freeze-v2.json", "FV-01");
    const plan = build(
      P({
        filter: warm(40),
        tracks: [track(
          "video",
          [clip("c1", { duration: 1, trimEnd: 1, crop: C, isFlippedH: true, freezeFrameAt: 0.5 })],
          { isMuted: true },
        )],
      }),
      S_MEDIUM,
    );
    expect(plan.requires).toStrictEqual(["geom.crop", "geom.flip", "look.lut33", FREEZE]);
    expect(JSON.stringify(plan)).toBe(expected);
  });
});
