import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  bakeCubeLutToU8RgbBase64,
  CubeLutError,
  decodeU8RgbBase64ToCubeLut,
  parseCubeLut,
  sampleCubeLut,
  type ParsedCubeLut,
} from "../lib/engine/cube-lut";
import { bakeLut, type LutEffect } from "../lib/engine/lut";
import { bakeProjectLook } from "../lib/render-plan/look";

type RGB = readonly [number, number, number];
type MapFn = (r: number, g: number, b: number) => RGB;

interface CubeOptions {
  size: number;
  map: MapFn;
  title?: string;
  domainMin?: RGB;
  domainMax?: RGB;
  bom?: boolean;
  eol?: string;
  comments?: boolean;
}

const formatNumber = (value: number) => value.toFixed(9);

function buildCube(options: CubeOptions): string {
  const { size, map, title, domainMin, domainMax, bom, eol = "\n", comments } = options;
  const lines: string[] = [];
  if (comments) lines.push("# generated test LUT");
  if (title !== undefined) lines.push(`TITLE "${title}"`);
  lines.push(`LUT_3D_SIZE ${size}`);
  if (domainMin) lines.push(`DOMAIN_MIN ${domainMin.map(formatNumber).join(" ")}`);
  if (domainMax) lines.push(`DOMAIN_MAX ${domainMax.map(formatNumber).join(" ")}`);
  const last = size - 1;
  for (let b = 0; b < size; b++) {
    for (let g = 0; g < size; g++) {
      for (let r = 0; r < size; r++) {
        const [red, green, blue] = map(r / last, g / last, b / last);
        let line = `${formatNumber(red)} ${formatNumber(green)} ${formatNumber(blue)}`;
        if (comments) line += " # trailing comment";
        lines.push(line);
      }
    }
  }
  const body = lines.join(eol) + eol;
  return (bom ? "\uFEFF" : "") + body;
}

function expectCubeError(action: () => unknown, code: CubeLutError["code"]): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CubeLutError);
  expect((caught as CubeLutError).code).toBe(code);
}

function referenceSample(lut: ParsedCubeLut, rgb: RGB): RGB {
  const last = lut.size - 1;
  const coord = rgb.map((value, channel) => {
    const raw = (value - lut.domainMin[channel]) / (lut.domainMax[channel] - lut.domainMin[channel]);
    return Math.max(0, Math.min(1, raw)) * last;
  });
  const low = coord.map((value) => Math.min(Math.floor(value), last));
  const high = low.map((value) => Math.min(value + 1, last));
  const frac = coord.map((value, channel) => value - low[channel]);
  const out: number[] = [];
  for (let channel = 0; channel < 3; channel++) {
    let sum = 0;
    for (let corner = 0; corner < 8; corner++) {
      const rb = corner & 1;
      const gb = (corner >> 1) & 1;
      const bb = (corner >> 2) & 1;
      const r = rb ? high[0] : low[0];
      const g = gb ? high[1] : low[1];
      const b = bb ? high[2] : low[2];
      const weight = (rb ? frac[0] : 1 - frac[0]) * (gb ? frac[1] : 1 - frac[1]) * (bb ? frac[2] : 1 - frac[2]);
      sum += lut.table[((b * lut.size + g) * lut.size + r) * 3 + channel] * weight;
    }
    out.push(Math.max(0, Math.min(1, sum)));
  }
  return out as unknown as RGB;
}

function expectRgbClose(actual: RGB, expected: RGB, precision = 6): void {
  for (let channel = 0; channel < 3; channel++) {
    expect(actual[channel]).toBeCloseTo(expected[channel], precision);
  }
}

const adjustmentParams = {
  brightness: 10,
  contrast: 20,
  saturation: -20,
  exposure: 0,
  temperature: 40,
  highlights: 0,
  shadows: 0,
  fade: 20,
};

const fullAdjustments = { ...adjustmentParams, sharpness: 30, vignetteAmount: 40 };

describe("parseCubeLut and sampleCubeLut", () => {
  it("parses identity 2³ and 17³ LUTs and samples exact identity across grid points and midpoints", () => {
    for (const size of [2, 17]) {
      const lut = parseCubeLut(buildCube({ size, title: "Identity", map: (r, g, b) => [r, g, b] }));
      expect(lut.size).toBe(size);
      expect(lut.title).toBe("Identity");
      expect(lut.domainMin).toStrictEqual([0, 0, 0]);
      expect(lut.domainMax).toStrictEqual([1, 1, 1]);
      expect(lut.table).toBeInstanceOf(Float32Array);
      expect(lut.table.length).toBe(size ** 3 * 3);

      const samples: RGB[] = [
        [0, 0, 0],
        [1, 1, 1],
        [0.25, 0.5, 0.75],
        [0.5, 0.125, 0.875],
        [0.03125, 0.96875, 0.34375],
      ];
      for (let i = 0; i < size; i++) {
        samples.push([i / (size - 1), (size - 1 - i) / (size - 1), i / (size - 1)]);
      }
      for (const sample of samples) {
        expectRgbClose(sampleCubeLut(lut, sample), sample, 9);
      }
    }
  });

  it("performs exact trilinear interpolation for non-trivial 2³, 4³ and 17³ LUTs", () => {
    const maps: [number, MapFn][] = [
      [2, (r, g, b) => [b, r, g]],
      [4, (r, g, b) => [1 - r, g * g, (b + r) / 2]],
      [17, (r, g, b) => [Math.min(1, r + 0.1), Math.max(0, g - 0.15), Math.sqrt(b)]],
    ];
    for (const [size, map] of maps) {
      const lut = parseCubeLut(buildCube({ size, map }));
      const samples: RGB[] = [
        [0, 0, 0],
        [1, 1, 1],
        [0.25, 0.5, 0.75],
        [0.123, 0.456, 0.789],
        [0.999, 0.001, 0.5],
      ];
      for (const sample of samples) {
        expectRgbClose(sampleCubeLut(lut, sample), referenceSample(lut, sample), 7);
      }
      if (size === 2) {
        // Channel swap at a cell interior with known weights.
        const p: RGB = [0.25, 0.5, 0.75];
        const expected: RGB = [0.75, 0.25, 0.5];
        expectRgbClose(sampleCubeLut(lut, p), expected, 7);
      }
    }
  });

  it("maps custom DOMAIN_MIN/DOMAIN_MAX ranges, clamps out-of-range input and clamps output", () => {
    const lut = parseCubeLut(buildCube({
      size: 4,
      domainMin: [-1, 0, -2],
      domainMax: [3, 2, 2],
      map: (r, g, b) => [r * 2 - 0.5, g, b + 0.5],
    }));
    expect(lut.domainMin).toStrictEqual([-1, 0, -2]);
    expect(lut.domainMax).toStrictEqual([3, 2, 2]);

    // Mid-domain for every channel evaluates at normalized (0.5, 0.5, 0.5).
    const mid = sampleCubeLut(lut, [1, 1, 0]);
    // Entries are clamped to [0, 1] at parse time (blue 1.1667 -> 1), so the blend is (0.8333 + 1) / 2.
    expectRgbClose(mid, [0.5, 0.5, 11 / 12], 5);

    // Below/above the domain clamps the coordinate, and outputs are clamped to [0, 1].
    const low = sampleCubeLut(lut, [-100, -100, -100]);
    expectRgbClose(low, [0, 0, 0.5]);
    const high = sampleCubeLut(lut, [100, 100, 100]);
    expectRgbClose(high, [1, 1, 1]);

    // Table values are clamped to [0, 1] at parse time (-0.5 -> 0).
    expect(Array.from(lut.table.slice(0, 3))).toStrictEqual([0, 0, 0.5]);
  });

  it("supports TITLE trimming/capping, comments, trailing comments, CRLF and UTF-8 BOM", () => {
    const longTitle = `  ${"A".repeat(100)}  `;
    const parsed = parseCubeLut(buildCube({
      size: 2,
      title: longTitle,
      bom: true,
      eol: "\r\n",
      comments: true,
      map: (r, g, b) => [b, r, g],
    }));
    expect(parsed.title).toBe("A".repeat(80));

    const crOnly = parseCubeLut(buildCube({
      size: 2,
      title: "  Spaced  ",
      bom: true,
      eol: "\r",
      comments: true,
      map: (r, g, b) => [1 - r, 1 - g, 1 - b],
    }));
    expect(crOnly.title).toBe("Spaced");

    const fullLineComments = [
      "# leading comment",
      'TITLE "Commented" # title comment',
      "LUT_3D_SIZE 2 # size comment",
      "",
      "0 0 0 # black",
      "# another comment",
      "1 0 0",
      "0 1 0",
      "1 1 0",
      "0 0 1",
      "1 0 1",
      "0 1 1",
      "1 1 1 # white",
    ].join("\n");
    const lut = parseCubeLut(fullLineComments);
    expect(lut.title).toBe("Commented");
    expectRgbClose(sampleCubeLut(lut, [1, 0, 0]), [1, 0, 0]);
  });
});

describe("bakeCubeLutToU8RgbBase64 and decodeU8RgbBase64ToCubeLut", () => {
  it("bakes identity LUTs to the same bytes as bakeLut([]) and bakeProjectLook returns null", () => {
    const identityBaked = bakeLut([]);
    for (const size of [2, 17, 33]) {
      const lut = parseCubeLut(buildCube({ size, map: (r, g, b) => [r, g, b] }));
      const baked = bakeCubeLutToU8RgbBase64(lut);
      expect(baked.size).toBe(33);
      expect(baked.data.length).toBe(143_748);
      expect(baked.data).toBe(identityBaked.data);
      expect(baked.lutId).toBe(identityBaked.lutId);
      expect(baked.lutId).toBe(createHash("sha256").update(Buffer.from(baked.data, "base64")).digest("hex"));

      const filter = { id: "custom-identity", name: "Identity", intensity: 100, customLutData: baked.data };
      expect(bakeProjectLook(filter, null)).toBeNull();
      // Precedence: customLutData beats a known preset id, and identity is still a no-op.
      expect(bakeProjectLook({ ...filter, id: "warm" }, null)).toBeNull();
    }
  });

  it("decodes baked u8rgb Base64 back into a 33³ cube LUT and resamples deterministically", () => {
    const source = parseCubeLut(buildCube({ size: 17, map: (r, g, b) => [b, 1 - r, g] }));
    const baked = bakeCubeLutToU8RgbBase64(source);
    const decoded = decodeU8RgbBase64ToCubeLut(baked.data);
    expect(decoded).not.toBeNull();
    expect(decoded!.size).toBe(33);
    expect(decoded!.title).toBeUndefined();
    expect(decoded!.domainMin).toStrictEqual([0, 0, 0]);
    expect(decoded!.domainMax).toStrictEqual([1, 1, 1]);
    expect(decoded!.table).toBeInstanceOf(Float32Array);
    expect(decoded!.table.length).toBe(33 ** 3 * 3);

    const bytes = Buffer.from(baked.data, "base64");
    expect(decoded!.table[0]).toBe(bytes[0] / 255);
    expect(decoded!.table[decoded!.table.length - 1]).toBe(bytes[bytes.length - 1] / 255);
    expect(decodeU8RgbBase64ToCubeLut(baked.data, 33)!.size).toBe(33);
    expect(bakeCubeLutToU8RgbBase64(decoded!)).toEqual(baked);
  });

  it("bakes non-trivial LUTs and wires into bakeProjectLook with intensity and color adjustments", () => {
    const source = parseCubeLut(buildCube({ size: 4, map: (r, g, b) => [1 - r, 1 - g, 1 - b] }));
    const baked = bakeCubeLutToU8RgbBase64(source);
    const decoded = decodeU8RgbBase64ToCubeLut(baked.data)!;
    const filterAt = (intensity: number) => ({
      id: "custom-invert",
      name: "Invert",
      intensity,
      customLutData: baked.data,
    });
    const cubeEffect = (intensity: number): LutEffect => ({ type: "cube", lut: decoded, intensity });

    expect(bakeProjectLook(filterAt(0), null)).toBeNull();
    expect(bakeProjectLook(filterAt(-10), null)).toBeNull();
    expect(bakeProjectLook(filterAt(50), null)!.lutId).toBe(bakeLut([cubeEffect(50)]).lutId);
    expect(bakeProjectLook(filterAt(100), null)!.lutId).toBe(bakeLut([cubeEffect(100)]).lutId);

    // A non-100 intensity differs from full strength.
    expect(bakeProjectLook(filterAt(50), null)!.lutId).not.toBe(bakeProjectLook(filterAt(100), null)!.lutId);

    const full = bakeProjectLook(filterAt(100), null)!;
    const bytes = Buffer.from(full.data, "base64");
    // Corner (0,0,0) maps to white under inversion: index 0 is (0,0,0) -> (255,255,255).
    expect([bytes[0], bytes[1], bytes[2]]).toStrictEqual([255, 255, 255]);
    // Last node (32,32,32) -> black.
    const last = bytes.length - 3;
    expect([bytes[last], bytes[last + 1], bytes[last + 2]]).toStrictEqual([0, 0, 0]);

    // Precedence over a known preset id.
    expect(bakeProjectLook({ ...filterAt(100), id: "warm" }, null)!.lutId).toBe(bakeLut([cubeEffect(100)]).lutId);
    expect(bakeProjectLook({ ...filterAt(100), id: "warm" }, null)!.lutId)
      .not.toBe(bakeLut([{ type: "preset", presetId: "warm", intensity: 100 }]).lutId);

    // Combined with pointwise colorAdjustments (spatial sharpness/vignette ignored).
    const combined = bakeProjectLook(filterAt(100), fullAdjustments)!;
    expect(combined.lutId).toBe(bakeLut([
      cubeEffect(100),
      { type: "color", params: adjustmentParams },
    ]).lutId);
  });

  it("rejects malformed Base64 safely and bakeProjectLook returns null for corrupted customLutData", () => {
    const valid = bakeCubeLutToU8RgbBase64(parseCubeLut(buildCube({ size: 2, map: (r, g, b) => [r, g, b] })));
    const invalid: unknown[] = [
      null,
      undefined,
      123,
      {},
      "",
      "not-base64",
      `${valid.data}=`,
      valid.data.slice(0, -1),
      `${valid.data}A`,
      `${"!".repeat(4)}${valid.data.slice(4)}`,
      valid.data.replace(/^./, "="),
    ];
    for (const data of invalid) {
      expect(decodeU8RgbBase64ToCubeLut(data as string)).toBeNull();
    }
    expect(decodeU8RgbBase64ToCubeLut(valid.data, 1)).toBeNull();
    expect(decodeU8RgbBase64ToCubeLut(valid.data, 66)).toBeNull();
    expect(decodeU8RgbBase64ToCubeLut(valid.data, 32)).toBeNull();

    const corruptedFilters: unknown[] = [
      { id: "custom", name: "Bad", intensity: 100, customLutData: valid.data.slice(0, -1) },
      { id: "custom", name: "Bad", intensity: 100, customLutData: "!!!" },
      { id: "custom", name: "Bad", intensity: 100, customLutData: "" },
      { id: "custom", name: "Bad", intensity: 100, customLutData: null },
      { id: "custom", name: "Bad", intensity: 100, customLutData: 42 },
      { id: "custom", name: "Bad", intensity: 100, customLutData: ["x"] },
    ];
    for (const filter of corruptedFilters) {
      expect(() => bakeProjectLook(filter, null)).not.toThrow();
      expect(bakeProjectLook(filter, null)).toBeNull();
    }
    const withAdjustments = { id: "custom", name: "Bad", intensity: 100, customLutData: "bad" };
    expect(() => bakeProjectLook(withAdjustments, fullAdjustments)).not.toThrow();
    expect(bakeProjectLook(withAdjustments, fullAdjustments)!.lutId).toBe(
      bakeLut([{ type: "color", params: adjustmentParams }]).lutId,
    );
  });
});

describe("parseCubeLut error codes", () => {
  it("rejects empty input with EMPTY", () => {
    for (const text of ["", "   \n\t\r\n", "\uFEFF", "\uFEFF  \n", "# only a comment\n"]) {
      expectCubeError(() => parseCubeLut(text), "EMPTY");
    }
  });

  it("rejects 1D LUTs with UNSUPPORTED_1D", () => {
    for (const text of [
      "LUT_1D_SIZE 16\n0 0 0\n",
      'TITLE "one"\nLUT_1D_SIZE 2\n0 0 0\n1 1 1\n',
      "LUT_1D_SIZE\n",
    ]) {
      expectCubeError(() => parseCubeLut(text), "UNSUPPORTED_1D");
    }
  });

  const validSize2Entries = "\n".repeat(0) +
    ["0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1"].join("\n");

  it("rejects missing, duplicate, out-of-range and non-integer LUT_3D_SIZE with INVALID_SIZE", () => {
    const cases: string[] = [
      validSize2Entries,
      "",
      "   ",
      "LUT_3D_SIZE 0\n",
      "LUT_3D_SIZE 1\n",
      "LUT_3D_SIZE 66\n",
      "LUT_3D_SIZE 2.5\n",
      "LUT_3D_SIZE 2.0\n",
      "LUT_3D_SIZE two\n",
      "LUT_3D_SIZE -2\n",
      "LUT_3D_SIZE\n",
      "LUT_3D_SIZE 2 2\n",
      `LUT_3D_SIZE 2\nLUT_3D_SIZE 2\n${validSize2Entries}`,
    ];
    for (const text of cases) {
      // Empty/blank strings are EMPTY; skip those here except via explicit checks.
      if (text.trim().length === 0) {
        expectCubeError(() => parseCubeLut(text), "EMPTY");
        continue;
      }
      expectCubeError(() => parseCubeLut(text), "INVALID_SIZE");
    }
  });

  it("rejects invalid DOMAIN_MIN/DOMAIN_MAX with INVALID_DOMAIN", () => {
    const cases = [
      `LUT_3D_SIZE 2\nDOMAIN_MIN 0.5 0 0\nDOMAIN_MAX 0.5 1 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN 2 0 0\nDOMAIN_MAX 1 1 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MAX 0 1 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN -1 0 0\nDOMAIN_MAX 1 -1 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN NaN 0 0\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MAX 1 Inf 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN abc 0 0\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN 0 0\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MAX 1 1 1 1\n${validSize2Entries}`,
      `LUT_3D_SIZE 2\nDOMAIN_MIN\n${validSize2Entries}`,
    ];
    for (const text of cases) {
      expectCubeError(() => parseCubeLut(text), "INVALID_DOMAIN");
    }
  });

  it("rejects malformed data lines with MALFORMED_LINE", () => {
    const cases = [
      "LUT_3D_SIZE 2\n0 0\n",
      "LUT_3D_SIZE 2\n0 0 0 0\n",
      "LUT_3D_SIZE 2\n0 NaN 0\n",
      "LUT_3D_SIZE 2\n0 Inf 0\n",
      "LUT_3D_SIZE 2\n0 -Infinity 0\n",
      "LUT_3D_SIZE 2\n0 abc 0\n",
      "LUT_3D_SIZE 2\n0,0,0\n",
      'LUT_3D_SIZE 2\nTITLE unquoted\n0 0 0\n',
    ];
    for (const text of cases) {
      expectCubeError(() => parseCubeLut(text), "MALFORMED_LINE");
    }
  });

  it("rejects too few and too many entries with ENTRY_COUNT_MISMATCH", () => {
    const entries = validSize2Entries.split("\n");
    expectCubeError(
      () => parseCubeLut(`LUT_3D_SIZE 2\n${entries.slice(0, -1).join("\n")}`),
      "ENTRY_COUNT_MISMATCH",
    );
    expectCubeError(
      () => parseCubeLut(`LUT_3D_SIZE 2\n${entries.join("\n")}\n0 0 0\n`),
      "ENTRY_COUNT_MISMATCH",
    );
    expectCubeError(() => parseCubeLut("LUT_3D_SIZE 2\n"), "ENTRY_COUNT_MISMATCH");
    expectCubeError(() => parseCubeLut("LUT_3D_SIZE 3\n" + entries.join("\n")), "ENTRY_COUNT_MISMATCH");
  });

  it("rejects input larger than 16 MB with TOO_LARGE", () => {
    const tooLarge = "x".repeat(16 * 1024 * 1024 + 1);
    expectCubeError(() => parseCubeLut(tooLarge), "TOO_LARGE");
  });
});

describe("review regressions", () => {
  it("rejects a huge malformed numeric token without backtracking", () => {
    const text = "LUT_3D_SIZE 2\n" + "1".repeat(80_000) + "x 0 0";
    const startedAt = performance.now();
    expectCubeError(() => parseCubeLut(text), "MALFORMED_LINE");
    // The quadratic pattern took about 3 s; the bound leaves headroom for slow CI.
    expect(performance.now() - startedAt).toBeLessThan(500);
  });

  it("accepts numeric tokens up to 64 characters only", () => {
    const cube = (token: string) => "LUT_3D_SIZE 2\n" + `${token} 0 0\n`.repeat(8);
    expect(parseCubeLut(cube("0." + "1".repeat(62))).size).toBe(2);
    expectCubeError(() => parseCubeLut(cube("0." + "1".repeat(63))), "MALFORMED_LINE");
  });

  const body = (value: string) =>
    ["LUT_3D_SIZE 2", ...Array.from({ length: 8 }, () => `${value} ${value} ${value}`)].join("\n");

  it("clamps huge entries so interpolation never yields NaN", () => {
    const lut = parseCubeLut(body("1e39"));
    expect(Array.from(lut.table).every((v) => v === 1)).toBe(true);
    const out = sampleCubeLut(lut, [0.5, 0.5, 0.5]);
    expect(out.every((v) => Number.isFinite(v) && v === 1)).toBe(true);
    const negative = parseCubeLut(body("-1e39"));
    expect(sampleCubeLut(negative, [0.3, 0.3, 0.3])).toEqual([0, 0, 0]);
  });

  it("handles a domain whose span overflows to Infinity", () => {
    const text = [
      "LUT_3D_SIZE 2",
      "DOMAIN_MIN -1e308 -1e308 -1e308",
      "DOMAIN_MAX 1e308 1e308 1e308",
      "0 0 0", "1 0 0", "0 1 0", "1 1 0", "0 0 1", "1 0 1", "0 1 1", "1 1 1",
    ].join("\n");
    const lut = parseCubeLut(text);
    const out = sampleCubeLut(lut, [0, 0, 0]);
    for (const channel of out) expect(channel).toBeCloseTo(0.5, 6);
  });

  it("measures the 16 MB limit in UTF-8 bytes, not UTF-16 units", () => {
    const valid = body("0.5");
    const multibyte = `#${"あ".repeat(6_000_000)}\n${valid}`;
    expect(multibyte.length).toBeLessThan(16 * 1024 * 1024);
    expectCubeError(() => parseCubeLut(multibyte), "TOO_LARGE");
    const astral = `#${"😀".repeat(4_200_000)}\n${valid}`; // 4 bytes per pair, 8.4M code units
    expectCubeError(() => parseCubeLut(astral), "TOO_LARGE");
    const small = `#${"あ".repeat(1000)}\n${valid}`;
    expect(parseCubeLut(small).size).toBe(2);
  });

  it("keeps # inside a quoted TITLE and still strips real comments", () => {
    expect(parseCubeLut(`TITLE "Film #1"\n${body("0.5")}`).title).toBe("Film #1");
    expect(parseCubeLut(`TITLE "Film #1" # trailing\n${body("0.5")}`).title).toBe("Film #1");
    expect(parseCubeLut(`# full line\nTITLE "Plain"\n${body("0.5")} # tail`).title).toBe("Plain");
  });
});
