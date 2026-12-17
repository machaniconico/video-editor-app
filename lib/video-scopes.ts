/**
 * ビデオスコープ(RGB ヒストグラム・輝度波形・RGB パレード)の集計。純 TypeScript。
 * 輝度は BT.709、8bit の 0..255 を 0..100 IRE に線形で対応させる(アルファは見ない)。
 */

export type ScopeMode = "histogram" | "waveform" | "parade";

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

export interface VideoScopesResult {
  histogram: RgbHistogramData;
  waveform: LumaWaveformData;
  parade: RgbParadeData;
  stats: ScopeStats;
}

export interface VideoScopesOptions {
  histogramBins?: number;
  waveformColumns?: number;
  waveformRows?: number;
  paradeColumns?: number;
  paradeRows?: number;
  maxSamplePixels?: number;
}

const DEFAULT_MAX_SAMPLE_PIXELS = 65_536;

function boundedInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 1) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function dimension(value: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 0;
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
