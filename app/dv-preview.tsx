/**
 * DV screen for the realtime GPU preview (SPEC realtime-gpu-preview-3a §13). Development builds only.
 * Put 1080p30 H.264 clips named a.mp4 and b.mp4 in <Documents>/dv-preview/ before running.
 * Every run appends its result (state, events, debug stats) to <Documents>/dv-preview/log.json.
 */
import { Directory, File, Paths } from "expo-file-system";
import { useLocalSearchParams } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";

import { NativePreviewView } from "@/components/editor/native-preview-view";
import { ScreenContainer } from "@/components/screen-container";
import { useColors } from "@/hooks/use-colors";
import type { ClipMask, VideoProject } from "@/lib/editor-context";
import {
  REALTIME_PREVIEW_SETTINGS,
  type NativePreviewEvent,
  type RealtimePreviewController,
  type RealtimePreviewState,
} from "@/lib/preview/realtime-preview";
import { createEditorRealtimePreview } from "@/lib/preview/realtime-preview-service";
import { bytesEqual, normalizeMp4Times } from "@/lib/preview/mp4-normalize";
import { buildRenderPlan, type Feature } from "@/lib/render-plan";
import NativeExport, { addPreviewEventListener } from "@/modules/native-export";

type Obj = Record<string, unknown>;
const T0 = "2026-01-01T00:00:00.000Z";
const BASE_CASE = "base (DV-I-1 / DV-A-1)";
const dvDirectory = () => new Directory(Paths.document, "dv-preview");
const media = (name: string) => new File(dvDirectory(), name).uri;

const clip = (id: string, name: string, o: Obj = {}): Obj => ({
  id, sourceUri: media(name), name: id, duration: 4, trimStart: 0, trimEnd: 4, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (id: string, clips: Obj[], o: Obj = {}): Obj => ({
  id, type: "video", label: id, isMuted: false, isSolo: false, volume: 1, color: "#000", isHidden: false, clips, ...o,
});
function project(tracks: Obj[], o: Obj = {}): VideoProject {
  return {
    id: "dv-preview", title: "dv-preview", videoUri: media("a.mp4"), thumbnailUri: null, duration: 12, createdAt: T0, updatedAt: T0,
    trimStart: 0, trimEnd: 12, filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1,
    frameLayout: "single", frameSlots: [], aspectRatio: "16:9", tracks, ...o,
  } as unknown as VideoProject;
}
const kf = (time: number, value: number, property: string): Obj => ({ id: `kf_${property}_${time}`, time, property, value, easing: "linear" });

/** One case per SPEC 13 item that needs a specific plan. */
const CASES: Record<string, () => VideoProject> = {
  // b.mp4 is a four-second fixture. Request five seconds to exercise the native EOF hold.
  [BASE_CASE]: () => project([track("v1", [clip("a", "a.mp4"), clip("b", "b.mp4", { timelineOffset: 5, duration: 5, trimEnd: 5 })])]),
  "geom.crop": () => project([track("v1", [clip("a", "a.mp4", { crop: { top: 10, right: 10, bottom: 0, left: 0 } })])]),
  "geom.flip": () => project([track("v1", [clip("a", "a.mp4", { isFlippedH: true })])]),
  "look.lut33": () => project([track("v1", [clip("a", "a.mp4")])], { filter: { id: "warm", name: "warm", intensity: 60 } }),
  "fx.chroma": () => project([track("v1", [clip("a", "a.mp4", {
    chromaKey: { enabled: true, keyColor: "#00FF00", similarity: 35, smoothness: 15, spillSuppression: 50 },
  })])]),
  "fx.blur (gaussian)": () => project([track("v1", [clip("a", "a.mp4", {
    blur: { mode: "gaussian", intensity: 60, target: "clip" },
  })])]),
  "fx.blur (mosaic)": () => project([track("v1", [clip("a", "a.mp4", {
    blur: { mode: "mosaic", intensity: 60, target: "clip" },
  })])]),
  "fx.blur (mask rect)": () => project([track("v1", [clip("a", "a.mp4", {
    blur: { mode: "mosaic", intensity: 80, target: "mask" },
    masks: [{ shape: "rectangle", x: 25, y: 25, width: 50, height: 50, feather: 8, inverted: false }],
  })])]),
  "fx.mask": () => project([track("v1", [clip("a", "a.mp4", {
    masks: [{ shape: "ellipse", x: 15, y: 15, width: 70, height: 70, feather: 10, inverted: false }],
  })])]),
  "fx.mask.poly": () => project([track("v1", [clip("a", "a.mp4", {
    masks: [{
      id: "polygon", shape: "custom", x: 0, y: 0, width: 100, height: 100, feather: 8, inverted: false,
      points: [{ x: 50, y: 10 }, { x: 88, y: 35 }, { x: 75, y: 85 }, { x: 25, y: 85 }, { x: 12, y: 35 }],
    }] satisfies ClipMask[],
  })])]),
  "fx.mask.poly (budget 32pts)": () => project([track("v1", [clip("a", "a.mp4", {
    masks: [40, 60].map((centerX): ClipMask => ({
      id: `polygon-${centerX}`, shape: "custom", x: 0, y: 0, width: 100, height: 100, feather: 5, inverted: false,
      points: Array.from({ length: 16 }, (_, index) => {
        const angle = index * Math.PI / 8;
        return { x: centerX + 35 * Math.cos(angle), y: 50 + 40 * Math.sin(angle) };
      }),
    })),
  })])]),
  "key.mask": () => project([track("v1", [clip("a", "a.mp4", {
    masks: [{
      id: "animated-rectangle", shape: "rectangle", x: 10, y: 10, width: 40, height: 40,
      feather: 8, inverted: false, rotation: 0,
      keyframes: [
        { id: "mask-start", time: 0, x: 10, y: 10, width: 40, height: 40, rotation: 0, easing: "linear" },
        { id: "mask-end", time: 2, x: 45, y: 35, width: 45, height: 45, rotation: 45, easing: "ease-in-out" },
      ],
    }] satisfies ClipMask[],
  })])]),
  "fx.blend": () => project([
    track("v1", [clip("a", "a.mp4", { trimEnd: 4 })]),
    track("v2", [clip("b", "b.mp4", { timelineOffset: 1, trimEnd: 2, blendMode: "screen" })]),
  ]),
  "key.opacity (DV-A-3)": () => project([track("v1", [clip("a", "a.mp4", { keyframes: [kf(0, 0, "opacity"), kf(2, 100, "opacity")] })])]),
  "key.transform": () => project([track("v1", [clip("a", "a.mp4", { keyframes: [kf(0, -100, "x"), kf(2, 0, "x")] })])]),
  "trans.fade": () => project([track("v1", [
    clip("a", "a.mp4"), clip("b", "b.mp4", { timelineOffset: 4, transition: { type: "fade", duration: 1 } }),
  ])]),
  "trans.motion": () => project([track("v1", [
    clip("a", "a.mp4"), clip("b", "b.mp4", { timelineOffset: 4, transition: { type: "slide-left", duration: 1 } }),
  ])]),
  "layer.multi + LUT (DV-I-11 / DV-A-5)": () => project([
    track("v1", [clip("a", "a.mp4", { trimEnd: 4 })]),
    track("v2", [clip("b", "b.mp4", { timelineOffset: 1, trimEnd: 2 })]),
  ], { filter: { id: "warm", name: "warm", intensity: 40 } }),
  "time.freeze": () => project([track("v1", [clip("a", "a.mp4", { freezeFrameAt: 1 })])]),
  "audio.duck": () => project([track("v1", [clip("a", "a.mp4", {
    // Volume automation emits audio.duck without speech detection data.
    volumeKeyframes: [
      { time: 0, volume: 1, easing: "linear" },
      { time: 2, volume: 0.3, easing: "linear" },
      { time: 4, volume: 1, easing: "linear" },
    ],
  })])]),
  "audio.eq": () => project([track("v1", [clip("a", "a.mp4", { audioEq: { lowDb: -6, midDb: 6, highDb: 3 } })])]),
  "audio.eq + audio.fade (DV-I-10)": () => project([track("v1", [clip("a", "a.mp4", {
    audioEq: { lowDb: -6, midDb: 6, highDb: 3 }, audioFadeIn: 1.5, audioFadeOut: 1.5,
  })])]),
  "speed 2x (preview.speed)": () => project([track("v1", [clip("a", "a.mp4", { speed: 2 })])]),
  "reverse (DV-E-2, expect fallback)": () => project([track("v1", [clip("a", "a.mp4", { isReversed: true })])]),
};

const AUTO_RUNS = {
  blur: {
    label: "Blur preview DV",
    cases: [
      { name: "fx.blur (gaussian)", feature: "fx.blur", seekSec: 1 },
      { name: "fx.blur (mosaic)", feature: "fx.blur", seekSec: 1 },
      { name: "fx.blur (mask rect)", feature: "fx.blur", seekSec: 1 },
    ],
  },
  duck: {
    label: "Audio duck preview DV",
    cases: [
      { name: "audio.duck", feature: "audio.duck", seekSec: 1 },
    ],
  },
} satisfies Record<string, { label: string; cases: { name: string; feature: Feature; seekSec: number }[] }>;

type LogEntry = { at: string; kind: string; detail: unknown };

/** Android probe (SPEC 13.2): every candidate feature, so plans load before PREVIEW_CAPABILITIES lists them. */
const PROBE_CAPABILITIES = [
  "audio.duck", "audio.eq", "audio.fade", "audio.pan", "fx.blend", "fx.blur", "fx.chroma", "fx.mask", "fx.mask.poly", "geom.crop", "geom.flip",
  "key.mask", "key.opacity", "key.transform", "layer.multi", "look.lut33", "preview.base", "preview.speed",
  "time.freeze", "trans.fade", "trans.motion",
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForReady(active: RealtimePreviewController, previous?: RealtimePreviewState) {
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const state = active.getState();
    // update() debounces the build, so the previous preview can still be paused.
    if (state === previous) continue;
    if (state.status === "error" || state.status === "fallback") throw new Error(JSON.stringify(state));
    if (state.status === "ready" || state.status === "paused") return;
  }
  throw new Error("Preview did not become ready");
}

function DVPreviewScreen() {
  const { run } = useLocalSearchParams<{ run?: string }>();
  const colors = useColors();
  const [controller, setController] = useState<RealtimePreviewController | null>(null);
  const [state, setState] = useState<RealtimePreviewState>({ status: "idle" });
  const [timeSec, setTimeSec] = useState(0);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState(false);
  const autoRunStarted = useRef(false);
  const log = useRef<LogEntry[]>([]);
  const scroll = useRef<ScrollView>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const record = useCallback((kind: string, detail: unknown) => {
    log.current.push({ at: new Date().toISOString(), kind, detail });
  }, []);

  const flush = useCallback(() => {
    try {
      const dir = dvDirectory();
      if (!dir.exists) dir.create();
      const file = new File(dir, "log.json");
      file.write(JSON.stringify({
        platform: Platform.OS,
        previewVersion: NativeExport?.previewVersion ?? null,
        previewCapabilities: NativeExport?.previewCapabilities ?? null,
        entries: log.current,
      }, null, 2));
    } catch (error) {
      if (mounted.current) setStatus(`log write failed: ${String(error)}`);
    }
  }, []);

  const stats = useCallback(async (label: string) => {
    try {
      const value = await NativeExport?.previewDebugStats?.();
      record("stats", { label, value });
      return value;
    } catch (error) {
      record("stats-error", { label, error: String(error) });
      return undefined;
    }
  }, [record]);

  const open = useCallback(() => {
    const created = createEditorRealtimePreview(true, probe ? { probeCapabilities: PROBE_CAPABILITIES } : {});
    const unsubscribe = created.subscribe((next) => {
      setState(next);
      record("state", next);
    });
    const unsubscribeTime = created.subscribeTime(setTimeSec);
    setController(created);
    setState(created.getState());
    record("open", { sessionId: created.sessionId, probe });
    // Idempotent: the unmount cleanup and a running loop may both close the same session.
    let closing: Promise<void> | null = null;
    const close = () => (closing ??= (async () => { unsubscribe(); unsubscribeTime(); await created.dispose(); })());
    return { created, close };
  }, [record, probe]);

  const session = useRef<{ created: RealtimePreviewController; close: () => Promise<void> } | null>(null);
  useEffect(() => {
    if (!mounted.current) return undefined;
    session.current = open();
    const removeEvents = addPreviewEventListener((event: NativePreviewEvent) => {
      if (event.type !== "time") record("event", event);
    });
    return () => {
      removeEvents();
      void session.current?.close();
      session.current = null;
    };
  }, [open, record]);

  const runCase = (name: string) => {
    const make = CASES[name];
    if (!controller || !make) return;
    record("case", name);
    controller.update(make());
    setStatus(`loaded ${name}`);
  };

  const startPlayback = useCallback(async (active: RealtimePreviewController, base: VideoProject) => {
    active.pause();
    active.update(base);
    await sleep(500);
    if (!mounted.current) throw new Error("unmounted");
    await waitForReady(active);
    if (!mounted.current) throw new Error("unmounted");
    active.play();
    for (let i = 0; i < 10; i++) {
      const startSec = active.getTime();
      await sleep(500);
      if (!mounted.current) throw new Error("unmounted");
      const state = active.getState();
      const timeSec = active.getTime();
      if (state.status === "playing" && timeSec !== startSec) {
        return { generation: state.generation, startSec, timeSec };
      }
    }
    throw new Error("Preview playback did not advance");
  }, []);

  /** DV-I-4 / DV-A-7: ten trim changes while playing. */
  const editStorm = async () => {
    if (!controller || !mounted.current) return;
    setBusy(true);
    record("case", "edit storm");
    try {
      record("edit-storm-playing", await startPlayback(controller, project([track("v1", [clip("a", "a.mp4")])])));
      for (let i = 0; i < 10; i++) {
        if (!mounted.current) return;
        const trimEnd = (40 - (i + 1) * 2) / 10;
        record("trim", { change: i + 1, trimEnd });
        controller.update(project([track("v1", [clip("a", "a.mp4", { trimEnd })])]));
        await sleep(60);
      }
      if (!mounted.current) return;
      await sleep(3000);
      if (!mounted.current) return;
      await stats("after edit storm");
    } catch (error) {
      record("edit-storm-error", String(error));
      if (!mounted.current) return;
      await stats("after edit storm");
    } finally {
      if (mounted.current) setBusy(false);
      flush();
    }
  };

  /** DV-I-5: 60 seeks per second for 5 seconds. */
  const scrub = async () => {
    if (!controller || !mounted.current) return;
    setBusy(true);
    record("case", "scrub");
    try {
      for (let i = 0; i < 300; i++) {
        controller.seek((Math.sin(i / 20) + 1) * 3);
        await sleep(1000 / 60);
        if (!mounted.current) return;
      }
      controller.seek(1.5);
      await sleep(1000);
      if (!mounted.current) return;
      record("scrub-end", { timeSec: controller.getTime() });
    } finally {
      if (mounted.current) setBusy(false);
      flush();
    }
  };

  /** DV-I-7 / DV-A-8: open and close the session 20 times. */
  const openClose = async () => {
    if (!mounted.current) return;
    setBusy(true);
    try {
      record("case", "open/close x20");
      scroll.current?.scrollTo({ y: 0, animated: false });
      await session.current?.close();
      if (!mounted.current) return;
      let readyCycles = 0;
      for (let i = 0; i < 20; i++) {
        if (!mounted.current) return;
        const current = open();
        session.current = current;
        current.created.update(CASES[BASE_CASE]!());
        try {
          await waitForReady(current.created);
          readyCycles++;
        } catch (error) {
          record("open-close-error", { cycle: i + 1, error: String(error) });
        }
        // `current` is still session.current, so the unmount cleanup closes it; close() is idempotent.
        await current.close();
        if (!mounted.current) return;
        session.current = null;
        await stats(`after close ${i + 1}/20`);
        if (!mounted.current) return;
      }
      await sleep(500);
      if (!mounted.current) return;
      await stats("after open/close x20 (expect all 0)");
      if (!mounted.current) return;
      setStatus(`Open/close x20: ${readyCycles}/20 previews reached ready`);
      session.current = open();
    } finally {
      if (mounted.current) setBusy(false);
      flush();
    }
  };

  /** DV-I-9 / DV-A-9: let the native exporter take over from a playing preview. */
  const exportContention = useCallback(async (): Promise<boolean> => {
    if (!controller || !NativeExport || !mounted.current) return false;
    const active = controller;
    const native = NativeExport;
    const jobId = `${active.sessionId}-export-${Date.now()}`;
    const output = new File(dvDirectory(), `${jobId}.mp4`);
    const control = new File(dvDirectory(), `${jobId}-control.mp4`);
    let exporting = false;
    let previewErrorsBeforeExport = 0;
    let previewErrorsDuringExport = 0;
    let interruptedForExport = false;
    let ok = false;
    const removeListener = addPreviewEventListener((event) => {
      if (event.sessionId !== active.sessionId) return;
      if (event.type === "interrupted" && event.reason === "export") interruptedForExport = true;
      if (event.type === "error") {
        if (exporting) previewErrorsDuringExport++;
        else previewErrorsBeforeExport++;
      }
    });
    setBusy(true);
    setStatus("Waiting for active preview…");
    record("case", "export contention");
    scroll.current?.scrollTo({ y: 0, animated: false });
    try {
      const base = CASES[BASE_CASE]!();
      const plan = JSON.stringify(buildRenderPlan(base, REALTIME_PREVIEW_SETTINGS));
      const playback = await startPlayback(active, base);
      if (!mounted.current) return false;
      if (previewErrorsBeforeExport) throw new Error("Preview emitted an error before export");
      setStatus("Exporting with preview active…");
      record("export-start", { jobId, ...playback, previewErrorsBeforeExport });
      exporting = true;
      const result = await native.export(plan, output.uri, jobId);
      if (!mounted.current) return false;
      const bytes = output.size;
      const md5 = output.md5;
      record("export-complete", { ...result, bytes, md5 });
      const after = await stats("after export contention (expect all 0)");
      if (!mounted.current) return false;
      if (!interruptedForExport || !after || Object.values(after).some((count) => count !== 0)) {
        throw new Error("Preview release was not confirmed");
      }
      setStatus("Exporting control with preview released…");
      const controlResult = await native.export(plan, control.uri, `${jobId}-control`);
      if (!mounted.current) return false;
      const controlBytes = control.size;
      const controlMd5 = control.md5;
      const contendedBytes = await output.bytes();
      const controlFileBytes = await control.bytes();
      // DV-A-9 compares Android exports after zeroing MP4 creation and modification times.
      // DV-I-9 compares raw iOS exports.
      const isAndroid = Platform.OS === "android";
      const exported = isAndroid ? normalizeMp4Times(contendedBytes) : { bytes: contendedBytes, boxes: 0 };
      const controlled = isAndroid ? normalizeMp4Times(controlFileBytes) : { bytes: controlFileBytes, boxes: 0 };
      const normalizedMatches = bytesEqual(exported.bytes, controlled.bytes);
      const normalizedBoxes = Math.min(exported.boxes, controlled.boxes);
      const matches = bytes > 0 && bytes === controlBytes && normalizedMatches &&
        (isAndroid ? normalizedBoxes >= 3 : md5 === controlMd5);
      let diff: { firstDiffOffset: number; diffCount: number; firstDiffBytes: [number, number] } | undefined;
      if (!normalizedMatches && exported.bytes.length === controlled.bytes.length) {
        let firstDiffOffset = -1;
        let diffCount = 0;
        for (let offset = 0; offset < exported.bytes.length; offset++) {
          if (exported.bytes[offset] === controlled.bytes[offset]) continue;
          if (firstDiffOffset === -1) firstDiffOffset = offset;
          diffCount++;
        }
        diff = {
          firstDiffOffset,
          diffCount,
          firstDiffBytes: [exported.bytes[firstDiffOffset], controlled.bytes[firstDiffOffset]],
        };
      }
      record("export-control", {
        ...controlResult, bytes: controlBytes, md5, controlMd5, normalizedMatches, normalizedBoxes, matches,
        ...diff,
      });
      if (!matches || previewErrorsDuringExport) throw new Error("Export parity or preview error check failed");
      setStatus("Export contention passed");
      ok = true;
    } catch (error) {
      record("export-contention-error", String(error));
      if (mounted.current) {
        setStatus(`Export contention failed: ${String(error)}`);
        if (exporting) await stats("after failed export contention");
      }
    } finally {
      removeListener();
      record("export-contention-end", { exporting, previewErrorsBeforeExport, previewErrorsDuringExport, interruptedForExport });
      for (const file of [output, control]) {
        try {
          if (file.exists) file.delete();
          record("export-cleanup", { uri: file.uri, exists: file.exists });
        } catch (error) {
          ok = false;
          record("export-cleanup-error", { uri: file.uri, error: String(error) });
          if (mounted.current) setStatus("Export contention output cleanup failed");
        }
      }
      if (mounted.current) setBusy(false);
      flush();
    }
    return ok;
  }, [controller, flush, record, startPlayback, stats]);

  useEffect(() => {
    if ((run !== "blur" && run !== "duck") || autoRunStarted.current || !controller || busy) return;
    if (probe) {
      setProbe(false);
      return;
    }
    if (session.current?.created !== controller) return;
    const { label, cases } = AUTO_RUNS[run];
    autoRunStarted.current = true;
    setBusy(true);
    setStatus(`Running ${label}…`);

    const runCases = async () => {
      const errors: { name: string; error: string }[] = [];
      for (const { name, feature, seekSec } of cases) {
        if (!mounted.current) return;
        try {
          const candidate = CASES[name]!();
          const plan = buildRenderPlan(candidate, REALTIME_PREVIEW_SETTINGS);
          if (!plan.requires?.includes(feature)) throw new Error(`Plan does not require ${feature}`);
          const capabilities = NativeExport?.previewCapabilities;
          if (!Array.isArray(capabilities) || !capabilities.includes(feature)) {
            throw new Error(`Native preview does not advertise ${feature}`);
          }
          const previous = controller.getState();
          controller.update(candidate);
          await waitForReady(controller, previous);
          if (!mounted.current) return;
          controller.play();
          await sleep(400);
          if (!mounted.current) return;
          controller.seek(seekSec);
          await sleep(300);
          if (!mounted.current) return;
          controller.pause();
          const paused = controller.getState();
          if (paused.status !== "paused") throw new Error(JSON.stringify(paused));
          record("auto-case-pass", { name });
        } catch (error) {
          const failure = { name, error: String(error) };
          errors.push(failure);
          record("auto-case-error", failure);
        }
        if (!mounted.current) return;
        await stats(name);
      }
      if (!mounted.current) return;
      try {
        if (!(await exportContention())) throw new Error("Export contention failed");
      } catch (error) {
        errors.push({ name: "DV-A-9 export contention", error: String(error) });
      }
      if (!mounted.current) return;
      const ok = errors.length === 0;
      record("auto-run-complete", { ok, errors });
      setBusy(false);
      setStatus(`${label} ${ok ? "passed" : "failed"}`);
      flush();
    };
    void runCases();
  }, [busy, controller, exportContention, flush, probe, record, run, stats]);

  const command = (name: string, run: () => void) => {
    record("command", { name, timeSec: controller?.getTime() });
    run();
  };

  const buttons: [string, () => void][] = [
    ...Object.keys(CASES).map((name): [string, () => void] => [name, () => runCase(name)]),
    ["play", () => command("play", () => controller?.play())],
    ["pause", () => command("pause", () => controller?.pause())],
    ["seek 1.0s", () => command("seek 1.0s", () => controller?.seek(1))],
    ["seek end", () => command("seek end", () => controller?.seek(Number.POSITIVE_INFINITY))],
    ["edit storm (DV-I-4)", () => void editStorm()],
    ["scrub (DV-I-5)", () => void scrub()],
    ["open/close x20 (DV-I-7)", () => void openClose()],
    ["export contention (DV-I-9)", () => void exportContention()],
    [probe ? "probe: ON (all features)" : "probe: OFF (advertised features)", () => setProbe((value) => !value)],
    ["debug stats", () => command("debug stats", () => void stats("manual").then(flush))],
    ["write log", flush],
  ];

  const stateText = JSON.stringify(state);
  return (
    <ScreenContainer>
      <ScrollView ref={scroll} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>DV realtime preview</Text>
        <Text style={{ color: colors.muted }}>
          {NativeExport ? `previewVersion=${String(NativeExport.previewVersion)} caps=${JSON.stringify(NativeExport.previewCapabilities ?? null)}`
            : "NativeExport を含む開発ビルドが必要です。"}
        </Text>
        <View style={styles.surface}>
          {controller && <NativePreviewView sessionId={controller.sessionId} style={StyleSheet.absoluteFill} />}
        </View>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>
          {stateText} · t={timeSec.toFixed(3)}s
        </Text>
        <Text accessibilityLiveRegion="polite" style={{ color: colors.muted }}>{status}</Text>
        <View style={styles.buttons}>
          {buttons.map(([name, onPress]) => (
            <Pressable
              key={name}
              accessibilityRole="button"
              disabled={busy || !NativeExport}
              onPress={onPress}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.surface, borderColor: colors.border },
                (pressed || busy || !NativeExport) && { opacity: 0.5 },
              ]}
            >
              <Text style={{ color: colors.foreground }}>{name}</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </ScreenContainer>
  );
}

export default function DVPreviewRoute() {
  if (!__DEV__ || (Platform.OS !== "android" && Platform.OS !== "ios")) return null;
  return <DVPreviewScreen />;
}

const styles = StyleSheet.create({
  content: { padding: 20, gap: 12 },
  title: { fontSize: 22, fontWeight: "700" },
  surface: { width: "100%", aspectRatio: 16 / 9, backgroundColor: "#000" },
  buttons: { gap: 8 },
  button: { justifyContent: "center", minHeight: 48, paddingHorizontal: 12, borderWidth: 1, borderRadius: 8 },
});
