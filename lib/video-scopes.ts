/**
 * ビデオスコープ(RGB ヒストグラム・輝度波形・RGB パレード・ベクトルスコープ)の集計。純 TypeScript。
 * 輝度と色差は BT.709、8bit の 0..255 を 0..100 IRE に線形で対応させる(アルファは見ない)。
 */

export type ScopeMode = "histogram" | "waveform" | "parade" | "vectorscope";

export interface ScopeStats {
  avgLumaIre: number;
  peakLumaIre: number;
  minLumaIre: number;
  /** R/G/B のいずれかが 253 以上の画素の割合(0..100)。 */
  highlightClipPct: number;
  /** R/G/B がすべて 2 以下の画素の割合(0..100)。 */
  shadowCrushPct: number;
  sampleCount: number;
}

export interface RgbHistogramData {
  bins: number;
  /** 4 系列は共通の最大値で 0..1 に正規化する(系列どうしの高さを比べられる)。 */
  r: number[];
  g: number[];
  b: number[];
  luma: number[];
}

export interface WaveformColumn {
  minIre: number;
  meanIre: number;
  maxIre: number;
  /** 添字 0 が 0 IRE 側。列内の最大度数で 0..1 に正規化する。 */
  bins: number[];
}

export interface LumaWaveformData {
  columns: number;
  rows: number;
  data: WaveformColumn[];
}

export interface RgbParadeData {
  columns: number;
  rows: number;
  r: WaveformColumn[];
  g: WaveformColumn[];
  b: WaveformColumn[];
}

export interface VectorscopeCell {
  /** セル内の画素の平均色差(-0.5..0.5)。格子の中心ではないので、無彩色は原点に乗る。 */
  cb: number;
  cr: number;
  /** 画素数が最大のセルを 1 とする 0..1。 */
  density: number;
  /** セル内の画素の平均色(0..255)。 */
  r: number;
  g: number;
  b: number;
}

export interface VectorscopeData {
  gridSize: number;
  /** 画素のあるセルだけを持つ。 */
  cells: VectorscopeCell[];
  /** 彩度は色差ベクトルの長さ。0.5(外周リング)を 100% とするので、純色の G/Mg は約 119% になる。 */
  maxSaturationPct: number;
  avgSaturationPct: number;
}

export interface VideoScopesResult {
  histogram: RgbHistogramData;
  waveform: LumaWaveformData;
  parade: RgbParadeData;
  vectorscope: VectorscopeData;
  stats: ScopeStats;
}

export interface VideoScopesOptions {
  histogramBins?: number;
  waveformColumns?: number;
  waveformRows?: number;
  paradeColumns?: number;
  paradeRows?: number;
  maxSamplePixels?: number;
  vectorscopeGridSize?: number;
}

const DEFAULT_MAX_SAMPLE_PIXELS = 65_536;

/** 8bit RGB を BT.709 の色差(-0.5..0.5)にする。範囲外は丸め、非有限値は 0 とみなす。 */
export function rgbToBt709CbCr(r: number, g: number, b: number): { cb: number; cr: number } {
  const unit = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(255, value)) / 255 : 0);
  const rn = unit(r);
  const gn = unit(g);
  const bn = unit(b);
  const y = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
  // Rounding removes float error (grays must be exactly 0); adding 0 turns -0 into 0.
  const chroma = (value: number) => Math.round(Math.max(-0.5, Math.min(0.5, value)) * 1e9) / 1e9 + 0;
  return { cb: chroma((bn - y) / 1.8556), cr: chroma((rn - y) / 1.5748) };
}

/** スキントーンライン(I 軸)の角度。+Cb 軸から反時計回り(+Cr が上)。 */
export const SKIN_TONE_ANGLE_DEG = 123;

/** 75% カラーバーの目標点。`color` は暗い背景で読める表示色。 */
export const VECTORSCOPE_TARGETS = (
  [
    ["R", "#FF5C6C", 191, 0, 0],
    ["Mg", "#E879F9", 191, 0, 191],
    ["B", "#5B9DFF", 0, 0, 191],
    ["Cy", "#38D9E8", 0, 191, 191],
    ["G", "#3DDC84", 0, 191, 0],
    ["Yl", "#F5D547", 191, 191, 0],
  ] as const
).map(([label, color, r, g, b]) => ({ label, color, ...rgbToBt709CbCr(r, g, b) }));

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function dimension(value: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 0;
}

function vectorscopeAccumulator(gridSize: number) {
  const size = gridSize * gridSize;
  const counts = new Uint32Array(size);
  const [cbs, crs, rs, gs, bs] = Array.from({ length: 5 }, () => new Float64Array(size));
  const axis = (value: number) => Math.min(gridSize - 1, Math.floor((value + 0.5) * gridSize));
  let total = 0;
  let saturationSum = 0;
  let saturationMax = 0;
  return {
    add(r: number, g: number, b: number) {
      const { cb, cr } = rgbToBt709CbCr(r, g, b);
      const index = axis(cr) * gridSize + axis(cb);
      counts[index]++;
      cbs[index] += cb;
      crs[index] += cr;
      rs[index] += r;
      gs[index] += g;
      bs[index] += b;
      const saturation = Math.sqrt(cb * cb + cr * cr) * 200;
      total++;
      saturationSum += saturation;
      if (saturation > saturationMax) saturationMax = saturation;
    },
    finish(): VectorscopeData {
      let peak = 0;
      for (const count of counts) if (count > peak) peak = count;
      const cells: VectorscopeCell[] = [];
      counts.forEach((count, i) => {
        if (!count) return;
        cells.push({
          cb: cbs[i] / count,
          cr: crs[i] / count,
          density: count / peak,
          r: rs[i] / count,
          g: gs[i] / count,
          b: bs[i] / count,
        });
      });
      return {
        gridSize,
        cells,
        maxSaturationPct: saturationMax,
        avgSaturationPct: total ? saturationSum / total : 0,
      };
    },
  };
}

function columnAccumulator(columns: number, rows: number) {
  const counts = new Uint32Array(columns * rows);
  const totals = new Uint32Array(columns);
  const sums = new Float64Array(columns);
  const mins = new Float64Array(columns).fill(255);
  const maxs = new Float64Array(columns);
  return {
    add(column: number, value: number) {
      counts[column * rows + Math.min(rows - 1, Math.floor((Math.round(value) * rows) / 256))]++;
      totals[column]++;
      sums[column] += value;
      if (value < mins[column]) mins[column] = value;
      if (value > maxs[column]) maxs[column] = value;
    },
    finish(): WaveformColumn[] {
      return Array.from({ length: columns }, (_, column) => {
        const total = totals[column];
        const slice = counts.subarray(column * rows, (column + 1) * rows);
        let peak = 0;
        for (const count of slice) if (count > peak) peak = count;
        return {
          minIre: total ? (mins[column] / 255) * 100 : 0,
          meanIre: total ? (sums[column] / total / 255) * 100 : 0,
          maxIre: total ? (maxs[column] / 255) * 100 : 0,
          bins: Array.from(slice, (count) => (peak ? count / peak : 0)),
        };
      });
    },
  };
}

/**
 * RGBA8 の 1 フレームを集計する。壊れた寸法では空の結果を返し、短いバッファは揃っている行までを使う。
 * `maxSamplePixels` を超える画像は等間隔の格子で間引くので、同じ入力には同じ結果が出る。
 */
export function computeVideoScopes(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  options: VideoScopesOptions = {},
): VideoScopesResult {
  const bins = boundedInt(options.histogramBins, 64, 2, 256);
  const waveformRows = boundedInt(options.waveformRows, 50, 2, 256);
  const paradeRows = boundedInt(options.paradeRows, 50, 2, 256);
  const maxSamples = boundedInt(options.maxSamplePixels, DEFAULT_MAX_SAMPLE_PIXELS, 1, 4_194_304);
  let waveformColumns = boundedInt(options.waveformColumns, 128, 1, 512);
  let paradeColumns = boundedInt(options.paradeColumns, 64, 1, 512);

  const sourceWidth = dimension(width);
  const sourceHeight = sourceWidth
    ? Math.min(dimension(height), Math.floor((rgba?.length ?? 0) / (sourceWidth * 4)))
    : 0;

  let sampleWidth = 0;
  let sampleHeight = 0;
  if (sourceHeight) {
    sampleWidth = Math.max(1, Math.min(sourceWidth, maxSamples, Math.floor(Math.sqrt((maxSamples * sourceWidth) / sourceHeight))));
    sampleHeight = Math.max(1, Math.min(sourceHeight, Math.floor(maxSamples / sampleWidth)));
    // Every scope column must receive at least one sample.
    waveformColumns = Math.min(waveformColumns, sampleWidth);
    paradeColumns = Math.min(paradeColumns, sampleWidth);
  }

  const histogram = [new Uint32Array(bins), new Uint32Array(bins), new Uint32Array(bins), new Uint32Array(bins)];
  const waveform = columnAccumulator(waveformColumns, waveformRows);
  const parade = [0, 1, 2].map(() => columnAccumulator(paradeColumns, paradeRows));
  const vectorscope = vectorscopeAccumulator(boundedInt(options.vectorscopeGridSize, 36, 8, 128));
  let lumaSum = 0;
  let lumaMin = 255;
  let lumaMax = 0;
  let clipped = 0;
  let crushed = 0;

  for (let j = 0; j < sampleHeight; j++) {
    const y = Math.floor(((j + 0.5) * sourceHeight) / sampleHeight);
    for (let i = 0; i < sampleWidth; i++) {
      const x = Math.floor(((i + 0.5) * sourceWidth) / sampleWidth);
      const offset = (y * sourceWidth + x) * 4;
      const r = rgba[offset];
      const g = rgba[offset + 1];
      const b = rgba[offset + 2];
      // Rounding removes the float error of the BT.709 weights (white must be exactly 255).
      const luma = Math.round((0.2126 * r + 0.7152 * g + 0.0722 * b) * 1e6) / 1e6;

      histogram[0][Math.floor((r * bins) / 256)]++;
      histogram[1][Math.floor((g * bins) / 256)]++;
      histogram[2][Math.floor((b * bins) / 256)]++;
      histogram[3][Math.floor((Math.round(luma) * bins) / 256)]++;

      waveform.add(Math.floor((i * waveformColumns) / sampleWidth), luma);
      const column = Math.floor((i * paradeColumns) / sampleWidth);
      parade[0].add(column, r);
      parade[1].add(column, g);
      parade[2].add(column, b);
      vectorscope.add(r, g, b);

      lumaSum += luma;
      if (luma < lumaMin) lumaMin = luma;
      if (luma > lumaMax) lumaMax = luma;
      if (r >= 253 || g >= 253 || b >= 253) clipped++;
      if (r <= 2 && g <= 2 && b <= 2) crushed++;
    }
  }

  const sampleCount = sampleWidth * sampleHeight;
  let peak = 0;
  for (const series of histogram) for (const count of series) if (count > peak) peak = count;
  const [r, g, b, luma] = histogram.map((series) => Array.from(series, (count) => (peak ? count / peak : 0)));

  return {
    histogram: { bins, r, g, b, luma },
    waveform: { columns: waveformColumns, rows: waveformRows, data: waveform.finish() },
    parade: {
      columns: paradeColumns,
      rows: paradeRows,
      r: parade[0].finish(),
      g: parade[1].finish(),
      b: parade[2].finish(),
    },
    vectorscope: vectorscope.finish(),
    stats: {
      avgLumaIre: sampleCount ? (lumaSum / sampleCount / 255) * 100 : 0,
      peakLumaIre: (lumaMax / 255) * 100,
      minLumaIre: sampleCount ? (lumaMin / 255) * 100 : 0,
      highlightClipPct: sampleCount ? (clipped / sampleCount) * 100 : 0,
      shadowCrushPct: sampleCount ? (crushed / sampleCount) * 100 : 0,
      sampleCount,
    },
  };
}
