/**
 * 逆再生書き出し(renderReverse)R3 受け入れテスト(凍結対象): 共有テストベクタ reverse-v2.json の独立検算。
 * 正本は SPEC `.omc/plans/render-plan-v2-reverse-spec.md` §4・§6.5・§9.1 のファイル C(RV-B-49〜51)・§10。
 * lib/ も scripts/gen-reverse-vectors.mjs も使わず、SPEC の文面から BigInt で書き直した計算でベクタを検算する。
 * ベクタ(と生成器)は実装前に確定済みなので、このファイルは実装前から通る。変更せず、食い違いは仕様修正として差し戻すこと。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const VECTOR_FILE = join(__dirname, "..", "modules", "native-export", "test-vectors", "reverse-v2.json");

type Frame = [number, number, number];
interface FrameMapCase { id: string; ptsUs: number[]; inUs: number; outUs: number; frames: Frame[] }
interface Vectors {
  schema: number;
  capabilities: string[];
  reverseVersion: number;
  limits: Record<string, number>;
  windows: { valid: { id: string; inUs: number; outUs: number }[]; invalid: { id: string; inUs: number; outUs: number; expect: string }[] };
  frameMaps: { valid: FrameMapCase[]; invalid: (Omit<FrameMapCase, "frames"> & { expect: string })[] };
  audio: { id: string; inUs: number; outUs: number; sampleRate: number; first: number; count: number }[];
  sources: { id: string; width: number; height: number; allowed: boolean }[];
  bitrates: { id: string; width: number; height: number; bitrate: number }[];
  bytes: { id: string; inUs: number; outUs: number; width: number; height: number; bytes: number }[];
  outputs: { id: string; frames: Frame[]; writtenPtsUs: number[]; matches: boolean }[];
}

const SEVEN = ["geom.crop", "geom.flip", "key.opacity", "key.transform", "look.lut33", "time.freeze", "trans.fade"];

function load(): Vectors {
  expect(existsSync(VECTOR_FILE), `${VECTOR_FILE} がありません(node scripts/gen-reverse-vectors.mjs)`).toBe(true);
  return JSON.parse(readFileSync(VECTOR_FILE, "utf8")) as Vectors;
}

// ---------------------------------------------------------------------------
// SPEC §4 / §6.5 からの独立した検算用の計算(BigInt)
// ---------------------------------------------------------------------------

const big = (value: number): bigint => BigInt(value);
const bmin = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const bmax = (a: bigint, b: bigint): bigint => (a > b ? a : b);

/** §6.5 */
function windowOk(inUs: number, outUs: number): boolean {
  if (!Number.isFinite(inUs) || !Number.isFinite(outUs) || !Number.isInteger(inUs) || !Number.isInteger(outUs)) return false;
  return inUs >= 0 && inUs < outUs && outUs <= 86_400_000_000 && outUs - inUs <= 60_000_000;
}

/** §4.3。重複と対象 0 枚は null(= E_INPUT_UNREADABLE)。戻りは [元素材 PTS, V の PTS, 表示長] */
function mirror(ptsUs: number[], inUs: number, outUs: number): Frame[] | null {
  const sorted = ptsUs.map(big).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) if (sorted[i] === sorted[i - 1]) return null;
  const a = big(inUs);
  const b = big(outUs);
  const hits: number[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const startsBeforeOut = sorted[i]! < b;
    const endsAfterIn = i === sorted.length - 1 ? true : sorted[i + 1]! > a;
    if (startsBeforeOut && endsAfterIn) hits.push(i);
  }
  if (hits.length === 0) return null;
  const lowest = Math.min(...hits);
  return [...hits].reverse().map((i): Frame => {
    const shownUntil = i === sorted.length - 1 ? b : bmin(sorted[i + 1]!, b);
    const shownFrom = i === lowest ? a : sorted[i]!;
    return [Number(sorted[i]), Number(b - shownUntil), Number(shownUntil - shownFrom)];
  });
}

/** §4.6 */
function audioRange(inUs: number, outUs: number, sampleRate: number): [number, number] {
  const sr = big(sampleRate);
  const first = (big(inUs) * sr + 500_000n) / 1_000_000n;
  const last = (big(outUs) * sr + 500_000n) / 1_000_000n;
  return [Number(first), Number(last - first)];
}

/** §4.10 */
const allowed = (w: number, h: number): boolean => w > 0 && h > 0 && Math.max(w, h) <= 1920 && Math.min(w, h) <= 1080;
const bitrateOf = (w: number, h: number): number => Number(bmin(bmax(big(w) * big(h) * 20n, 4_000_000n), 48_000_000n));
function bytesOf(inUs: number, outUs: number, w: number, h: number): number {
  const product = (big(outUs) - big(inUs)) * big(bitrateOf(w, h));
  const quotient = product / 4_000_000n;
  return Number(33_554_432n + quotient + (product % 4_000_000n === 0n ? 0n : 1n));
}
function outputOk(frames: Frame[], written: number[]): boolean {
  if (frames.length !== written.length) return false;
  return frames.every((frame, k) => {
    const off = big(written[k]!) - big(frame[1]);
    const within = (off < 0n ? -off : off) <= 1000n;
    return within && (k === 0 || written[k]! > written[k - 1]!);
  });
}

const cfr30 = (count: number, first = 0): number[] =>
  Array.from({ length: count }, (_, i) => Number((BigInt(first + i) * 1_000_000n + 15n) / 30n));

// ---------------------------------------------------------------------------
// RV-B-49
// ---------------------------------------------------------------------------

describe("reverse-v2.json (RV-B-49〜51)", () => {
  it("RV-B-49 ファイルの骨格・定数・必須 id(§10.2・§10.3)", () => {
    const v = load();
    expect(v.schema).toBe(1);
    expect(v.capabilities).toStrictEqual(["audio.duck", "audio.eq", "audio.fade", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", ...[...SEVEN, "layer.multi", "overlay.sticker", "trans.motion", "key.mask"].sort()]);
    expect(v.reverseVersion).toBe(1);
    expect(v.limits).toStrictEqual({ maxWindowUs: 60_000_000, maxSourceUs: 86_400_000_000, maxLongEdge: 1920, maxShortEdge: 1080, ptsToleranceUs: 1000 });

    const ids = (list: { id: string }[]) => list.map((e) => e.id);
    const needs = (list: { id: string }[], wanted: string[], label: string) => {
      for (const id of wanted) expect(ids(list), `${label} に ${id}`).toContain(id);
      expect(new Set(ids(list)).size, `${label} の id が重複しない`).toBe(list.length);
    };
    needs(v.windows.valid, ["min_window", "max_window", "end_of_day", "trim_example"], "windows.valid");
    needs(v.windows.invalid, ["equal", "inverted", "negative_in", "fractional_in", "fractional_out", "window_over_limit", "out_over_day"], "windows.invalid");
    needs(
      v.frameMaps.valid,
      [
        "cfr_full", "cfr_trim", "sparse_window", "eof_hold", "decode_order", "late_track_start", "boundary_exact", "inside_one_frame",
        "one_microsecond", "after_last_frame", "negative_pts", "superset_invariance", "superset_invariance_subset", "fps240",
        "max_window_frames",
      ],
      "frameMaps.valid",
    );
    needs(v.frameMaps.invalid, ["empty_list", "all_at_or_after_out", "duplicate_pts", "duplicate_outside_window"], "frameMaps.invalid");
    expect(v.frameMaps.valid.filter((c) => /^vfr_random_\d+$/.test(c.id)).length).toBeGreaterThanOrEqual(30);
    for (const c of v.frameMaps.valid.filter((entry) => entry.id.startsWith("vfr_random_"))) {
      expect(c.ptsUs.length, c.id).toBeGreaterThanOrEqual(50);
      expect(c.ptsUs.length, c.id).toBeLessThanOrEqual(200);
    }
    expect(v.audio.length).toBeGreaterThanOrEqual(20);
    for (const rate of [8000, 44100, 48000, 96000, 192000]) expect(v.audio.some((a) => a.sampleRate === rate), `audio ${rate} Hz`).toBe(true);
    expect(v.sources.length).toBeGreaterThanOrEqual(11);
    expect(v.bitrates.length).toBeGreaterThanOrEqual(8);
    expect(v.bytes.length).toBeGreaterThanOrEqual(8);
    expect(v.outputs.length).toBeGreaterThanOrEqual(8);
    for (const list of [v.audio, v.sources, v.bitrates, v.bytes, v.outputs, v.frameMaps.valid, v.frameMaps.invalid, v.windows.valid, v.windows.invalid]) {
      expect(new Set(ids(list)).size).toBe(list.length);
    }
  });

  // §4.9 の数値表を、ベクタと計算のどちらにも頼らず直書きで確認する
  it("RV-B-49 §4.9 の代表値が直書きと一致する", () => {
    const v = load();
    const map = (id: string) => v.frameMaps.valid.find((c) => c.id === id)!.frames;
    expect(map("cfr_full")).toHaveLength(90);
    expect(map("cfr_full")[0]).toStrictEqual([2966667, 0, 33333]);
    expect(map("cfr_full")[1]).toStrictEqual([2933333, 33333, 33334]);
    expect(map("cfr_full")[89]).toStrictEqual([0, 2966667, 33333]);
    expect(map("cfr_trim")).toHaveLength(60);
    expect(map("cfr_trim").slice(0, 3)).toStrictEqual([[2466667, 0, 16633], [2433333, 16633, 33334], [2400000, 49967, 33333]]);
    expect(map("cfr_trim").slice(-2)).toStrictEqual([[533333, 1916633, 33334], [500000, 1949967, 16733]]);
    expect(map("sparse_window")).toStrictEqual([[800000, 0, 50000], [600000, 50000, 200000], [400000, 250000, 200000], [200000, 450000, 200000], [0, 650000, 150000]]);
    expect(map("eof_hold")).toHaveLength(30);
    expect(map("eof_hold")[0]).toStrictEqual([966667, 0, 2033333]);
    expect(map("eof_hold")[1]).toStrictEqual([933333, 2033333, 33334]);
    expect(map("eof_hold")[29]).toStrictEqual([0, 2966667, 33333]);
    expect(map("late_track_start")).toHaveLength(15);
    expect(map("late_track_start")[0]).toStrictEqual([966667, 0, 33333]);
    expect(map("late_track_start")[14]).toStrictEqual([500000, 466667, 533333]);
    expect(map("boundary_exact")).toHaveLength(15);
    expect(map("boundary_exact")[14]).toStrictEqual([500000, 466667, 33333]);
    expect(map("inside_one_frame")).toStrictEqual([[0, 0, 10000]]);
    expect(map("one_microsecond")).toStrictEqual([[1000000, 0, 1]]);
    expect(map("after_last_frame")).toStrictEqual([[966667, 0, 500000]]);
    expect(map("negative_pts")).toStrictEqual([[66667, 0, 33333], [33333, 33333, 33334], [0, 66667, 33333]]);
    expect(map("fps240")).toHaveLength(240);
    expect(map("fps240")[0]).toStrictEqual([995833, 0, 4167]);
    expect(map("max_window_frames")).toHaveLength(1800);
    expect(map("max_window_frames")[0]).toStrictEqual([59966667, 0, 33333]);
    expect(map("max_window_frames")[1799]).toStrictEqual([0, 59966667, 33333]);
    expect(map("decode_order")).toStrictEqual(map("cfr_trim"));
    expect(map("superset_invariance")).toStrictEqual(map("superset_invariance_subset"));

    const pairs: [number, number, number, number, number][] = [
      [0, 3_000_000, 48000, 0, 144000], [516_600, 2_483_300, 48000, 24797, 94401], [516_600, 2_483_300, 44100, 22782, 86732],
      [0, 10, 48000, 0, 0], [0, 11, 48000, 0, 1], [0, 60_000_000, 48000, 0, 2_880_000],
      [86_340_000_000, 86_400_000_000, 192000, 16_577_280_000, 11_520_000],
    ];
    for (const [inUs, outUs, rate, first, count] of pairs) {
      const hit = v.audio.find((a) => a.inUs === inUs && a.outUs === outUs && a.sampleRate === rate);
      expect(hit, `audio (${inUs}, ${outUs}, ${rate})`).toBeDefined();
      expect([hit!.first, hit!.count]).toStrictEqual([first, count]);
    }

    const bitrate = (w: number, h: number) => v.bitrates.find((b) => b.width === w && b.height === h)?.bitrate;
    expect([bitrate(1920, 1080), bitrate(1280, 720), bitrate(640, 360), bitrate(320, 180)]).toStrictEqual([41_472_000, 18_432_000, 4_608_000, 4_000_000]);
    const bytes = (inUs: number, outUs: number, w: number, h: number) =>
      v.bytes.find((b) => b.inUs === inUs && b.outUs === outUs && b.width === w && b.height === h)?.bytes;
    expect(bytes(0, 3_000_000, 1280, 720)).toBe(47_378_432);
    expect(bytes(0, 60_000_000, 1920, 1080)).toBe(655_634_432);
    expect(bytes(516_600, 2_483_300, 1280, 720)).toBe(42_616_986);
    expect(bytes(0, 1, 320, 180)).toBe(33_554_433);

    const source = (w: number, h: number) => v.sources.find((s) => s.width === w && s.height === h)?.allowed;
    expect([source(1920, 1080), source(1080, 1920), source(1280, 720), source(1920, 1088), source(1921, 1080), source(2560, 1440),
      source(3840, 2160), source(0, 1080), source(1920, 0), source(-1, -1), source(1, 1)]).toStrictEqual(
      [true, true, true, false, false, false, false, false, false, false, true],
    );
    // 入力の PTS 集合そのものも §4.9 の定義と一致する
    expect(v.frameMaps.valid.find((c) => c.id === "cfr_full")!.ptsUs).toStrictEqual(cfr30(90));
    expect(v.frameMaps.valid.find((c) => c.id === "fps240")!.ptsUs).toHaveLength(241);
  });

  // -------------------------------------------------------------------------
  // RV-B-50
  // -------------------------------------------------------------------------

  it("RV-B-50 frameMaps.valid 全件: 独立計算と厳密一致し、§4.3 の性質を満たす", () => {
    const v = load();
    expect(v.frameMaps.valid.length).toBeGreaterThanOrEqual(45);
    for (const c of v.frameMaps.valid) {
      const want = mirror(c.ptsUs, c.inUs, c.outUs);
      expect(want, `${c.id}: 独立計算が失敗した`).not.toBeNull();
      expect(c.frames, c.id).toStrictEqual(want);

      const { frames } = c;
      expect(frames.length, c.id).toBeGreaterThan(0);
      expect(frames[0]![1], `${c.id}: 先頭の PTS`).toBe(0);
      let total = 0;
      frames.forEach(([source, pts, duration], k) => {
        expect(duration, `${c.id}[${k}] 表示長`).toBeGreaterThanOrEqual(1);
        total += duration;
        if (k > 0) {
          const [prevSource, prevPts, prevDuration] = frames[k - 1]!;
          expect(pts, `${c.id}[${k}] PTS は狭義単調増加`).toBeGreaterThan(prevPts);
          expect(source, `${c.id}[${k}] 元素材 PTS は狭義単調減少`).toBeLessThan(prevSource);
          expect(pts, `${c.id}[${k}] 次の PTS = PTS + 表示長`).toBe(prevPts + prevDuration);
        }
      });
      expect(total, `${c.id}: 表示長の合計 = 窓の長さ`).toBe(c.outUs - c.inUs);
    }
    // 入力順に依存しない(昇順にしても結果が同じ)
    for (const c of v.frameMaps.valid) {
      expect(mirror([...c.ptsUs].sort((a, b) => a - b), c.inUs, c.outUs), `${c.id}: 昇順入力`).toStrictEqual(c.frames);
    }
    for (const c of v.frameMaps.invalid) {
      expect(mirror(c.ptsUs, c.inUs, c.outUs), `${c.id}: 失敗すべき入力`).toBeNull();
      expect(c.expect).toBe("E_INPUT_UNREADABLE");
    }
  });

  // -------------------------------------------------------------------------
  // RV-B-51
  // -------------------------------------------------------------------------

  it("RV-B-51 windows / audio / sources / bitrates / bytes / outputs 全件: 独立計算と一致", () => {
    const v = load();
    for (const w of v.windows.valid) expect(windowOk(w.inUs, w.outUs), `windows.valid ${w.id}`).toBe(true);
    for (const w of v.windows.invalid) {
      expect(windowOk(w.inUs, w.outUs), `windows.invalid ${w.id}`).toBe(false);
      expect(w.expect, w.id).toBe("E_PLAN_INVALID");
    }
    for (const a of v.audio) expect([a.first, a.count], `audio ${a.id}`).toStrictEqual(audioRange(a.inUs, a.outUs, a.sampleRate));
    for (const s of v.sources) expect(s.allowed, `sources ${s.id}`).toBe(allowed(s.width, s.height));
    for (const b of v.bitrates) expect(b.bitrate, `bitrates ${b.id}`).toBe(bitrateOf(b.width, b.height));
    for (const b of v.bytes) expect(b.bytes, `bytes ${b.id}`).toBe(bytesOf(b.inUs, b.outUs, b.width, b.height));
    for (const o of v.outputs) expect(o.matches, `outputs ${o.id}`).toBe(outputOk(o.frames, o.writtenPtsUs));
    expect(v.outputs.some((o) => o.matches)).toBe(true);
    expect(v.outputs.some((o) => !o.matches)).toBe(true);
    expect(v.bitrates.some((b) => b.bitrate === 4_000_000) && v.bitrates.some((b) => b.bitrate === 48_000_000)).toBe(true);

    // 数値はすべて JS の安全な整数(窓の不正例の小数だけが例外)
    const unsafe: string[] = [];
    const walk = (value: unknown, path: string) => {
      if (typeof value === "number" && !Number.isSafeInteger(value) && !path.startsWith(".windows.invalid")) unsafe.push(`${path}=${value}`);
      else if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`));
      else if (value && typeof value === "object") for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`);
    };
    walk(v, "");
    expect(unsafe).toStrictEqual([]);
  });
});
