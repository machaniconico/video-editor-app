import { Directory, File, Paths } from "expo-file-system";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { DevSettings, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { ScreenContainer } from "@/components/screen-container";
import { useColors } from "@/hooks/use-colors";
import type { AudioSegment, RenderPlan, TextLayer, VideoSegment } from "@/lib/render-plan/types";
import NativeExport from "@/modules/native-export";

type Case = "A" | "B" | "C" | "L" | "cancel_0" | "cancel_200" | "cancel_1000" | "cancel_3000" | "cancel_90" | "reload"
  | "alpha" | "drift" | "drift10" | "rotation" | "background" | "collision"
  | "trailing_gap" | "source_past_end" | "short_duration_bad_output" | "outside_timeline_bad_output";
type RepeatedCancel = { index: number; delayMs?: number; threshold?: number };
type ProgressEvent = { jobId: string; progress: number; elapsedMs: number };
type Log = {
  events: ProgressEvent[];
  result?: { uri: string; durationSec: number };
  error?: { code: string; message: string };
  cancelLatencyMs: number | null;
  filesAfter: string[];
  nextExportOk: boolean | null;
  cancelAtProgress?: number;
  cancelTrigger?: RepeatedCancel;
  cleanupCheck?: { elapsedMs: number; files: string[] };
};

const cases: { id: Case; label: string }[] = [
  { id: "A", label: "A · 字幕・隙間・BGM" },
  { id: "B", label: "B · HEVC" },
  { id: "C", label: "C · 無音" },
  { id: "L", label: "L · 30 秒" },
  { id: "cancel_0", label: "取消 · 0 ms" },
  { id: "cancel_200", label: "取消 · 200 ms" },
  { id: "cancel_1000", label: "取消 · 1,000 ms" },
  { id: "cancel_3000", label: "取消 · 3,000 ms" },
  { id: "cancel_90", label: "取消 · 90%" },
  { id: "reload", label: "JS リロード" },
];
const extraCases = ["alpha", "drift", "drift10", "rotation", "background", "collision",
  "trailing_gap", "source_past_end", "short_duration_bad_output", "outside_timeline_bad_output"] as const;
let runningMeasurement = false;

function fixturePlan(dir: Directory, name: Case, repeated = false): RenderPlan {
  const isComposite = name === "A" || name === "B";
  const segment = (file: string, start: number, sourceOut: number, speed = 1): VideoSegment => ({
    clipId: file, uri: new File(dir, file).uri, start, end: start + sourceOut / speed,
    sourceIn: 0, sourceOut, speed, fit: "contain",
  });
  const a = segment("a.mp4", 0, 4);
  const video = (() => {
    switch (name) {
      case "A":
      case "B": return [a, segment("b.mp4", 5, 3, 2)];
      case "C": return [segment("b.mp4", 0, 3)];
      case "alpha":
      case "trailing_gap":
      case "short_duration_bad_output": return [a];
      case "outside_timeline_bad_output": return [{ ...a, start: 5, end: 6, sourceOut: 1 }];
      case "source_past_end": return [{ ...a, end: 1, sourceIn: 5, sourceOut: 6 }];
      case "drift":
      case "drift10": return Array.from({ length: name === "drift" ? 3 : 10 }, (_, i) =>
        segment(`drift-${i % 3}.mp4`, i, 1));
      case "rotation": return [segment("rotation.mp4", 0, 3)];
      default: return [segment("long.mp4", 0, repeated ? 6 : 30)];
    }
  })();
  const durationSec = name === "trailing_gap" ? 6.5
    : name === "short_duration_bad_output" ? 1e-9
    : name === "outside_timeline_bad_output" ? 4
    : video[video.length - 1].end;
  const audio = (clip: VideoSegment, gain: number): AudioSegment => ({
    ...clip, gain, preservePitch: true,
  });
  const title = (id: string, text: string, start: number, end: number, y: number): TextLayer => ({
    id, text, start, end, x: 64, y, rotationDeg: 0, fontSizePx: 52, fontFamily: null,
    bold: false, italic: false, align: "left", letterSpacingPx: 0, lineHeight: 1,
    color: [1, 1, 1, 1], outline: { color: [0, 0, 0, 1], widthPx: 2 },
    shadow: { color: [0, 0, 0, 0.8], dx: 2, dy: 4, blurPx: 3 },
    background: { color: [0, 0, 0, 0.7], padH: 12, padV: 8, radiusPx: 8 },
  });
  return {
    version: 1,
    output: {
      width: 1280, height: 720, fps: 30, durationSec, videoCodec: name === "B" ? "hevc" : "h264",
      videoBitrate: 4_000_000, audioBitrate: 128_000, audioSampleRate: 48_000, audioChannels: 2,
      background: [0, 0, 0, 1],
    },
    videoLayers: [{ id: "video", segments: video }],
    audioLayers: isComposite ? [
      { id: "clip", kind: "clip", segments: [audio(a, 1), audio(video[1], 1)] },
      { id: "bgm", kind: "bgm", segments: [audio(segment("bgm.m4a", 0, 10), 0.5)] },
    ] : name === "trailing_gap" ? [
      { id: "bgm", kind: "bgm", segments: [audio(segment("bgm.m4a", 0, 6.5), 0.5)] },
    ] : name === "drift" || name === "drift10" ? [
      { id: "clip", kind: "clip", segments: video.map((clip) => audio(clip, 1)) },
    ] : [],
    texts: isComposite ? [
      title("T1", "日本語テスト字幕", 1, 2, 100),
      title("T2", 'He said "hi" 100%: \\', 2.5, 3.5, 220),
      { ...title("T3", "T3", 0, 0.5, 340), rotationDeg: 15 },
    ] : name === "alpha" ? [{
      ...title("alpha", "Alpha", 1, 3, 100),
      outline: undefined, shadow: undefined,
      background: { color: [1, 1, 0, 0.5], padH: 40, padV: 40, radiusPx: 0 },
    }] : [],
  };
}

function errorRecord(error: unknown): NonNullable<Log["error"]> {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "E_UNKNOWN";
  return { code, message: error instanceof Error ? error.message : String(error) };
}

function outputFiles(dir: Directory, name: string): string[] {
  return dir.list().map(({ name }) => name)
    .filter((file) => file === `out_${name}.mp4` || file.startsWith(`out_${name}.partial.`));
}

function VerifyScreen() {
  const colors = useColors();
  const { run: requestedCase, set } = useLocalSearchParams<{ run?: string; set?: string }>();
  const directoryName = typeof set === "string" && /^[a-z0-9-]+$/.test(set) ? `dv-${set}` : "dv";
  const current = useRef<Case | null>(null);
  const lastRequestedCase = useRef<string | undefined>(undefined);
  const [running, setRunning] = useState<Case | null>(null);
  const [status, setStatus] = useState("Documents/dv に a.mp4、b.mp4、bgm.m4a、long.mp4 を配置してください。");

  useEffect(() => {
    const dir = new Directory(Paths.document, directoryName);
    const marker = new File(dir, "reload_pending.json");
    if (!marker.exists || !NativeExport || runningMeasurement) return;
    lastRequestedCase.current = "reload";
    const native = NativeExport;
    current.current = "reload";
    runningMeasurement = true;
    setRunning("reload");
    const resume = async () => {
      const log: Log = JSON.parse(await marker.text());
      marker.delete();
      log.filesAfter = outputFiles(dir, "reload");
      const retry = new File(dir, "reload_retry.mp4");
      try {
        log.result = await native.export(JSON.stringify(fixturePlan(dir, "C")), retry.uri, `reload-retry-${Date.now()}`);
        log.nextExportOk = true;
        retry.delete();
      } catch (error) {
        log.nextExportOk = false;
        log.error = errorRecord(error);
      }
      new File(dir, "log_reload.json").write(JSON.stringify(log, null, 2));
      setStatus(`reload · 再書き出し ${log.nextExportOk ? "成功" : "失敗"}`);
    };
    void resume().catch((error: unknown) => setStatus(errorRecord(error).message)).finally(() => {
      current.current = null;
      runningMeasurement = false;
      setRunning(null);
    });
  }, [directoryName]);

  async function run(name: Case, repeat?: RepeatedCancel) {
    if (!NativeExport || current.current || runningMeasurement) return;
    const native = NativeExport;
    current.current = name;
    runningMeasurement = true;
    setRunning(name);
    setStatus(`${name} · 書き出し中…`);
    const log: Log = { events: [], cancelLatencyMs: null, filesAfter: [], nextExportOk: null };
    const dir = new Directory(Paths.document, directoryName);
    const label = repeat ? `cancel_repeat_${repeat.index}` : name;
    const output = new File(dir, `out_${label}.mp4`);
    const jobId = `dv-${label}-${Date.now()}`;
    if (repeat) log.cancelTrigger = repeat;
    const startedAt = performance.now();
    let cancelAt: number | undefined;
    let cleanupCheck: Promise<Log["cleanupCheck"]> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let subscription: ReturnType<typeof native.addListener> | undefined;
    let reloading = false;
    const cancel = () => {
      if (cancelAt !== undefined) return;
      const requestedAt = performance.now();
      cancelAt = requestedAt;
      log.cancelAtProgress = log.events.at(-1)?.progress;
      void native.cancel(jobId);
      if (repeat) {
        cleanupCheck = new Promise((resolve) => {
          setTimeout(() => resolve({
            elapsedMs: performance.now() - requestedAt,
            files: outputFiles(dir, label),
          }), 2000);
        });
      }
    };

    try {
      dir.create({ idempotent: true, intermediates: true });
      if (output.exists) output.delete();
      subscription = native.addListener("onProgress", (event) => {
        if (event.jobId !== jobId) return;
        log.events.push({ ...event, elapsedMs: performance.now() - startedAt });
        const threshold = repeat ? repeat.threshold : name === "cancel_90" ? 0.9 : undefined;
        if (threshold !== undefined && event.progress >= threshold && event.progress < 1) cancel();
        if (name === "collision" && event.progress > 0 && event.progress < 1 && !output.exists) {
          output.create();
          output.write("existing destination");
        }
        if (name === "reload" && !reloading && event.progress > 0 && event.progress < 1) {
          reloading = true;
          new File(dir, "reload_pending.json").write(JSON.stringify(log));
          DevSettings.reload();
        }
      });
      const outputUri = name.endsWith("_bad_output") ? "http://bad" : output.uri;
      const pending = native.export(JSON.stringify(fixturePlan(dir, name, repeat !== undefined)), outputUri, jobId);
      if (repeat?.delayMs !== undefined) timer = setTimeout(cancel, repeat.delayMs);
      else if (name === "cancel_0") cancel();
      else if (!repeat && name.startsWith("cancel_") && name !== "cancel_90") {
        timer = setTimeout(cancel, Number(name.slice("cancel_".length)));
      }
      try {
        log.result = await pending;
      } catch (error) {
        log.error = errorRecord(error);
      }
      if (reloading) return;
      if (timer !== undefined) clearTimeout(timer);
      if (cancelAt !== undefined) log.cancelLatencyMs = performance.now() - cancelAt;
      log.filesAfter = outputFiles(dir, label);
      if (name.startsWith("cancel_")) {
        const retry = new File(dir, `retry_${label}.mp4`);
        if (retry.exists) retry.delete();
        try {
          await native.export(JSON.stringify(fixturePlan(dir, "C")), retry.uri, `${jobId}-retry`);
          log.nextExportOk = true;
          retry.delete();
        } catch {
          log.nextExportOk = false;
        }
      }
      if (cleanupCheck) log.cleanupCheck = await cleanupCheck;
      new File(dir, `log_${label}.json`).write(JSON.stringify(log, null, 2));
      setStatus(`${name} · ${log.error?.code ?? "成功"} · 進捗 ${log.events.length} 件`);
    } catch (error) {
      setStatus(errorRecord(error).message);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      subscription?.remove();
      current.current = null;
      runningMeasurement = false;
      setRunning(null);
    }
  }

  useEffect(() => {
    if (!requestedCase || requestedCase === lastRequestedCase.current || current.current || runningMeasurement) return;
    if (requestedCase === "cancel_series_r4b") {
      lastRequestedCase.current = requestedCase;
      const runSeries = async () => {
        // Seeded delays make the request timing reproducible.
        let seed = 0x4b;
        for (let index = 0; index < 30; index++) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          await run("cancel_90", { index, delayMs: 20 + seed % 6000 });
        }
        const thresholds = [0.85, 0.88, 0.9, 0.92, 0.94];
        for (let index = 30; index < 45; index++) {
          await run("cancel_90", { index, threshold: thresholds[index % thresholds.length] });
        }
      };
      void runSeries();
      return;
    }
    if (requestedCase === "cancel_series") {
      lastRequestedCase.current = requestedCase;
      const runSeries = async () => {
        // Fixed pseudorandom delays keep the sample reproducible on both platforms.
        const delays = [1374, 638, 2942, 44, 1881, 3520, 247, 2288, 1172, 817];
        for (const [index, delayMs] of delays.entries()) {
          await run("cancel_90", { index, delayMs });
        }
        for (let index = 10; index < 15; index++) {
          await run("cancel_90", { index, threshold: 0.85 });
        }
      };
      void runSeries();
      return;
    }
    const id = cases.find((entry) => entry.id === requestedCase)?.id
      ?? extraCases.find((entry) => entry === requestedCase);
    if (id) {
      lastRequestedCase.current = requestedCase;
      void run(id);
    }
  });

  return (
    <ScreenContainer>
      <ScrollView contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>書き出し検証</Text>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>
          {NativeExport ? status : "NativeExport を含む開発ビルドが必要です。"}
        </Text>
        <View style={styles.buttons}>
          {cases.map(({ id, label }) => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              accessibilityState={{ busy: running === id }}
              disabled={running !== null || !NativeExport}
              key={id}
              onPress={() => void run(id)}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.border },
                (pressed || running !== null || !NativeExport) && { opacity: 0.5 },
              ]}
            >
              <Text style={{ color: colors.foreground }}>{label}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

export default function DVExportScreen() {
  return __DEV__ && (Platform.OS === "android" || Platform.OS === "ios") ? <VerifyScreen /> : null;
}


const styles = StyleSheet.create({
  content: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: "700" },
  buttons: { gap: 8 },
  button: { justifyContent: "center", minHeight: 48, paddingHorizontal: 12, borderWidth: 1, borderRadius: 8 },
});
