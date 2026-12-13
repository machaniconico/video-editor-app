/**
 * RenderPlan v2 slice 2 (look.lut33), SPEC .omc/plans/render-plan-v2-lut-spec.md sections 6.1 and 6.2: LB-01..LB-06.
 * Test-author file written from the SPEC only; do not edit, escalate a SPEC amendment instead.
 *
 * Three independent sources must agree: the integer formulas of SPEC 6.1 (re-derived here), the blobs in
 * modules/native-export/test-vectors/look-v2.json (written by scripts/gen-look-vectors.mjs with node:crypto), and
 * `bakeLut` from lib/engine/lut.ts. The test-vector file is generated, so run the generator first
 * (node scripts/gen-look-vectors.mjs); a missing file fails every test here with that instruction.
 *
 * Expected result before the product work: green. lut.ts and looks.ts are not expected to change (SPEC 8.6), so these
 * are guards for the numbers the native side will be tested against.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bakeLut } from "../lib/engine/lut";
import type { LutEffect } from "../lib/engine/lut";

const SIZE = 33;
const BYTES = SIZE ** 3 * 3; // 107,811
const CHARS = 143_748;

type Blob = { id: string; data?: string };
function loadBlobs(): Record<string, Blob> {
  const file = join(__dirname, "..", "modules", "native-export", "test-vectors", "look-v2.json");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new Error(`look-v2.json is missing (${file}). Generate it first: node scripts/gen-look-vectors.mjs. ${String(error)}`);
  }
  return JSON.parse(text).blobs;
}
const blobs = loadBlobs();
const dataOf = (name: string): string => {
  const data = blobs[name]?.data;
  if (typeof data !== "string") throw new Error(`blob ${name} has no data`);
  return data;
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const decode = (data: string) => Buffer.from(data, "base64");

// SPEC 6.1: N(k) = floor((255k + 16) / 32); bytes at ((b*33+g)*33+r)*3.
const N = (k: number) => Math.floor((255 * k + 16) / 32);
function table(rgbOf: (r: number, g: number, b: number) => [number, number, number]): Buffer {
  const out = Buffer.alloc(BYTES);
  let i = 0;
  for (let b = 0; b < SIZE; b++) {
    for (let g = 0; g < SIZE; g++) {
      for (let r = 0; r < SIZE; r++) {
        const [R, G, B] = rgbOf(r, g, b);
        out[i++] = R;
        out[i++] = G;
        out[i++] = B;
      }
    }
  }
  return out;
}
const formula = {
  IDENT: () => table((r, g, b) => [N(r), N(g), N(b)]),
  DIR: () => table((r, g, b) => [N(b), 96 + (N(r) >> 1), 32 + (N(g) >> 1)]),
  INV: () => table((r, g, b) => [255 - N(r), 255 - N(g), 255 - N(b)]),
  WARM40: () => table((r, g, b) => [
    Math.floor((1173 * r + 3344) / 160),
    Math.floor((1173 * g + 2384) / 160),
    Math.floor((1173 * b + 720) / 160),
  ]),
};

/** n(r, g, b): the colour at grid indices (r, g, b) of a decoded table. */
function node(bytes: Uint8Array, r: number, g: number, b: number): number[] {
  const index = ((b * SIZE + g) * SIZE + r) * 3;
  return [bytes[index], bytes[index + 1], bytes[index + 2]];
}

const bakePreset = (presetId: string, intensity: number) =>
  bakeLut([{ type: "preset", presetId, intensity }]);
const bakeColor = (params: Record<string, number>) => bakeLut([{ type: "color", params } as LutEffect]);

/** Asserts a blob, its integer formula, and (where given) the baker agree byte for byte, including the id. */
function expectBlob(name: keyof typeof formula, baked?: { lutId: string; data: string }) {
  const expectedBytes = formula[name]();
  const blob = blobs[name];
  const data = dataOf(name);
  expect(data.length, `${name} data length`).toBe(CHARS);
  expect(data, `${name} has no padding`).not.toContain("=");
  expect(/^[A-Za-z0-9+/]+$/.test(data), `${name} alphabet`).toBe(true);
  expect(data, `${name} data equals the SPEC formula`).toBe(expectedBytes.toString("base64"));
  expect(decode(data).equals(expectedBytes), `${name} decoded bytes`).toBe(true);
  expect(blob.id, `${name} id is the SHA-256 of the formula bytes`).toBe(sha256(expectedBytes));
  if (baked) {
    expect(baked.data, `${name}: bakeLut data`).toBe(data);
    expect(baked.lutId, `${name}: bakeLut id`).toBe(blob.id);
    expect(baked.lutId, `${name}: bakeLut id is the hash of its own decoded data`).toBe(sha256(decode(baked.data)));
  }
}

describe("LUT blobs (LB)", () => {
  it("LB-01 IDENT equals its formula and bakeLut([]); anchors and id match", () => {
    const baked = bakeLut([]);
    expectBlob("IDENT", baked);
    const bytes = decode(dataOf("IDENT"));
    expect([...bytes.subarray(0, 9)]).toStrictEqual([0, 0, 0, 8, 0, 0, 16, 0, 0]);
    expect(dataOf("IDENT").startsWith("AAAACAAAEAAA")).toBe(true);
    expect(dataOf("IDENT").endsWith("////")).toBe(true);
    expect(baked).toMatchObject({ size: 33, format: "u8rgb" });
    expect(bytes.length).toBe(BYTES);
    // An effect list that bakes nothing must give the same table as an empty one.
    expect(bakeLut([{ type: "color", params: {} }])).toStrictEqual(baked);
  });

  it("LB-02 WARM40 equals its formula and the bake of warm at intensity 40", () => {
    expectBlob("WARM40", bakePreset("warm", 40));
    expect(dataOf("WARM40").startsWith("FA4EHA4E")).toBe(true);
    expect(dataOf("WARM40").endsWith("//nv")).toBe(true);
    const bytes = decode(dataOf("WARM40"));
    expect(node(bytes, 0, 0, 0)).toStrictEqual([20, 14, 4]);
    expect(node(bytes, 32, 32, 32)).toStrictEqual([255, 249, 239]);
  });

  it("LB-03 DIR and INV equal their formulas; DIR nodes and Base64 anchors", () => {
    expectBlob("DIR");
    expectBlob("INV");
    const dir = decode(dataOf("DIR"));
    expect(node(dir, 32, 0, 0)).toStrictEqual([0, 223, 32]);
    expect(node(dir, 0, 32, 0)).toStrictEqual([0, 96, 159]);
    expect(node(dir, 0, 0, 32)).toStrictEqual([255, 96, 32]);
    expect(node(dir, 16, 8, 4)).toStrictEqual([32, 160, 64]);
    expect(dataOf("DIR").startsWith("AGAgAGQg")).toBe(true);
    expect(dataOf("DIR").endsWith("/9+f")).toBe(true);
    expect(dataOf("INV").startsWith("////9///")).toBe(true);
    expect(dataOf("INV").endsWith("AAAA")).toBe(true);
    // A table that swapped input axes or output channels would move these nodes by at least 64 levels.
    expect(node(dir, 32, 32, 32)).toStrictEqual([255, 223, 159]);
    expect(node(decode(dataOf("INV")), 32, 0, 0)).toStrictEqual([0, 255, 255]);
  });

  describe("LB-04 preset nodes at intensity 100", () => {
    type Case = [string, [number, number, number], number[]][];
    const presets: Record<string, Case> = {
      vivid: [[ "n(0,0,0)", [0, 0, 0], [38, 15, 15] ], [ "n(32,32,32)", [32, 32, 32], [255, 232, 232] ]],
      sepia: [["n(0,0,0)", [0, 0, 0], [54, 42, 24]], ["n(16,16,16)", [16, 16, 16], [143, 131, 113]], ["n(8,24,16)", [8, 24, 16], [99, 176, 113]]],
      warm: [["n(0,0,0)", [0, 0, 0], [51, 36, 10]], ["n(32,32,32)", [32, 32, 32], [255, 240, 214]], ["n(0,0,32)", [0, 0, 32], [51, 36, 214]]],
      cool: [["n(0,0,0)", [0, 0, 0], [10, 20, 51]], ["n(32,0,0)", [32, 0, 0], [214, 20, 51]]],
      dramatic: [["n(16,16,16)", [16, 16, 16], [89, 89, 89]], ["n(24,8,0)", [24, 8, 0], [134, 45, 0]]],
      fade: [["n(0,0,0)", [0, 0, 0], [64, 64, 64]], ["n(32,0,0)", [32, 0, 0], [255, 64, 64]]],
      mono: [["n(32,0,0)", [32, 0, 0], [54, 54, 54]], ["n(0,32,0)", [0, 32, 0], [182, 182, 182]], ["n(0,0,32)", [0, 0, 32], [18, 18, 18]]],
    };
    for (const [presetId, cases] of Object.entries(presets)) {
      it(`${presetId}`, () => {
        const bytes = decode(bakePreset(presetId, 100).data);
        for (const [label, [r, g, b], want] of cases) {
          expect(node(bytes, r, g, b), `${presetId} ${label}`).toStrictEqual(want);
        }
      });
    }
  });

  describe("LB-05 control nodes, one control at a time", () => {
    const cases: [string, Record<string, number>, [number, number, number], number[]][] = [
      ["brightness +25 at n(0,0,0)", { brightness: 25 }, [0, 0, 0], [32, 32, 32]],
      ["brightness +25 at n(16,16,16)", { brightness: 25 }, [16, 16, 16], [159, 159, 159]],
      ["brightness -25 at n(16,16,16)", { brightness: -25 }, [16, 16, 16], [96, 96, 96]],
      ["contrast +50 at n(8,8,8)", { contrast: 50 }, [8, 8, 8], [32, 32, 32]],
      ["contrast +50 at n(24,24,24)", { contrast: 50 }, [24, 24, 24], [223, 223, 223]],
      ["contrast -50 at n(0,0,0)", { contrast: -50 }, [0, 0, 0], [64, 64, 64]],
      ["contrast -50 at n(32,32,32)", { contrast: -50 }, [32, 32, 32], [191, 191, 191]],
      ["exposure +100 at n(4,4,4)", { exposure: 100 }, [4, 4, 4], [64, 64, 64]],
      ["exposure +100 at n(20,20,20)", { exposure: 100 }, [20, 20, 20], [255, 255, 255]],
      ["exposure -100 at n(16,16,16)", { exposure: -100 }, [16, 16, 16], [64, 64, 64]],
      ["exposure -100 at n(24,24,24)", { exposure: -100 }, [24, 24, 24], [96, 96, 96]],
      ["temperature +80 at n(8,8,8)", { temperature: 80 }, [8, 8, 8], [89, 64, 38]],
      ["highlights +100 at n(16,16,16)", { highlights: 100 }, [16, 16, 16], [159, 159, 159]],
      ["shadows +100 at n(8,8,8)", { shadows: 100 }, [8, 8, 8], [135, 135, 135]],
      ["shadows -100 at n(16,16,16)", { shadows: -100 }, [16, 16, 16], [96, 96, 96]],
      ["saturation +100 at n(24,16,8)", { saturation: 100 }, [24, 16, 8], [246, 119, 0]],
      ["fade +100 at n(0,0,0)", { fade: 100 }, [0, 0, 0], [32, 32, 32]],
      ["fade +100 at n(32,32,32)", { fade: 100 }, [32, 32, 32], [223, 223, 223]],
      [
        "combined {brightness 10, contrast 20, saturation -20, temperature 40, fade 20} at n(24,16,8)",
        { brightness: 10, contrast: 20, saturation: -20, temperature: 40, fade: 20 },
        [24, 16, 8],
        [212, 144, 77],
      ],
    ];
    for (const [label, params, [r, g, b], want] of cases) {
      it(label, () => {
        expect(node(decode(bakeColor(params).data), r, g, b)).toStrictEqual(want);
      });
    }

    it("stack: mono 100 then temperature 50 at n(32,0,0) is (70,54,38), and the order matters", () => {
      const mono: LutEffect = { type: "preset", presetId: "mono", intensity: 100 };
      const warm: LutEffect = { type: "color", params: { temperature: 50 } };
      const stacked = bakeLut([mono, warm]);
      expect(node(decode(stacked.data), 32, 0, 0)).toStrictEqual([70, 54, 38]);
      expect(bakeLut([warm, mono]).lutId).not.toBe(stacked.lutId);
    });
  });

  it("LB-06 V1..V9 hash the mutated bytes; all 13 ids are distinct lowercase hex; DIR.id has a letter", () => {
    const ident = dataOf("IDENT");
    const letters = "BCDEFGHIJ";
    for (let k = 1; k <= 9; k++) {
      const mutated = letters[k - 1] + ident.slice(1);
      const bytes = decode(mutated);
      expect(bytes.length, `V${k} length`).toBe(BYTES);
      expect(bytes.toString("base64"), `V${k} is a canonical table`).toBe(mutated);
      expect(blobs[`V${k}`].id, `V${k} id`).toBe(sha256(bytes));
      expect(bytes.equals(formula.IDENT()), `V${k} differs from IDENT`).toBe(false);
    }
    const ids = ["IDENT", "DIR", "INV", "WARM40", ...Array.from({ length: 9 }, (_, i) => `V${i + 1}`)].map((name) => blobs[name].id);
    expect(ids).toHaveLength(13);
    expect(new Set(ids).size).toBe(13);
    for (const id of ids) expect(/^[0-9a-f]{64}$/.test(id), id).toBe(true);
    expect(/[a-f]/.test(blobs.DIR.id)).toBe(true);
  });
});
