import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bakeLut } from "../lib/engine/lut";
import type { LutEffect } from "../lib/engine/lut";

const size = 33;
const bake = (...effects: LutEffect[]) => Buffer.from(bakeLut(effects).data, "base64");

function node(bytes: Buffer, r: number, g: number, b: number): number[] {
  const index = ((b * size + g) * size + r) * 3;
  return [...bytes.subarray(index, index + 3)];
}

describe("output color LUT", () => {
  it("uses gamma-encoded RGB with red as the fastest axis", () => {
    const result = bakeLut([]);
    const bytes = Buffer.from(result.data, "base64");
    expect(result).toMatchObject({ size: 33, format: "u8rgb" });
    expect(bytes.length).toBe(107_811);
    expect(result.lutId).toBe(createHash("sha256").update(bytes).digest("hex"));

    const mistakes = [];
    for (let i = 0; i < size ** 3; i++) {
      const expected = [i % size, Math.floor(i / size) % size, Math.floor(i / size ** 2)]
        .map((value) => Math.round(value * 255 / (size - 1)));
      if (expected.some((value, channel) => bytes[i * 3 + channel] !== value)) mistakes.push(i);
    }
    expect(mistakes).toEqual([]);
    expect(bake({ type: "color", params: {} })).toEqual(bytes);
  });

  it("produces grayscale for -100 saturation and full mono, and keeps zero intensity neutral", () => {
    const mono = bake({ type: "preset", presetId: "mono", intensity: 100 });
    expect(bake({ type: "color", params: { saturation: -100 } })).toEqual(mono);
    for (let i = 0; i < mono.length; i += 3) {
      if (mono[i] !== mono[i + 1] || mono[i] !== mono[i + 2]) throw new Error(`Chroma at node ${i / 3}`);
    }
    expect(node(mono, 32, 0, 0)).toEqual([54, 54, 54]);
    expect(bake({ type: "preset", presetId: "mono", intensity: 0 })).toEqual(bake());
  });

  it("keeps brightness monotonic and clamps nonfinite or excessive controls", () => {
    const darker = bake({ type: "color", params: { brightness: -25 } });
    const lighter = bake({ type: "color", params: { brightness: 25 } });
    expect(node(darker, 16, 16, 16)).toEqual([96, 96, 96]);
    expect(node(lighter, 16, 16, 16)).toEqual([159, 159, 159]);
    expect(darker.every((value, index) => value <= lighter[index])).toBe(true);
    expect(bake({ type: "color", params: { brightness: Infinity } })).toEqual(bake());
    expect(bake({ type: "color", params: { exposure: 300 } })).toEqual(
      bake({ type: "color", params: { exposure: 100 } }),
    );
  });

  it("preserves stack order, omits disabled effects and hashes by the actual bytes", () => {
    const mono = { type: "preset", presetId: "mono", intensity: 100 } as const;
    const warm = { type: "color", params: { temperature: 50 } } as const;
    const first = bakeLut([warm, mono]);
    expect(bakeLut([warm, mono])).toEqual(first);
    expect(bakeLut([mono, warm]).lutId).not.toBe(first.lutId);
    expect(bakeLut([{ ...warm, enabled: false }, mono])).toEqual(bakeLut([mono]));
    expect(() => bakeLut([{ ...mono, presetId: "__proto__" }])).toThrow(RangeError);
  });
});
