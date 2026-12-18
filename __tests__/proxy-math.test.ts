/**
 * プロキシ自動トランスコード(proxy-transcode v1) R3 S7 独立受け入れテスト: ProxyMath(lib/proxy-math.ts)。
 * SPEC /tmp/px-spec.md §1・§5 のみから作成(実装は見ていない)。凍結対象: SPEC 改訂以外で編集しない。
 * 共有ベクタ: modules/native-export/test-vectors/proxy-v1.json(Kotlin / Swift のテストと共通)。
 * 期待値はこのファイル内で SPEC §1.2 の式から独立に再計算した参照実装(refDims)とも突き合わせる。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PROXY_AUDIO_BITRATE,
  PROXY_KEYFRAME_INTERVAL_SEC,
  PROXY_MATH_VERSION,
  PROXY_MAX_LONG_EDGE,
  PROXY_MAX_SOURCE_EDGE,
  PROXY_MIN_EDGE,
  computeProxyBitrate,
  computeProxyDimensions,
  orientedSize,
  validateProxyParams,
} from "../lib/proxy-math";

type Size = { width: number; height: number };
interface DimensionCase { id: string; width: number; height: number; maxResolution: number; expect: Size | null }
interface OrientedCase { id: string; codedWidth: number; codedHeight: number; rotationDegrees: number; expect: Size | null }
interface BitrateCase { id: string; maxResolution: number; quality: string; expect: number | null }
interface ValidateCase { id: string; sourceUri: string; outputUri: string; maxResolution: number; quality: string; expect: string | null }
interface Vectors {
  version: number;
  dimensions: DimensionCase[];
  oriented: OrientedCase[];
  bitrate: BitrateCase[];
  validate: ValidateCase[];
}

const VECTOR_FILE = join(__dirname, "..", "modules", "native-export", "test-vectors", "proxy-v1.json");
const vectors = JSON.parse(readFileSync(VECTOR_FILE, "utf8")) as Vectors;

const SRC = "file:///m/a.mp4";
const OUT = "file:///c/proxy_ab_720b.mp4";

/** SPEC §1.2 の式をそのまま書いた参照実装(整数演算のみ)。 */
function refDims(w: number, h: number, maxResolution: number): Size | null {
  const edgeOk = (n: number) => Number.isInteger(n) && n >= 16 && n <= 16384;
  if (!edgeOk(w) || !edgeOk(h) || (maxResolution !== 480 && maxResolution !== 720)) return null;
  const S = Math.min(w, h);
  const L = Math.max(w, h);
  const M = maxResolution;
  const C = 1920;
  let outS: number;
  let outL: number;
  if (S <= M && L <= C) {
    outS = S - (S % 2);
    outL = L - (L % 2);
  } else if (C * S < M * L) {
    outL = C;
    outS = 2 * Math.floor((S * C + L) / (2 * L));
  } else {
    outS = M;
    outL = 2 * Math.floor((L * M + S) / (2 * S));
  }
  if (outS < 16) return null;
  return w >= h ? { width: outL, height: outS } : { width: outS, height: outL };
}

const validate = (over: Partial<{ s: unknown; o: unknown; m: unknown; q: unknown }> = {}) =>
  validateProxyParams(
    ("s" in over ? over.s : SRC) as string,
    ("o" in over ? over.o : OUT) as string,
    ("m" in over ? over.m : 720) as number,
    ("q" in over ? over.q : "balanced") as string,
  );

describe("proxy-math: computeProxyDimensions", () => {
  it("PM-01 proxy-v1.json の dimensions 全ケースが期待値と一致する", () => {
    expect(vectors.version).toBe(1);
    expect(vectors.dimensions.length).toBeGreaterThanOrEqual(40);
    const ids = new Set(vectors.dimensions.map((c) => c.id));
    for (let n = 1; n <= 26; n += 1) {
      const id = `D${String(n).padStart(2, "0")}`;
      const present = ids.has(id) || ids.has(`${id}a`);
      expect(present, `${id} が proxy-v1.json にある`).toBe(true);
    }
    expect(ids.has("D27a")).toBe(true);
    for (const c of vectors.dimensions) {
      expect(computeProxyDimensions(c.width, c.height, c.maxResolution), c.id).toEqual(c.expect);
      // ベクタ自体もテスト内の参照実装と一致していること(ベクタの誤記を防ぐ)
      expect(refDims(c.width, c.height, c.maxResolution), `${c.id} (参照実装)`).toEqual(c.expect);
    }
  });

  it("PM-02 1920x1080 は 720 で 1280x720、480 で 854x480 になる", () => {
    expect(computeProxyDimensions(1920, 1080, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeProxyDimensions(1920, 1080, 480)).toEqual({ width: 854, height: 480 });
    expect(computeProxyDimensions(3840, 2160, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeProxyDimensions(3840, 2160, 480)).toEqual({ width: 854, height: 480 });
  });

  it("PM-03 縦長 1080x1920 は向きを保って 720x1280 になる", () => {
    expect(computeProxyDimensions(1080, 1920, 720)).toEqual({ width: 720, height: 1280 });
    expect(computeProxyDimensions(1080, 1920, 480)).toEqual({ width: 480, height: 854 });
    expect(computeProxyDimensions(1080, 3840, 720)).toEqual({ width: 540, height: 1920 });
    // 横長と縦長は転置の関係になる(正方形を除く)
    for (const [w, h] of [[1920, 1080], [2560, 1080], [1440, 1080], [853, 480], [3840, 1080]] as const) {
      for (const m of [480, 720]) {
        const landscape = computeProxyDimensions(w, h, m);
        const portrait = computeProxyDimensions(h, w, m);
        expect(landscape, `${w}x${h}@${m}`).not.toBeNull();
        expect(portrait, `${h}x${w}@${m}`).toEqual({ width: landscape!.height, height: landscape!.width });
      }
    }
  });

  it("PM-04 短辺が上限以下の素材は拡大せず偶数へ切り捨てる", () => {
    expect(computeProxyDimensions(1280, 720, 720)).toEqual({ width: 1280, height: 720 });
    expect(computeProxyDimensions(640, 360, 720)).toEqual({ width: 640, height: 360 });
    expect(computeProxyDimensions(641, 361, 720)).toEqual({ width: 640, height: 360 });
    expect(computeProxyDimensions(853, 480, 480)).toEqual({ width: 852, height: 480 });
    expect(computeProxyDimensions(1919, 719, 720)).toEqual({ width: 1918, height: 718 });
    expect(computeProxyDimensions(31, 17, 480)).toEqual({ width: 30, height: 16 });
    // 短辺 720 ちょうど・長辺 1920 ちょうどは縮小されない
    expect(computeProxyDimensions(1920, 720, 720)).toEqual({ width: 1920, height: 720 });
    expect(computeProxyDimensions(720, 1920, 720)).toEqual({ width: 720, height: 1920 });
  });

  it("PM-05 スケール後の辺は最近傍の偶数になり、奇数ちょうどは上の偶数になる", () => {
    // 最近傍: 1920x1080@480 の長辺は 853.33 → 854、2560x1080@720 は 1706.67 → 1706、2560x1080@480 は 1137.78 → 1138
    expect(computeProxyDimensions(1920, 1080, 480)?.width).toBe(854);
    expect(computeProxyDimensions(2560, 1080, 720)?.width).toBe(1706);
    expect(computeProxyDimensions(2560, 1080, 480)?.width).toBe(1138);
    expect(computeProxyDimensions(1442, 1080, 720)?.width).toBe(962); // 961.33 → 962
    expect(computeProxyDimensions(1445, 1440, 480)?.width).toBe(482); // 481.67 → 482
    // 奇数ちょうど(経路 3: 長辺 = L·M/S が奇数の整数)は上の偶数へ
    expect(computeProxyDimensions(1442, 1440, 720)).toEqual({ width: 722, height: 720 }); // 721 → 722
    expect(computeProxyDimensions(1440, 1442, 720)).toEqual({ width: 720, height: 722 });
    expect(computeProxyDimensions(1470, 1440, 720)).toEqual({ width: 736, height: 720 }); // 735 → 736
    expect(computeProxyDimensions(1443, 1440, 480)).toEqual({ width: 482, height: 480 }); // 481 → 482
    // 奇数ちょうど(経路 2: 短辺 = S·1920/L が奇数の整数)も上の偶数へ
    expect(computeProxyDimensions(3840, 1082, 720)).toEqual({ width: 1920, height: 542 }); // 541 → 542
    expect(computeProxyDimensions(3840, 1078, 720)).toEqual({ width: 1920, height: 540 }); // 539 → 540
    expect(computeProxyDimensions(3840, 1086, 720)).toEqual({ width: 1920, height: 544 }); // 543 → 544
    // 偶数ちょうどはそのまま(542 → 542)
    expect(computeProxyDimensions(3840, 1084, 720)).toEqual({ width: 1920, height: 542 });
    // 参照実装との格子照合(奇数ちょうどを多数含む)
    for (let s = 1440; s <= 1460; s += 1) {
      for (let l = s; l <= s + 12; l += 1) {
        expect(computeProxyDimensions(l, s, 720), `${l}x${s}@720`).toEqual(refDims(l, s, 720));
        expect(computeProxyDimensions(l, s, 480), `${l}x${s}@480`).toEqual(refDims(l, s, 480));
      }
    }
  });

  it("PM-06 長辺が 1920 を超える出力は長辺 1920 に収まる", () => {
    expect(computeProxyDimensions(3840, 1080, 720)).toEqual({ width: 1920, height: 540 });
    expect(computeProxyDimensions(4000, 400, 720)).toEqual({ width: 1920, height: 192 });
    expect(computeProxyDimensions(1922, 720, 720)).toEqual({ width: 1920, height: 720 });
    expect(computeProxyDimensions(1920, 721, 720)).toEqual({ width: 1918, height: 720 });
    expect(computeProxyDimensions(400, 4000, 720)).toEqual({ width: 192, height: 1920 });
    for (const [w, h] of [[16384, 4000], [10000, 2000], [8000, 3000], [5000, 1200], [1921, 1080], [3000, 720], [3000, 100]] as const) {
      for (const m of [480, 720]) {
        const out = computeProxyDimensions(w, h, m);
        if (out) expect(Math.max(out.width, out.height), `${w}x${h}@${m}`).toBeLessThanOrEqual(PROXY_MAX_LONG_EDGE);
      }
    }
  });

  it("PM-07 出力の辺が 16 未満になる素材は null、16x16 と 17x17 は 16x16 になる", () => {
    expect(computeProxyDimensions(15, 100, 720)).toBeNull();
    expect(computeProxyDimensions(100, 15, 720)).toBeNull();
    expect(computeProxyDimensions(16384, 100, 480)).toBeNull();
    expect(computeProxyDimensions(16384, 16, 720)).toBeNull();
    expect(computeProxyDimensions(15, 16, 480)).toBeNull();
    expect(computeProxyDimensions(16, 16, 720)).toEqual({ width: 16, height: 16 });
    expect(computeProxyDimensions(17, 17, 480)).toEqual({ width: 16, height: 16 });
    expect(computeProxyDimensions(16, 16, 480)).toEqual({ width: 16, height: 16 });
    expect(computeProxyDimensions(31, 16, 480)).toEqual({ width: 30, height: 16 });
  });

  it("PM-08 0・負数・非整数・NaN・Infinity・16385・480/720 以外は例外なく null になる", () => {
    const badEdges = [0, -1, -1920, 1920.5, 0.5, NaN, Infinity, -Infinity, 16385, 2 ** 40, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE];
    for (const bad of badEdges) {
      expect(() => computeProxyDimensions(bad, 1080, 720), `w=${bad}`).not.toThrow();
      expect(computeProxyDimensions(bad, 1080, 720), `w=${bad}`).toBeNull();
      expect(computeProxyDimensions(1920, bad, 720), `h=${bad}`).toBeNull();
      expect(computeProxyDimensions(1920, bad, 480), `h=${bad}@480`).toBeNull();
    }
    const badMax = [1080, 0, -720, 720.5, 479, 481, 719, 721, NaN, Infinity, -Infinity, 1e9];
    for (const bad of badMax) {
      expect(() => computeProxyDimensions(1920, 1080, bad), `m=${bad}`).not.toThrow();
      expect(computeProxyDimensions(1920, 1080, bad), `m=${bad}`).toBeNull();
    }
    // 辺の最大値 16384 は許可される(16385 だけが null)
    expect(computeProxyDimensions(16384, 16384, 480)).toEqual({ width: 480, height: 480 });
    expect(computeProxyDimensions(16384, 16385, 480)).toBeNull();
  });

  it("PM-09 格子状の入力すべてで出力は両辺偶数かつ元寸法以下になる", () => {
    const edges = [
      16, 17, 18, 31, 32, 33, 99, 100, 101, 359, 360, 361, 479, 480, 481, 482, 639, 640, 641, 719, 720, 721, 722, 853, 854, 855,
      1000, 1079, 1080, 1081, 1279, 1280, 1281, 1439, 1440, 1441, 1442, 1919, 1920, 1921, 1922, 2159, 2160, 2161, 2560, 3000, 3840, 3841,
      4000, 7680, 8191, 8192, 12345, 16383, 16384,
    ];
    let produced = 0;
    for (const w of edges) {
      for (const h of edges) {
        for (const m of [480, 720]) {
          const out = computeProxyDimensions(w, h, m);
          const id = `${w}x${h}@${m}`;
          expect(out, id).toEqual(refDims(w, h, m));
          if (out === null) continue;
          produced += 1;
          expect(Number.isInteger(out.width) && Number.isInteger(out.height), `${id} 整数`).toBe(true);
          expect(out.width % 2, `${id} width 偶数`).toBe(0);
          expect(out.height % 2, `${id} height 偶数`).toBe(0);
          expect(out.width, `${id} 幅は元以下`).toBeLessThanOrEqual(w);
          expect(out.height, `${id} 高さは元以下`).toBeLessThanOrEqual(h);
          expect(Math.min(out.width, out.height), `${id} 短辺 >= 16`).toBeGreaterThanOrEqual(PROXY_MIN_EDGE);
          expect(Math.min(out.width, out.height), `${id} 短辺 <= M`).toBeLessThanOrEqual(m);
          expect(Math.max(out.width, out.height), `${id} 長辺 <= 1920`).toBeLessThanOrEqual(PROXY_MAX_LONG_EDGE);
          // 向きは保たれる(w>=h なら width>=height、w<h なら width<=height)
          if (w > h) expect(out.width, `${id} 横長`).toBeGreaterThanOrEqual(out.height);
          if (w < h) expect(out.width, `${id} 縦長`).toBeLessThanOrEqual(out.height);
          // 出力を再入力しても変わらない(冪等)
          expect(computeProxyDimensions(out.width, out.height, m), `${id} 冪等`).toEqual(out);
        }
      }
    }
    expect(produced).toBeGreaterThan(4000);
  });
});

describe("proxy-math: orientedSize / bitrate / constants", () => {
  it("PM-10 orientedSize は 90/270 度で幅と高さを入れ替え、0/180 度では入れ替えない", () => {
    expect(orientedSize(1920, 1080, 0)).toEqual({ width: 1920, height: 1080 });
    expect(orientedSize(1920, 1080, 90)).toEqual({ width: 1080, height: 1920 });
    expect(orientedSize(1920, 1080, 180)).toEqual({ width: 1920, height: 1080 });
    expect(orientedSize(1920, 1080, 270)).toEqual({ width: 1080, height: 1920 });
    expect(orientedSize(1000, 1000, 90)).toEqual({ width: 1000, height: 1000 });
    expect(orientedSize(1080, 1920, 90)).toEqual({ width: 1920, height: 1080 });
    // 縦撮り(符号化 1920x1080 + 回転 90)の表示寸法から正しいプロキシ寸法が決まる
    const shown = orientedSize(1920, 1080, 90)!;
    expect(computeProxyDimensions(shown.width, shown.height, 720)).toEqual({ width: 720, height: 1280 });
  });

  it("PM-11 orientedSize は -90 と 450 を正規化し、90 の倍数以外と非整数は null になる", () => {
    expect(orientedSize(1920, 1080, -90)).toEqual({ width: 1080, height: 1920 });
    expect(orientedSize(1920, 1080, 450)).toEqual({ width: 1080, height: 1920 });
    expect(orientedSize(1920, 1080, 360)).toEqual({ width: 1920, height: 1080 });
    expect(orientedSize(1920, 1080, -270)).toEqual({ width: 1080, height: 1920 });
    expect(orientedSize(1920, 1080, -360)).toEqual({ width: 1920, height: 1080 });
    expect(orientedSize(1920, 1080, 720)).toEqual({ width: 1920, height: 1080 });
    for (const rotation of [45, 91, -1, 89.9, 90.5, 0.5, NaN, Infinity, -Infinity, 1e9 + 1]) {
      expect(() => orientedSize(1920, 1080, rotation), `r=${rotation}`).not.toThrow();
      expect(orientedSize(1920, 1080, rotation), `r=${rotation}`).toBeNull();
    }
    for (const bad of [NaN, Infinity, -Infinity, 1920.5, 0.1]) {
      expect(orientedSize(bad, 1080, 0), `w=${bad}`).toBeNull();
      expect(orientedSize(1920, bad, 0), `h=${bad}`).toBeNull();
    }
    for (const c of vectors.oriented) {
      expect(orientedSize(c.codedWidth, c.codedHeight, c.rotationDegrees), c.id).toEqual(c.expect);
    }
    expect(vectors.oriented.length).toBeGreaterThanOrEqual(15);
  });

  it("PM-12 computeProxyBitrate は 4 通りの定数を返す", () => {
    expect(computeProxyBitrate(480, "fast")).toBe(1_000_000);
    expect(computeProxyBitrate(480, "balanced")).toBe(1_800_000);
    expect(computeProxyBitrate(720, "fast")).toBe(2_000_000);
    expect(computeProxyBitrate(720, "balanced")).toBe(3_500_000);
    const valid = vectors.bitrate.filter((c) => c.expect !== null);
    expect(valid).toHaveLength(4);
    for (const c of valid) expect(computeProxyBitrate(c.maxResolution, c.quality), c.id).toBe(c.expect);
  });

  it("PM-13 computeProxyBitrate は未知の解像度・品質で null になる", () => {
    for (const c of vectors.bitrate.filter((x) => x.expect === null)) {
      expect(computeProxyBitrate(c.maxResolution, c.quality), c.id).toBeNull();
    }
    expect(vectors.bitrate.filter((x) => x.expect === null).length).toBeGreaterThanOrEqual(6);
    for (const bad of [NaN, Infinity, 1080, 0, 480.5]) {
      expect(() => computeProxyBitrate(bad, "fast")).not.toThrow();
      expect(computeProxyBitrate(bad, "fast")).toBeNull();
    }
    for (const bad of [undefined, null, 1, {}, [], "FAST", " fast"] as unknown[]) {
      expect(() => computeProxyBitrate(480, bad as string)).not.toThrow();
      expect(computeProxyBitrate(480, bad as string)).toBeNull();
    }
  });

  it("PM-22 定数は SPEC §1 の値と一致する", () => {
    expect(PROXY_MATH_VERSION).toBe(1);
    expect(PROXY_MIN_EDGE).toBe(16);
    expect(PROXY_MAX_SOURCE_EDGE).toBe(16384);
    expect(PROXY_MAX_LONG_EDGE).toBe(1920);
    expect(PROXY_AUDIO_BITRATE).toBe(128_000);
    expect(PROXY_KEYFRAME_INTERVAL_SEC).toBe(1);
  });
});

describe("proxy-math: validateProxyParams", () => {
  it("PM-14 proxy-v1.json の validate 全ケースが期待値と一致する", () => {
    expect(vectors.validate.length).toBeGreaterThanOrEqual(70);
    const ids = vectors.validate.map((c) => c.id);
    for (let n = 1; n <= 12; n += 1) {
      const prefix = `V${String(n).padStart(2, "0")}`;
      expect(
        ids.some((id) => id === prefix || id.startsWith(prefix)),
        `${prefix} が proxy-v1.json にある`,
      ).toBe(true);
    }
    expect(new Set(ids).size).toBe(ids.length);
    for (const c of vectors.validate) {
      expect(validateProxyParams(c.sourceUri, c.outputUri, c.maxResolution, c.quality), c.id).toBe(c.expect);
    }
    // 正常値・理由ともに両方のケースが含まれる
    expect(vectors.validate.some((c) => c.expect === null)).toBe(true);
    for (const reason of ["max-resolution", "quality", "source-uri", "output-uri", "same-path"]) {
      expect(vectors.validate.some((c) => c.expect === reason), reason).toBe(true);
    }
  });

  it("PM-15 file:/// と content:// のソースは null を返す", () => {
    expect(validate()).toBeNull();
    expect(validateProxyParams("content://media/external/video/media/12", OUT, 480, "fast")).toBeNull();
    expect(
      validateProxyParams("content://com.android.externalstorage.documents/document/primary%3ADCIM%2Fa.mp4", OUT, 720, "balanced"),
    ).toBeNull();
    // クエリ・フラグメント内の .. は検査対象外
    expect(validate({ s: "file:///m/a.mp4?x=.." })).toBeNull();
    expect(validate({ s: "file:///m/a.mp4#%2e%2e" })).toBeNull();
    // 最小長: file:/// + 1 文字(9 文字)、content:// + 1 文字(11 文字)
    expect(validate({ s: "file:///m" })).toBeNull();
    expect(validate({ s: "content://x" })).toBeNull();
    // 非 ASCII・UTF-16 長の境界(4096 は可、4097 以上は不可)
    expect(validate({ s: "file:///m/日本語 の ファイル.mp4" })).toBeNull();
    expect(validate({ s: `file:///${"a".repeat(4096 - 8)}` })).toBeNull();
    expect(validate({ s: `file:///${"a".repeat(4096 - 8 + 1)}` })).toBe("source-uri");
    expect(validate({ s: `file:///${"\u{1F600}".repeat(2044)}` })).toBeNull();
    expect(validate({ s: `file:///${"\u{1F600}".repeat(2045)}` })).toBe("source-uri");
  });

  it("PM-16 https・blob・ph・スキームなし・大文字 FILE・ホスト付き file は source-uri になる", () => {
    for (const bad of [
      "https://x/a.mp4",
      "http://x/a.mp4",
      "blob:x",
      "ph://A/L0/001",
      "/m/a.mp4",
      "m/a.mp4",
      "FILE:///m/a.mp4",
      "File:///m/a.mp4",
      "CONTENT://media/a",
      "file://host/m/a.mp4",
      "file://localhost/m/a.mp4",
      "file:/m/a.mp4",
      "file:///",
      "content://",
      "data:video/mp4;base64,AAAA",
      "javascript:alert(1)",
    ]) {
      expect(validate({ s: bad }), bad).toBe("source-uri");
    }
  });

  it("PM-17 ..・%2e・%00・%5c・バックスラッシュ・制御文字・前後空白・空文字・4097 文字は拒否される", () => {
    const rejected = [
      "file:///m/../a.mp4",
      "file:///m/%2e%2e/a.mp4",
      "file:///m/%2E%2e/a.mp4",
      "file:///m/%2E/a.mp4",
      "file:///m/a%00.mp4",
      "file:///m/a%5Cb.mp4",
      "file:///m/a%5cb.mp4",
      "file:///m\\a.mp4",
      "file:///m/a.mp4?x=\\",
      "file:///m/a.mp4\n",
      "file:///m/a\r.mp4",
      "file:///m/a\t.mp4",
      "file:///m/a\u0000.mp4",
      "file:///m/a\u001f.mp4",
      "file:///m/a\u007f.mp4",
      " file:///m/a.mp4",
      "file:///m/a.mp4 ",
      "",
      "file:///m/a..b.mp4",
      `file:///${"a".repeat(4097 - 8)}`,
    ];
    for (const bad of rejected) expect(validate({ s: bad }), JSON.stringify(bad.slice(0, 60))).toBe("source-uri");
    // 出力側にも同じ共通規則が適用される
    for (const bad of ["file:///c/../proxy_ab.mp4", "file:///c/%2e%2e/proxy_ab.mp4", "file:///c/proxy_ab.mp4 ", " file:///c/proxy_ab.mp4", "file:///c/proxy_a\\b.mp4", "file:///c/proxy_ab\n.mp4"]) {
      expect(validate({ o: bad }), JSON.stringify(bad)).toBe("output-uri");
    }
    // パーセントデコードはしない: %2f や %20 は字句的にそのまま許可される
    expect(validate({ s: "file:///m/a%20b.mp4" })).toBeNull();
    expect(validate({ s: "file:///m/a%2Fb.mp4" })).toBeNull();
  });

  it("PM-18 出力は file:/// かつ proxy_[a-z0-9_]+.mp4 のときだけ許可される", () => {
    expect(validate({ o: "file:///c/proxy_ab_720b.mp4" })).toBeNull();
    expect(validate({ o: "file:///c/proxy_a.mp4" })).toBeNull();
    expect(validate({ o: `file:///c/proxy_${"a".repeat(80)}.mp4` })).toBeNull();
    expect(validate({ o: `file:///c/proxy_${"0123456789_".repeat(5)}.mp4` })).toBeNull();
    for (const bad of [
      "file:///c/proxy_ab_720b.partial.mp4",
      "file:///c/Proxy_ab.mp4",
      "file:///c/proxy_AB.mp4",
      "file:///c/proxy_ab.mov",
      "file:///c/proxy_ab.MP4",
      "file:///c/proxy_ab.mp4/",
      "file:///c/export_1.mp4",
      "file:///c/proxy_.mp4",
      "file:///c/proxy_a-b.mp4",
      "file:///c/proxy_a b.mp4",
      `file:///c/proxy_${"a".repeat(81)}.mp4`,
      "file:///c/proxy_ab_720b.mp4?x",
      "file:///c/proxy_ab_720b.mp4#x",
      "content://c/proxy_ab.mp4",
      "FILE:///c/proxy_ab.mp4",
      "/c/proxy_ab.mp4",
      "https://c/proxy_ab.mp4",
      "file:///c/",
      "",
    ]) {
      expect(validate({ o: bad }), bad).toBe("output-uri");
    }
  });

  it("PM-19 大小文字・連続スラッシュ・クエリだけが違う同一パスは same-path になる", () => {
    for (const same of [
      OUT,
      "file:///C//proxy_ab_720b.mp4?v=1",
      "file:///C/PROXY_AB_720B.MP4",
      "file:///c/proxy_ab_720b.mp4#frag",
      "file:///c///proxy_ab_720b.mp4",
      "file:///c/proxy_ab_720b.mp4?",
    ]) {
      expect(validate({ s: same }), same).toBe("same-path");
    }
    // 違うパスは same-path にならない
    expect(validate({ s: "file:///c/proxy_ab_720c.mp4" })).toBeNull();
    expect(validate({ s: "file:///d/proxy_ab_720b.mp4" })).toBeNull();
    expect(validate({ s: "file:///c/x/proxy_ab_720b.mp4" })).toBeNull();
    // content:// が出力と等しくなることはない
    expect(validate({ s: "content://c/proxy_ab_720b.mp4" })).toBeNull();
  });

  it("PM-20 検査順は max-resolution → quality → source-uri → output-uri → same-path である", () => {
    const badM = 1080;
    const badQ = "best";
    const badS = "https://x/a.mp4";
    const badO = "file:///c/export_1.mp4";
    expect(validate({ m: badM, q: badQ, s: badS, o: badO })).toBe("max-resolution");
    expect(validate({ q: badQ, s: badS, o: badO })).toBe("quality");
    expect(validate({ s: badS, o: badO })).toBe("source-uri");
    expect(validate({ o: badO })).toBe("output-uri");
    expect(validate({ s: badO, o: badO })).toBe("output-uri"); // output-uri は same-path より先
    expect(validate({ s: OUT })).toBe("same-path");
    expect(validate({ m: 720.5, o: "" })).toBe("max-resolution");
    expect(validate({ q: "", s: "", o: "" })).toBe("quality");
  });

  it("PM-21 文字列以外の引数でも例外を投げない", () => {
    const hostile: unknown[] = [
      undefined, null, 0, 1, NaN, Infinity, -0, true, false, {}, [], ["file:///m/a.mp4"], Symbol("x"), 10n, () => "file:///m/a.mp4",
      { toString: () => { throw new Error("boom"); } },
      { toString: () => "file:///m/a.mp4" },
      new String("file:///m/a.mp4"),
    ];
    for (const value of hostile) {
      expect(() => validateProxyParams(value as string, OUT, 720, "balanced")).not.toThrow();
      expect(() => validateProxyParams(SRC, value as string, 720, "balanced")).not.toThrow();
      expect(() => validateProxyParams(SRC, OUT, value as number, "balanced")).not.toThrow();
      expect(() => validateProxyParams(SRC, OUT, 720, value as string)).not.toThrow();
      expect(() => computeProxyDimensions(value as number, value as number, value as number)).not.toThrow();
      expect(() => orientedSize(value as number, value as number, value as number)).not.toThrow();
      expect(() => computeProxyBitrate(value as number, value as string)).not.toThrow();
      // 型が違う引数は文字列・数値として受理されない
      expect(validateProxyParams(value as string, OUT, 720, "balanced"), String(typeof value)).toBe("source-uri");
      expect(validateProxyParams(SRC, value as string, 720, "balanced"), String(typeof value)).toBe("output-uri");
      expect(validateProxyParams(SRC, OUT, value as number, "balanced"), String(typeof value)).toBe("max-resolution");
      expect(validateProxyParams(SRC, OUT, 720, value as string), String(typeof value)).toBe("quality");
      expect(computeProxyDimensions(value as number, 1080, 720)).toBeNull();
      expect(computeProxyDimensions(1920, value as number, 720)).toBeNull();
      expect(computeProxyDimensions(1920, 1080, value as number)).toBeNull();
    }
    expect(computeProxyDimensions("1920" as unknown as number, 1080, 720)).toBeNull();
    expect(computeProxyDimensions(1920, 1080, "720" as unknown as number)).toBeNull();
    expect(validateProxyParams(SRC, OUT, "720" as unknown as number, "balanced")).toBe("max-resolution");
    expect(orientedSize("1920" as unknown as number, 1080, 0)).toBeNull();
    expect(orientedSize(1920, 1080, "90" as unknown as number)).toBeNull();
    expect(computeProxyBitrate("480" as unknown as number, "fast")).toBeNull();
  });
});
