import { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useIsFocused } from "@react-navigation/native";
import Svg, { G, Line, Path, Rect, Text as SvgText } from "react-native-svg";

import { IconSymbol } from "@/components/ui/icon-symbol";
import type { ThemeColorPalette } from "@/constants/theme";
import type { ColorAdjustments, VideoProject } from "@/lib/editor-context";
import { blendOver, readableAccentOn } from "@/lib/editor-layout";
import type { RgbHistogramData, ScopeMode, VideoScopesResult, WaveformColumn } from "@/lib/video-scopes";
import {
  sampleVideoScopesAtTime,
  type SampleVideoScopesOptions,
  type VideoScopesSample,
} from "@/lib/video-scopes-service";

type VideoScopesPanelProps = {
  colors: ThemeColorPalette;
  project?: VideoProject | null;
  currentTime?: number;
  colorAdjustments?: ColorAdjustments;
};

const SAMPLE_DEBOUNCE_MS = 250;
/** Longest a stream of changes (playback ticks every 100ms) may postpone a sample. */
const SAMPLE_MAX_WAIT_MS = 400;

type SampleRequest = Omit<SampleVideoScopesOptions, "signal">;

/**
 * Debounce with a max wait, one sample at a time. New requests never abort the running sample,
 * so continuous playback keeps producing readings; only `dispose` does.
 */
export function createSampleScheduler(
  onStart: () => void,
  onResult: (result: VideoScopesSample) => void,
  sample: (options: SampleVideoScopesOptions) => Promise<VideoScopesSample> = sampleVideoScopesAtTime,
) {
  const controller = new AbortController();
  let pending: SampleRequest | undefined;
  let pendingSince = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;

  function schedule() {
    clearTimeout(timer);
    const wait = Math.min(SAMPLE_DEBOUNCE_MS, pendingSince + SAMPLE_MAX_WAIT_MS - Date.now());
    timer = setTimeout(run, Math.max(0, wait));
  }

  async function run() {
    const request = pending;
    if (!request) return;
    pending = undefined;
    running = true;
    onStart();
    let result: VideoScopesSample;
    try {
      result = await sample({ ...request, signal: controller.signal });
    } catch {
      // A rejected sample must not leave the scheduler stuck in `running`.
      result = { ok: false, reason: "failed" };
    }
    if (controller.signal.aborted) return;
    running = false;
    onResult(result);
    if (pending) {
      // Restart the window so back-to-back samples cannot monopolise the renderer.
      pendingSince = Date.now();
      schedule();
    }
  }

  return {
    request(next: SampleRequest) {
      if (controller.signal.aborted) return;
      if (!pending) pendingSince = Date.now();
      pending = next;
      if (!running) schedule();
    },
    dispose() {
      clearTimeout(timer);
      pending = undefined;
      controller.abort();
    },
  };
}

// The instrument stays dark in both themes: trace colours are only readable on a black well.
const SURFACE = "#111622";
const WELL = "#0B0E14";
const GRATICULE = "rgba(255,255,255,0.12)";
const INK = "#E6EAF2";
const INK_MUTED = "#8B93A7";
const WARNING = "#FFB020";
const RED = "#FF5C6C";
const GREEN = "#3DDC84";
const BLUE = "#5B9DFF";

const PLOT_HEIGHT = 168;
const LEFT = 26;
const RIGHT = 8;
const TOP = 8;
const BOTTOM = PLOT_HEIGHT - 16;
const IRE_MARKS = [0, 25, 50, 75, 100];

const MODES: { id: ScopeMode; label: string }[] = [
  { id: "histogram", label: "ヒストグラム" },
  { id: "waveform", label: "波形" },
  { id: "parade", label: "パレード" },
];

const FAILURE_MESSAGES: Record<string, string> = {
  unavailable: "この環境ではフレームを取得できません",
  unsupported: "この端末では解析できない効果が含まれています",
  busy: "プレビューの描画中です。再解析してください",
  empty: "解析できる映像がありません",
};

const yForIre = (ire: number) => BOTTOM - (ire / 100) * (BOTTOM - TOP);
const n = (value: number) => Math.round(value * 10) / 10;

function histogramPath(values: number[], width: number): string {
  // Square-root height keeps small populations visible beside a tall spike.
  const points = values.map((value, i) =>
    `L${n(LEFT + (i / (values.length - 1)) * width)} ${n(BOTTOM - Math.sqrt(value) * (BOTTOM - TOP))}`);
  return `M${LEFT} ${BOTTOM}${points.join("")}L${n(LEFT + width)} ${BOTTOM}Z`;
}

function Histogram({ data, width }: { data: RgbHistogramData; width: number }) {
  return (
    <G>
      <Path d={histogramPath(data.luma, width)} fill={INK} fillOpacity={0.16} />
      {([[data.r, RED], [data.g, GREEN], [data.b, BLUE]] as const).map(([values, color]) => (
        <Path key={color} d={histogramPath(values, width)} fill={color} fillOpacity={0.16} stroke={color} strokeWidth={1.2} strokeLinejoin="round" />
      ))}
    </G>
  );
}

/** One channel as three paths: min-max bars, the densest cells and the mean line. */
function Trace({ columns, color, x, width }: { columns: WaveformColumn[]; color: string; x: number; width: number }) {
  const step = width / columns.length;
  let range = "";
  let dense = "";
  let mean = "";
  columns.forEach((column, i) => {
    const cx = n(x + (i + 0.5) * step);
    const top = n(yForIre(column.maxIre));
    range += `M${cx} ${top}V${Math.max(n(yForIre(column.minIre)), top + 1)}`;
    mean += `${i ? "L" : "M"}${cx} ${n(yForIre(column.meanIre))}`;
    const cell = 100 / column.bins.length;
    for (let row = 0; row < column.bins.length; row++) {
      if (column.bins[row] < 0.35) continue;
      const from = row;
      while (column.bins[row + 1] >= 0.35) row++;
      dense += `M${cx} ${n(yForIre((row + 1) * cell))}V${n(yForIre(from * cell))}`;
    }
  });
  return (
    <G>
      <Path d={range} stroke={color} strokeOpacity={0.24} strokeWidth={step} />
      <Path d={dense} stroke={color} strokeOpacity={0.7} strokeWidth={step} />
      <Path d={mean} stroke={color} strokeWidth={1} fill="none" />
    </G>
  );
}

function ScopePlot({ mode, scopes, width }: { mode: ScopeMode; scopes?: VideoScopesResult; width: number }) {
  const plotWidth = Math.max(1, width - LEFT - RIGHT);
  const horizontal = mode === "histogram";
  const paneWidth = (plotWidth - 12) / 3;
  return (
    <Svg width={width} height={PLOT_HEIGHT}>
      <Rect x={LEFT} y={TOP} width={plotWidth} height={BOTTOM - TOP} fill="none" stroke={GRATICULE} />
      {IRE_MARKS.map((ire) => {
        const x = LEFT + (ire / 100) * plotWidth;
        const y = yForIre(ire);
        return (
          <G key={ire}>
            <Line
              x1={horizontal ? x : LEFT} x2={horizontal ? x : LEFT + plotWidth}
              y1={horizontal ? TOP : y} y2={horizontal ? BOTTOM : y}
              stroke={GRATICULE} strokeWidth={1}
            />
            <SvgText
              x={horizontal ? x : LEFT - 4} y={horizontal ? PLOT_HEIGHT - 4 : y + 3}
              fill={INK_MUTED} fontSize={9} textAnchor={horizontal ? "middle" : "end"}
            >
              {ire}
            </SvgText>
          </G>
        );
      })}
      {scopes && mode === "histogram" && <Histogram data={scopes.histogram} width={plotWidth} />}
      {scopes && mode === "waveform" && <Trace columns={scopes.waveform.data} color={INK} x={LEFT} width={plotWidth} />}
      {scopes && mode === "parade" && ([["R", scopes.parade.r, RED], ["G", scopes.parade.g, GREEN], ["B", scopes.parade.b, BLUE]] as const).map(
        ([label, columns, color], i) => {
          const x = LEFT + i * (paneWidth + 6);
          return (
            <G key={label}>
              <Trace columns={columns} color={color} x={x} width={paneWidth} />
              <SvgText x={x + 4} y={TOP + 11} fill={color} fontSize={10} fontWeight="700">{label}</SvgText>
            </G>
          );
        },
      )}
    </Svg>
  );
}

function Stat({ label, value, warning = false }: { label: string; value: string; warning?: boolean }) {
  return (
    <View
      accessible
      accessibilityLabel={`${label} ${value}${warning ? " 注意" : ""}`}
      style={[styles.stat, warning && styles.statWarning]}
    >
      <Text style={[styles.statLabel, { color: warning ? WARNING : INK_MUTED }]}>{warning ? `${label}・注意` : label}</Text>
      <Text style={[styles.statValue, { color: warning ? WARNING : INK }]}>{value}</Text>
    </View>
  );
}

export function VideoScopesPanel({ colors, project, currentTime = 0, colorAdjustments }: VideoScopesPanelProps) {
  const [expanded, setExpanded] = useState(true);
  const [mode, setMode] = useState<ScopeMode>("histogram");
  const [width, setWidth] = useState(300);
  const [sample, setSample] = useState<VideoScopesSample | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshCount, setRefreshCount] = useState(0);
  const isFocused = useIsFocused();
  const accent = readableAccentOn(blendOver(SURFACE, colors.primary, 0.2), colors.primary);
  const activeSurface = blendOver(SURFACE, colors.primary, 0.2);

  // An unfocused editor (export screen) must not compete for the native renderer.
  const active = expanded && isFocused && Boolean(project);
  const schedulerRef = useRef<ReturnType<typeof createSampleScheduler> | null>(null);

  useEffect(() => {
    if (!active) return;
    const scheduler = createSampleScheduler(
      () => setLoading(true),
      (result) => {
        setSample(result);
        setLoading(false);
      },
    );
    schedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      schedulerRef.current = null;
      setLoading(false);
    };
    // A manual refresh also replaces the scheduler, abandoning a stuck sample.
  }, [active, refreshCount]);

  useEffect(() => {
    if (!active || !project) return;
    schedulerRef.current?.request({ project, timeSec: currentTime, colorAdjustments });
  }, [active, project, currentTime, colorAdjustments, refreshCount]);

  const scopes = project && sample?.ok && sample.scopes.stats.sampleCount > 0 ? sample.scopes : undefined;
  const stats = scopes?.stats;
  const percent = (value: number | undefined) => (value === undefined ? "—" : `${value.toFixed(1)}%`);
  const average = stats ? `${stats.avgLumaIre.toFixed(0)} IRE` : "—";
  const message = !project ? FAILURE_MESSAGES.empty
    : sample && !sample.ok ? FAILURE_MESSAGES[sample.reason] ?? "フレームを解析できませんでした"
      : scopes ? undefined : "解析中…";
  const modeLabel = MODES.find((item) => item.id === mode)?.label;

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Pressable
          testID="video-scopes-toggle"
          accessibilityRole="button"
          accessibilityLabel="ビデオスコープ"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((open) => !open)}
          style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
        >
          <IconSymbol name={expanded ? "chevron.up" : "chevron.down"} size={18} color={INK_MUTED} />
          <Text style={styles.title}>ビデオスコープ</Text>
          {loading && <Text style={styles.busy}>解析中</Text>}
        </Pressable>
        {expanded && (
          <Pressable
            testID="scope-refresh-btn"
            accessibilityRole="button"
            accessibilityLabel="スコープを再解析"
            accessibilityState={{ disabled: !project }}
            disabled={!project}
            onPress={() => setRefreshCount((count) => count + 1)}
            style={({ pressed }) => [styles.refresh, pressed && styles.pressed]}
          >
            <IconSymbol name="arrow.clockwise" size={18} color={INK} />
          </Pressable>
        )}
      </View>

      {expanded && (
        <View style={styles.body}>
          <View style={styles.tabs} accessibilityRole="tablist">
            {MODES.map((item) => {
              const selected = item.id === mode;
              return (
                <Pressable
                  key={item.id}
                  testID={`scope-mode-${item.id}`}
                  accessibilityRole="tab"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected }}
                  onPress={() => setMode(item.id)}
                  style={({ pressed }) => [
                    styles.tab,
                    selected && { borderColor: accent, backgroundColor: activeSurface },
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={[styles.tabLabel, { color: selected ? accent : INK_MUTED }]}>{item.label}</Text>
                </Pressable>
              );
            })}
          </View>

          <View
            testID="scope-plot"
            accessible
            accessibilityRole="image"
            accessibilityLabel={scopes ? `${modeLabel}。平均 ${average}` : `${modeLabel}。${message}`}
            onLayout={(event) => setWidth(Math.round(event.nativeEvent.layout.width))}
            style={styles.well}
          >
            <ScopePlot mode={mode} scopes={scopes} width={width} />
            {message && (
              <View style={styles.overlay} pointerEvents="none">
                <Text style={styles.message}>{message}</Text>
              </View>
            )}
          </View>

          <View testID="scope-stats-bar" style={styles.statsBar}>
            <Stat label="平均" value={average} />
            <Stat label="白飛び" value={percent(stats?.highlightClipPct)} warning={(stats?.highlightClipPct ?? 0) > 1} />
            <Stat label="黒潰れ" value={percent(stats?.shadowCrushPct)} warning={(stats?.shadowCrushPct ?? 0) > 1} />
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: SURFACE, borderColor: GRATICULE, borderWidth: 1, borderRadius: 12, marginBottom: 12, overflow: "hidden" },
  header: { flexDirection: "row", alignItems: "center" },
  toggle: { flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 10 },
  title: { color: INK, fontSize: 13, fontWeight: "700" },
  busy: { color: INK_MUTED, fontSize: 11 },
  refresh: { width: 44, height: 44, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.7 },
  body: { paddingHorizontal: 8, paddingBottom: 8, gap: 8 },
  tabs: { flexDirection: "row", gap: 6 },
  tab: { flex: 1, minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center", borderWidth: 1, borderColor: GRATICULE, borderRadius: 8 },
  tabLabel: { fontSize: 12, fontWeight: "700" },
  well: { height: PLOT_HEIGHT, backgroundColor: WELL, borderRadius: 8, overflow: "hidden" },
  overlay: { position: "absolute", top: TOP, bottom: PLOT_HEIGHT - BOTTOM, left: LEFT, right: RIGHT, alignItems: "center", justifyContent: "center", paddingHorizontal: 12 },
  message: { color: INK_MUTED, fontSize: 12, textAlign: "center", lineHeight: 18 },
  statsBar: { flexDirection: "row", gap: 6 },
  stat: { flex: 1, borderWidth: 1, borderColor: "transparent", borderRadius: 8, paddingVertical: 4, paddingHorizontal: 6 },
  statWarning: { borderColor: WARNING, backgroundColor: "rgba(255,176,32,0.12)" },
  statLabel: { fontSize: 10, fontWeight: "600" },
  statValue: { fontSize: 14, fontWeight: "700", fontVariant: ["tabular-nums"] },
});
