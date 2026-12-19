import { useState, useCallback, useRef, useEffect, useId, type KeyboardEvent } from "react";
import {
  Text,
  View,
  Pressable,
  StyleSheet,
  Platform,
  ActivityIndicator,
  BackHandler,
  ScrollView,
  TextInput,
  AccessibilityInfo,
  Alert,
} from "react-native";
import { useLocalSearchParams, useRouter } from "expo-router";
import * as Haptics from "expo-haptics";
import * as Sharing from "expo-sharing";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
} from "react-native-reanimated";

import { CustomExportPresetsSection } from "@/components/editor/custom-export-presets-section";
import {
  createCustomExportPreset,
  deleteCustomExportPreset,
  loadCustomExportPresets,
  MAX_CUSTOM_EXPORT_PRESETS,
  QUALITY_LABELS,
  saveCustomExportPresets,
  type CustomExportPreset,
} from "@/lib/custom-export-presets";
import { ExportQueueSection } from "@/components/editor/export-queue-section";
import { ScreenContainer } from "@/components/screen-container";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { AudioServiceError } from "@/lib/audio-service";
import { useEditor } from "@/lib/editor-context";
import { exportAudioOnly } from "@/lib/export-audio";
import { formatExportError } from "@/lib/export-error-messages";
import {
  createExportQueue,
  resetFailedJobs,
  resolveShareableUri,
  runExportQueue,
  togglePresetInQueue,
  type ExportQueueJob,
  cancelQueuedJobs,
} from "@/lib/export-queue";
import { exportSubtitleFile } from "@/lib/srt-subtitles";
import { exportInterchangeFile, InterchangeExportError, type InterchangeFormat } from "@/lib/export-interchange";
import { startAwakeExport } from "@/lib/export-keep-awake";
import { cancelExport, runExport, type ExportSettings, type ExportProgress } from "@/lib/export-service";

import { ExportError, ExportUnsupportedError, type ReverseUnsupportedReason } from "@/lib/export-runner";
import { resolveCustomSizeInput, resolveOutputSize, type CustomSizeIssue } from "@/lib/render-plan/size";

type ExportState = "settings" | "exporting" | "complete" | "error" | "unsupported";

const FEATURE_LABELS: Record<string, string> = {
  "audio.duck": "自動ダッキング",
  "audio.eq": "音声イコライザー",
  "audio.fade": "音声フェード",
  "audio.pan": "ステレオパン",
  "fx.blend": "ブレンドモード",
  "fx.blur": "ぼかし・モザイク",
  "fx.chroma": "クロマキー（背景透過）",
  "fx.mask": "マスク",
  "fx.mask.poly": "カスタムマスク（多角形）",
  "geom.crop": "クロップ",
  "geom.flip": "反転",
  "key.mask": "マスクのアニメーション・回転",
  "key.opacity": "透明度キーフレーム",
  "key.transform": "位置・スケール・回転キーフレーム",
  "layer.multi": "映像トラックの重ね合わせ（PiP）",
  "look.lut33": "フィルター・カラー調整",
  "overlay.sticker": "ステッカー",
  "time.reverse": "逆再生",
  "time.freeze": "フリーズフレーム",
  "trans.fade": "トランジション（フェード）",
  "trans.motion": "トランジション（ワイプ・スライド・ズーム）",
};

const REVERSE_REASON_NOTES = {
  limit: "逆再生は 60 秒以下のクリップで使えます",
  source: "逆再生は 1080p 以下の SDR 素材で使えます",
};

function featureList(missing: readonly string[]): string {
  return missing.map((feature) => FEATURE_LABELS[feature] ?? feature).join(" / ");
}
type Quality = ExportSettings["quality"];
type FPS = ExportSettings["fps"];
type Codec = ExportSettings["codec"];

const QUALITY_OPTIONS: { key: Quality; label: string; desc: string }[] = [
  { key: "uhd", label: QUALITY_LABELS.uhd, desc: "大きいファイル · 端末によっては書き出せない場合があります" },
  { key: "high", label: QUALITY_LABELS.high, desc: "きれいな画質" },
  { key: "medium", label: QUALITY_LABELS.medium, desc: "バランス" },
  { key: "low", label: QUALITY_LABELS.low, desc: "小さいファイル" },
];

const FPS_OPTIONS: { key: FPS; label: string }[] = [
  { key: 24, label: "24fps · 映画" },
  { key: 30, label: "30fps · 標準" },
  { key: 60, label: "60fps · なめらか" },
];

const CODEC_OPTIONS: { key: Codec; label: string; desc: string }[] = [
  { key: "h264", label: "H.264", desc: "互換性が高い" },
  { key: "h265", label: "H.265 (HEVC)", desc: "高圧縮・高画質" },
];

type ProExportFormat = InterchangeFormat | "wav" | "srt";

const INTERCHANGE_OPTIONS: { format: ProExportFormat; label: string; description: string }[] = [
  { format: "fcpxml", label: "FCPXML (.fcpxml)", description: "Final Cut Pro / DaVinci Resolve" },
  { format: "edl", label: "EDL (.edl)", description: "Premiere Pro / DaVinci Resolve" },
  { format: "srt", label: "字幕 (.srt)", description: "YouTube / Premiere Pro / CapCut" },
  { format: "wav", label: "音声のみ (.wav)", description: "タイムラインの音声をミックスして書き出す" },
];

function customSizeError(issue: CustomSizeIssue, aspectRatio: string | undefined): string {
  switch (issue) {
    case "empty":
      return "幅を入力してください";
    case "notDigits":
      return "幅は半角数字で入力してください";
    case "odd":
      return "幅は偶数で入力してください";
    case "tooSmall":
      return "幅が小さすぎます。幅と高さが2以上になる値を入力してください";
    case "tooLarge": {
      const max = resolveOutputSize(aspectRatio, "uhd");
      return `大きすぎます。${max.width}×${max.height} 以内になる幅を入力してください`;
    }
  }
}

// react-native-web turns Enter into onPress for any Pressable, but Space only for buttons.
function webSpaceKeyProps(onSelect: () => void) {
  if (Platform.OS !== "web") return {};
  return {
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== " ") return;
      event.preventDefault();
      if (!event.repeat) onSelect();
    },
  };
}

export default function ExportScreen() {
  const colors = useColors();
  const router = useRouter();
  const { previewWidth: previewWidthParam } = useLocalSearchParams<{ previewWidth?: string }>();
  const { state } = useEditor();
  const project = state.currentProject;

  const [exportState, setExportState] = useState<ExportState>("settings");
  const [quality, setQuality] = useState<Quality>("high");
  const [fps, setFps] = useState<FPS>(30);
  const [codec, setCodec] = useState<Codec>("h264");
  // The draft width lives only as long as this screen, and survives turning custom off or cancelling.
  const [useCustomSize, setUseCustomSize] = useState(false);
  const [customWidthText, setCustomWidthText] = useState("");
  const customSize = useCustomSize ? resolveCustomSizeInput(project?.aspectRatio, customWidthText) : null;
  const customError = customSize && customSize.issue !== null
    ? customSizeError(customSize.issue, project?.aspectRatio)
    : null;
  const customStatusId = `custom-size-status-${useId()}`;
  const [progressMessage, setProgressMessage] = useState("");
  const [exportError, setExportError] = useState<ReturnType<typeof formatExportError> | null>(null);
  const [exportedUri, setExportedUri] = useState<string | null>(null);
  const [unsupported, setUnsupported] = useState<string[]>([]);
  const [reverseReason, setReverseReason] = useState<ReverseUnsupportedReason>();
  const progress = useSharedValue(0);
  const activeExport = useRef<ReturnType<typeof startAwakeExport<string>> | null>(null);
  const keepAwakeTag = `video-export-${useId()}`;
  const mounted = useRef(false);
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const interchangePending = useRef(false);
  const [interchangeBusy, setInterchangeBusy] = useState<ProExportFormat | null>(null);
  const [interchangeStatus, setInterchangeStatus] = useState<{ text: string; error?: boolean }>();
  // SNS batch queue. `queueRunning` is the synchronous guard; `queueActive` drives the UI.
  const [queueJobs, setQueueJobs] = useState<ExportQueueJob[]>(() =>
    createExportQueue(["youtube-16x9", "vertical-9x16", "square-1x1"]),
  );
  const [queueActive, setQueueActive] = useState(false);
  const [queueCancelling, setQueueCancelling] = useState(false);
  const queueRunning = useRef(false);
  const activeQueue = useRef<ReturnType<typeof startAwakeExport<ExportQueueJob[]>> | null>(null);

  const [presets, setPresets] = useState<CustomExportPreset[] | null>(null);
  const [presetBusy, setPresetBusy] = useState(false);
  const writingPresets = useRef(false);
  const currentSettings: ExportSettings | null = !customSize
    ? { quality, fps, codec }
    : customSize.issue === null ? { quality, fps, codec, customWidth: customSize.width } : null;

  useEffect(() => {
    let active = true;
    void loadCustomExportPresets().then(list => {
      if (active) setPresets(list);
    });
    return () => { active = false; };
  }, []);

  async function persistPresets(next: CustomExportPreset[]) {
    if (writingPresets.current) return "更新が終わってからもう一度お試しください";
    writingPresets.current = true;
    setPresetBusy(true);
    try {
      await saveCustomExportPresets(next);
      if (mounted.current) {
        setPresets(next);
        if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
    } catch {
      return "プリセットを更新できませんでした。もう一度お試しください";
    } finally {
      writingPresets.current = false;
      if (mounted.current) setPresetBusy(false);
    }
  }

  async function savePreset(name: string) {
    if (!currentSettings || !presets) return customError ?? "書き出し設定を確認してください";
    const result = createCustomExportPreset(presets, { name, ...currentSettings });
    if (result.ok) return persistPresets(result.next);
    return {
      empty_name: "名前を入力してください",
      duplicate_name: "同じ名前のプリセットがあります",
      limit_reached: `プリセットは最大${MAX_CUSTOM_EXPORT_PRESETS}件まで保存できます`,
      invalid_settings: "書き出し設定を確認してください",
    }[result.reason];
  }

  function applyPreset(preset: CustomExportPreset) {
    setQuality(preset.quality);
    setFps(preset.fps);
    setCodec(preset.codec);
    setUseCustomSize(preset.customWidth !== undefined);
    if (preset.customWidth !== undefined) setCustomWidthText(String(preset.customWidth));
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }

  const requestCancel = useCallback(() => {
    if (activeExport.current?.cancel()) {
      setCancelling(true);
      setProgressMessage("キャンセル中…");
    }
  }, []);

  const requestQueueCancel = useCallback(() => {
    if (activeQueue.current?.cancel()) setQueueCancelling(true);
  }, []);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeExport.current?.dispose();
      activeQueue.current?.dispose();
    };
  }, []);

  // iOS has no live regions, so the error is announced explicitly.
  useEffect(() => {
    if (Platform.OS === "ios" && customError) AccessibilityInfo.announceForAccessibility(customError);
  }, [customError]);

  useEffect(() => {
    if (Platform.OS === "ios" && interchangeStatus) {
      AccessibilityInfo.announceForAccessibility(interchangeStatus.text);
    }
  }, [interchangeStatus]);

  useEffect(() => {
    if (Platform.OS === "ios" && exportState === "error" && exportError) {
      AccessibilityInfo.announceForAccessibility(
        [exportError.title, exportError.message, exportError.recoveryHint].filter(Boolean).join(" "),
      );
    }
  }, [exportState, exportError]);

  useEffect(() => {
    if (exportState !== "exporting" && exportState !== "unsupported") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      // Back on the unsupported-feature dialog means "cancel": return to the settings.
      if (exportState === "unsupported") setExportState("settings");
      else requestCancel();
      return true;
    });
    return () => subscription.remove();
  }, [exportState, requestCancel]);

  // While the queue runs, Back cancels it instead of leaving mid-export.
  useEffect(() => {
    if (!queueActive) return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      requestQueueCancel();
      return true;
    });
    return () => subscription.remove();
  }, [queueActive, requestQueueCancel]);

  const progressStyle = useAnimatedStyle(() => ({
    width: `${progress.value * 100}%`,
  }));

  const startInterchange = async (format: ProExportFormat) => {
    if (!project || !mounted.current || interchangePending.current) return;
    if (format !== "wav" && format !== "srt" && customSize && customSize.issue !== null) return;
    interchangePending.current = true;
    setInterchangeBusy(format);
    setInterchangeStatus({ text: `${format.toUpperCase()} を書き出し中…` });
    try {
      let filename: string;
      if (format === "srt") {
        ({ filename } = await exportSubtitleFile(project, format));
      } else if (format === "wav") {
        ({ filename } = await exportAudioOnly(project));
      } else {
        const size = customSize?.issue === null ? customSize : resolveOutputSize(project.aspectRatio, quality);
        ({ filename } = await exportInterchangeFile(project, format, { fps, width: size.width, height: size.height }));
      }
      if (mounted.current) setInterchangeStatus({ text: `${filename} を作成しました。` });
    } catch (error) {
      if (mounted.current) {
        const text = error instanceof InterchangeExportError || error instanceof AudioServiceError
          || (format !== "wav" && error instanceof RangeError)
          ? error.message
          : "書き出せませんでした。もう一度お試しください。";
        setInterchangeStatus({ text, error: true });
      }
    } finally {
      interchangePending.current = false;
      if (mounted.current) setInterchangeBusy(null);
    }
  };

  const startExport = useCallback(async (opts?: { omit: readonly string[] }) => {
    if (!project || activeExport.current || queueRunning.current || Platform.OS === "web") return;
    const custom = useCustomSize ? resolveCustomSizeInput(project.aspectRatio, customWidthText) : null;
    // An invalid custom width must never turn into a preset-sized export.
    if (custom && custom.issue !== null) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    setExportState("exporting");
    setProgressMessage("準備中...");
    progress.value = 0;
    setSaving(false);
    setCancelling(false);

    const parsedPreviewWidth = Number(previewWidthParam);
    const settings: ExportSettings = {
      quality,
      fps,
      codec,
      ...(parsedPreviewWidth > 0 ? { previewWidth: parsedPreviewWidth } : {}),
      ...(custom ? { customWidth: custom.width } : {}),
    };

    const onProgress = (p: ExportProgress) => {
      if (!mounted.current) return;
      if (p.phase === "saving") setSaving(true);
      progress.value = withTiming(p.progress, { duration: 200 });
      setProgressMessage(p.message);
    };

    try {
      activeExport.current = startAwakeExport(
        keepAwakeTag, () => runExport(project, settings, onProgress, opts), cancelExport,
      );
      const uri = await activeExport.current.result;
      if (!mounted.current) return;

      setExportedUri(uri);
      setExportState("complete");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ExportError && error.code === "E_CANCELLED") {
        setExportState("settings");
        progress.value = 0;
        return;
      }
      if (error instanceof ExportUnsupportedError) {
        // Nothing was prompted, saved or written. The user decides whether to export without these effects.
        setUnsupported(error.missing);
        setReverseReason(error.reverseReason);
        setExportState("unsupported");
        progress.value = 0;
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        return;
      }
      setExportError(formatExportError(error));
      setExportState("error");
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      activeExport.current = null;
    }
  }, [project, quality, fps, codec, useCustomSize, customWidthText, progress, previewWidthParam, keepAwakeTag]);

  const startQueue = useCallback(async (initialJobs: ExportQueueJob[], targetJobIds?: ReadonlySet<string>) => {
    if (!project || activeExport.current || queueRunning.current || Platform.OS === "web") return;
    if (!initialJobs.some((job) => job.status === "pending" && (!targetJobIds || targetJobIds.has(job.id)))) return;
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    queueRunning.current = true;
    setQueueActive(true);
    setQueueCancelling(false);

    const parsedPreviewWidth = Number(previewWidthParam);
    const abort = new AbortController();
    try {
      activeQueue.current = startAwakeExport(
        `${keepAwakeTag}-queue`,
        () => runExportQueue(project, initialJobs, {
          signal: abort.signal,
          targetJobIds,
          cancelActive: cancelExport,
          onUpdate: (jobs) => {
            if (mounted.current) setQueueJobs(jobs);
          },
          executeJob: (jobProject, jobSettings, onProgress) => runExport(
            jobProject,
            parsedPreviewWidth > 0 ? { ...jobSettings, previewWidth: parsedPreviewWidth } : jobSettings,
            onProgress,
          ),
        }),
        () => {
          abort.abort();
          return true;
        },
      );
      const finalJobs = await activeQueue.current.result;
      if (!mounted.current) return;
      setQueueJobs(finalJobs);
      const failed = finalJobs.some((job) => job.status === "failed");
      const cancelled = finalJobs.some((job) => job.status === "cancelled");
      void Haptics.notificationAsync(
        failed || cancelled ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success,
      );
    } catch (error) {
      if (error instanceof ExportError && error.code === "E_CANCELLED") {
        // Cancelled before runExportQueue produced a result (e.g. while keep-awake was activating):
        // mark the targeted jobs cancelled so they do not stay "pending" with no retry button.
        if (mounted.current) setQueueJobs((jobs) => cancelQueuedJobs(jobs, targetJobIds));
      } else {
        console.warn("Export queue failed:", error);
      }
    } finally {
      activeQueue.current = null;
      queueRunning.current = false;
      if (mounted.current) {
        setQueueActive(false);
        setQueueCancelling(false);
      }
    }
  }, [project, previewWidthParam, keepAwakeTag]);

  const handleTogglePreset = useCallback((presetId: string) => {
    if (queueRunning.current) return;
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setQueueJobs((jobs) => togglePresetInQueue(jobs, presetId));
  }, []);

  const handleRetryQueue = useCallback(() => {
    if (queueRunning.current) return;
    // Only the jobs being retried run; pending jobs added since stay untouched until "start".
    const retryIds = new Set(
      queueJobs.filter((job) => job.status === "failed" || job.status === "cancelled").map((job) => job.id),
    );
    if (retryIds.size === 0) return;
    const next = resetFailedJobs(queueJobs, true);
    setQueueJobs(next);
    void startQueue(next, retryIds);
  }, [queueJobs, startQueue]);

  const shareUri = useCallback(async (uri: string) => {
    if (Platform.OS !== "web") void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      const resolved = await resolveShareableUri(uri);
      if (!resolved) {
        // iOS Photo Library assets (ph://) have no readable local file to hand to the share sheet.
        Alert.alert("写真ライブラリに保存済みです", "写真アプリから共有できます。");
        return;
      }
      if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(resolved);
    } catch (e) {
      console.warn("Sharing failed:", e);
    }
  }, []);

  const handleShareJob = useCallback(async (job: ExportQueueJob) => {
    if (!job.outputUri) return;
    await shareUri(job.outputUri);
  }, [shareUri]);

  const handleShare = useCallback(async () => {
    const uri = exportedUri ?? project?.videoUri;
    if (!uri) return;
    await shareUri(uri);
  }, [exportedUri, project, shareUri]);

  const handleDone = useCallback(() => {
    if (Platform.OS !== "web") {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    }
    router.dismissAll();
  }, [router]);

  const handleRetry = useCallback(() => {
    setExportState("settings");
    setExportError(null);
    progress.value = 0;
  }, [progress]);

  if (!project) {
    return (
      <ScreenContainer containerClassName="bg-background" edges={["top", "bottom", "left", "right"]}>
        <View style={styles.center}>
          <Text style={{ color: colors.muted }}>プロジェクトが見つかりません</Text>
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer containerClassName="bg-background" edges={["top", "bottom", "left", "right"]}>
      <View style={styles.container}>
        {/* Header */}
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={exportState === "exporting" || queueActive ? "エクスポートをキャンセル" : "閉じる"}
            disabled={(exportState === "exporting" && (saving || cancelling)) || (queueActive && queueCancelling)}
            hitSlop={10}
            onPress={() => {
              if (exportState === "exporting") requestCancel();
              else if (queueActive) requestQueueCancel();
              else router.back();
            }}
            style={({ pressed }) => [
              styles.headerBtn,
              (pressed || (exportState === "exporting" && (saving || cancelling))) && { opacity: 0.5 },
            ]}
          >
            <IconSymbol name="xmark" size={22} color={colors.foreground} />
          </Pressable>
          <Text style={[styles.headerTitle, { color: colors.foreground }]}>エクスポート</Text>
          <View style={{ width: 30 }} />
        </View>

        {exportState === "settings" && (
          <ScrollView
            style={styles.content}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            automaticallyAdjustKeyboardInsets
          >
            {/* Project Summary */}
            <View style={[styles.summaryCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
              <Text style={[styles.summaryTitle, { color: colors.foreground }]}>{project.title}</Text>
              <View style={styles.summaryRow}>
                <Text style={[styles.summaryLabel, { color: colors.muted }]}>長さ</Text>
                <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                  {formatTime(project.trimEnd - project.trimStart)}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={[styles.summaryLabel, { color: colors.muted }]}>トラック数</Text>
                <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                  {project.tracks.length}
                </Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={[styles.summaryLabel, { color: colors.muted }]}>クリップ数</Text>
                <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                  {project.tracks.reduce((sum, t) => sum + t.clips.length, 0)}
                </Text>
              </View>
              {project.filter && (
                <View style={styles.summaryRow}>
                  <Text style={[styles.summaryLabel, { color: colors.muted }]}>フィルター</Text>
                  <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                    {project.filter.name}
                  </Text>
                </View>
              )}
              {project.textOverlays.length > 0 && (
                <View style={styles.summaryRow}>
                  <Text style={[styles.summaryLabel, { color: colors.muted }]}>テキスト</Text>
                  <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                    {project.textOverlays.length}個
                  </Text>
                </View>
              )}
              <View style={styles.summaryRow}>
                <Text style={[styles.summaryLabel, { color: colors.muted }]}>速度</Text>
                <Text style={[styles.summaryValue, { color: colors.foreground }]}>
                  {project.speed}x
                </Text>
              </View>
            </View>

            {/* Quality Selection */}
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>画質</Text>
            {QUALITY_OPTIONS.map((opt) => {
              const size = resolveOutputSize(project.aspectRatio, opt.key);
              const select = () => {
                setQuality(opt.key);
                if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              };
              return (
                <Pressable
                  key={opt.key}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: quality === opt.key, selected: quality === opt.key }}
                  aria-checked={quality === opt.key}
                  onPress={select}
                  {...webSpaceKeyProps(select)}
                  style={({ pressed }) => [
                    styles.optionRow,
                    {
                      borderColor: quality === opt.key ? colors.primary : colors.border,
                      backgroundColor: quality === opt.key ? `${colors.primary}15` : "transparent",
                    },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <View style={styles.optionInfo}>
                    <Text
                      style={{
                        color: quality === opt.key ? colors.primary : colors.foreground,
                        fontWeight: "600",
                        fontSize: 16,
                      }}
                    >
                      {opt.label}
                    </Text>
                    <Text style={{ color: colors.muted, fontSize: 13 }}>
                      {`${size.width}×${size.height} · ${opt.desc}`}
                    </Text>
                  </View>
                  {quality === opt.key && (
                    <IconSymbol name="checkmark" size={20} color={colors.primary} />
                  )}
                </Pressable>
              );
            })}

            {/* Resolution Selection */}
            <Text style={[styles.sectionTitle, { color: colors.foreground, marginTop: 12 }]}>解像度</Text>
            <View accessibilityRole="radiogroup" accessibilityLabel="解像度">
              {[
                { custom: false, label: "画質に合わせる", desc: "選択中の画質のサイズ" },
                { custom: true, label: "カスタム", desc: "幅を指定 · 縦横比はそのまま" },
              ].map((opt) => {
                const checked = useCustomSize === opt.custom;
                const select = () => {
                  setUseCustomSize(opt.custom);
                  if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                };
                return (
                  <Pressable
                    key={opt.label}
                    accessibilityRole="radio"
                    accessibilityState={{ checked, selected: checked }}
                    aria-checked={checked}
                    onPress={select}
                    {...webSpaceKeyProps(select)}
                    style={({ pressed }) => [
                      styles.optionRow,
                      {
                        borderColor: checked ? colors.primary : colors.border,
                        backgroundColor: checked ? `${colors.primary}15` : "transparent",
                      },
                      pressed && { opacity: 0.7 },
                    ]}
                  >
                    <View style={styles.optionInfo}>
                      <Text
                        style={{
                          color: checked ? colors.primary : colors.foreground,
                          fontWeight: "600",
                          fontSize: 16,
                        }}
                      >
                        {opt.label}
                      </Text>
                      <Text style={{ color: colors.muted, fontSize: 13 }}>{opt.desc}</Text>
                    </View>
                    {checked && <IconSymbol name="checkmark" size={20} color={colors.primary} />}
                  </Pressable>
                );
              })}
            </View>
            {customSize && (
              <View style={styles.customSize}>
                <Text style={[styles.summaryLabel, { color: colors.foreground }]}>幅（ピクセル）</Text>
                <TextInput
                  accessibilityLabel="カスタム解像度の幅（ピクセル）"
                  accessibilityHint={customError ?? undefined}
                  {...(Platform.OS === "web"
                    ? { "aria-invalid": customError !== null, "aria-describedby": customStatusId }
                    : {})}
                  value={customWidthText}
                  onChangeText={setCustomWidthText}
                  inputMode="numeric"
                  returnKeyType="done"
                  autoCorrect={false}
                  placeholder="例: 960"
                  placeholderTextColor={colors.muted}
                  style={[
                    styles.customWidthInput,
                    { color: colors.foreground, borderColor: customError ? colors.error : colors.border },
                  ]}
                />
                {/* Stays mounted so that screen readers announce each change. */}
                <Text
                  nativeID={customStatusId}
                  accessibilityLiveRegion="polite"
                  style={[styles.summaryLabel, { color: customError ? colors.error : colors.muted }]}
                >
                  {customSize.issue === null
                    ? `出力サイズ: ${customSize.width}×${customSize.height}`
                    : customError}
                </Text>
              </View>
            )}

            {/* FPS Selection */}
            <Text style={[styles.sectionTitle, { color: colors.foreground, marginTop: 20 }]}>フレームレート</Text>
            <View style={styles.chipRow}>
              {FPS_OPTIONS.map((opt) => (
                <Pressable
                  key={opt.key}
                  onPress={() => {
                    setFps(opt.key);
                    if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  }}
                  style={({ pressed }) => [
                    styles.chip,
                    {
                      borderColor: fps === opt.key ? colors.primary : colors.border,
                      backgroundColor: fps === opt.key ? `${colors.primary}15` : "transparent",
                    },
                    pressed && { opacity: 0.7 },
                  ]}
                >
                  <Text
                    style={{
                      color: fps === opt.key ? colors.primary : colors.foreground,
                      fontWeight: fps === opt.key ? "600" : "400",
                      fontSize: 13,
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              ))}
            </View>

            {/* Codec Selection */}
            <Text style={[styles.sectionTitle, { color: colors.foreground, marginTop: 20 }]}>コーデック</Text>
            {CODEC_OPTIONS.map((opt) => (
              <Pressable
                key={opt.key}
                onPress={() => {
                  setCodec(opt.key);
                  if (Platform.OS !== "web") Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                }}
                style={({ pressed }) => [
                  styles.optionRow,
                  {
                    borderColor: codec === opt.key ? colors.primary : colors.border,
                    backgroundColor: codec === opt.key ? `${colors.primary}15` : "transparent",
                  },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <View style={styles.optionInfo}>
                  <Text
                    style={{
                      color: codec === opt.key ? colors.primary : colors.foreground,
                      fontWeight: "600",
                      fontSize: 16,
                    }}
                  >
                    {opt.label}
                  </Text>
                  <Text style={{ color: colors.muted, fontSize: 13 }}>{opt.desc}</Text>
                </View>
                {codec === opt.key && (
                  <IconSymbol name="checkmark" size={20} color={colors.primary} />
                )}
              </Pressable>
            ))}

            {presets && (
              <CustomExportPresetsSection
                presets={presets}
                currentSettings={currentSettings}
                disabled={queueActive || interchangeBusy !== null || presetBusy}
                onApplyPreset={applyPreset}
                onSavePreset={savePreset}
                onDeletePreset={id => persistPresets(deleteCustomExportPreset(presets, id))}
              />
            )}

            {/* Export Button */}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: Platform.OS === "web" || customError !== null || queueActive }}
              disabled={Platform.OS === "web" || customError !== null || queueActive}
              onPress={() => void startExport()}
              style={({ pressed }) => [
                styles.exportButton,
                { backgroundColor: colors.primary },
                (Platform.OS === "web" || customError !== null || queueActive) && { opacity: 0.5 },
                pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
              ]}
            >
              <IconSymbol name="square.and.arrow.up" size={20} color="#FFFFFF" />
              <Text style={styles.exportButtonText}>エクスポート開始</Text>
            </Pressable>

            <ExportQueueSection
              jobs={queueJobs}
              running={queueActive}
              cancelling={queueCancelling}
              disabled={Platform.OS === "web"}
              onTogglePreset={handleTogglePreset}
              onStart={() => void startQueue(queueJobs)}
              onCancel={requestQueueCancel}
              onRetryFailed={handleRetryQueue}
              onShare={(job) => void handleShareJob(job)}
            />

            <View style={styles.interchangeSection}>
              <Text accessibilityRole="header" style={[styles.sectionTitle, { color: colors.foreground }]}>
                編集ソフト連携・字幕・音声書き出し
              </Text>
              {INTERCHANGE_OPTIONS.map(({ format, label, description }) => {
                const busy = interchangeBusy === format;
                const wavUnavailable = format === "wav" && Platform.OS !== "web";
                const subtitle = wavUnavailable ? "Web 版でご利用いただけます" : description;
                const disabled = wavUnavailable || interchangeBusy !== null || (format !== "wav" && format !== "srt" && customError !== null);
                return (
                  <Pressable
                    key={format}
                    accessibilityRole="button"
                    accessibilityLabel={label}
                    accessibilityHint={subtitle}
                    accessibilityState={{ disabled, busy }}
                    disabled={disabled}
                    onPress={() => void startInterchange(format)}
                    style={({ pressed, focused, hovered }: { pressed: boolean; focused?: boolean; hovered?: boolean }) => [
                      styles.optionRow,
                      styles.interchangeButton,
                      {
                        backgroundColor: interchangeBusy !== null ? colors.background : colors.surface,
                        borderColor: pressed || focused || hovered ? colors.foreground : `${colors.foreground}66`,
                        opacity: disabled && !busy ? 0.5 : 1,
                      },
                    ]}
                  >
                    <View style={styles.optionInfo}>
                      <Text style={[styles.interchangeLabel, { color: colors.foreground }]}>{label}</Text>
                      <Text style={[styles.interchangeDescription, { color: colors.foreground }]}>{subtitle}</Text>
                    </View>
                    {busy
                      ? <ActivityIndicator color={colors.foreground} />
                      : <IconSymbol name="square.and.arrow.up" size={20} color={colors.foreground} />}
                  </Pressable>
                );
              })}
              <Text
                role={Platform.OS === "web" ? "status" : undefined}
                accessibilityLiveRegion="polite"
                aria-live={Platform.OS === "web" ? "polite" : undefined}
                style={[styles.interchangeStatus, { color: interchangeStatus?.error ? colors.error : colors.foreground }]}
              >
                {interchangeStatus?.text}
              </Text>
            </View>

            <View style={{ height: 40 }} />
          </ScrollView>
        )}

        {exportState === "exporting" && (
          <View style={styles.center}>
            <ActivityIndicator size="large" color={colors.primary} />
            <Text style={[styles.exportingTitle, { color: colors.foreground }]}>
              エクスポート中...
            </Text>
            <View style={[styles.progressBar, { backgroundColor: colors.border }]}>
              <Animated.View
                style={[styles.progressFill, { backgroundColor: colors.primary }, progressStyle]}
              />
            </View>
            <Text accessibilityLiveRegion="polite" style={[styles.progressMessage, { color: colors.muted }]}>
              {progressMessage}
            </Text>
            <Pressable
              accessibilityRole="button"
              disabled={saving || cancelling}
              onPress={requestCancel}
              style={({ pressed }) => [
                styles.cancelBtn,
                (saving || cancelling) && { opacity: 0.5 },
                { borderColor: colors.border },
                pressed && { opacity: 0.7 },
              ]}
            >
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>キャンセル</Text>
            </Pressable>
          </View>
        )}

        {exportState === "unsupported" && (
          <View accessibilityRole="alert" accessibilityViewIsModal style={styles.center}>
            <Text accessibilityRole="header" style={[styles.completeTitle, { color: colors.foreground }]}>
              一部の効果は書き出せません
            </Text>
            <Text style={[styles.completeHint, { color: colors.muted }]}>
              次の効果は書き出しに反映されません: {featureList(unsupported)}
              {reverseReason === "limit" || reverseReason === "source" ? "\n" + REVERSE_REASON_NOTES[reverseReason] : null}
            </Text>
            <View style={styles.dialogActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="除外して書き出す"
                onPress={() => void startExport({ omit: unsupported })}
                style={({ pressed }) => [
                  styles.dialogButton,
                  { backgroundColor: colors.primary },
                  pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
                ]}
              >
                <Text style={styles.actionBtnText}>除外して書き出す</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="キャンセル"
                onPress={() => setExportState("settings")}
                style={({ pressed }) => [
                  styles.dialogButton,
                  { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={[styles.actionBtnText, { color: colors.foreground }]}>キャンセル</Text>
              </Pressable>
            </View>
          </View>
        )}

        {exportState === "complete" && (
          <View style={styles.center}>
            <View style={[styles.successIcon, { backgroundColor: `${colors.success}20` }]}>
              <IconSymbol name="checkmark" size={48} color={colors.success} />
            </View>
            <Text style={[styles.completeTitle, { color: colors.foreground }]}>
              エクスポート完了！
            </Text>
            <Text style={[styles.completeHint, { color: colors.muted }]}>
              カメラロールに保存されました
            </Text>

            {/* SNS Share buttons */}
            <Text style={{ color: colors.muted, fontSize: 13, fontWeight: "600", alignSelf: "flex-start", marginBottom: 8, width: "100%" }}>
              SNSに共有
            </Text>
            <View style={styles.snsRow}>
              {[
                { label: "TikTok", icon: "play.rectangle.fill", color: "#000000" },
                { label: "Instagram", icon: "camera.fill", color: "#E1306C" },
                { label: "YouTube", icon: "play.rectangle.fill", color: "#FF0000" },
                { label: "その他", icon: "square.and.arrow.up", color: colors.primary },
              ].map((sns) => (
                <Pressable
                  key={sns.label}
                  onPress={handleShare}
                  style={({ pressed }) => [
                    styles.snsBtn,
                    { backgroundColor: sns.color },
                    pressed && { opacity: 0.8, transform: [{ scale: 0.95 }] },
                  ]}
                >
                  <IconSymbol name={sns.icon as any} size={18} color="#FFFFFF" />
                  <Text style={{ color: "#FFFFFF", fontSize: 11, fontWeight: "600", marginTop: 2 }}>{sns.label}</Text>
                </Pressable>
              ))}
            </View>

            <View style={styles.completeActions}>
              <Pressable
                onPress={handleDone}
                style={({ pressed }) => [
                  styles.actionBtn,
                  { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={[styles.actionBtnText, { color: colors.foreground }]}>完了</Text>
              </Pressable>
            </View>
          </View>
        )}

        {exportState === "error" && exportError && (
          <ScrollView contentContainerStyle={[styles.center, styles.errorContent]}>
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[styles.successIcon, { backgroundColor: `${colors.error}20` }]}
            >
              <IconSymbol name="xmark" size={48} color={colors.error} />
            </View>
            <View
              accessible
              accessibilityRole="alert"
              accessibilityLiveRegion={Platform.OS === "android" ? "assertive" : undefined}
              style={styles.errorBlock}
            >
              <Text style={[styles.completeTitle, styles.errorTitle, { color: colors.foreground }]}>
                {exportError.title}
              </Text>
              <Text style={[styles.errorMessage, { color: colors.foreground }]}>
                {exportError.message}
              </Text>
              {exportError.recoveryHint && (
                <View style={[styles.recoveryCard, { backgroundColor: colors.surface, borderColor: colors.border }]}>
                  <Text style={[styles.recoveryText, { color: colors.foreground }]}>
                    {exportError.recoveryHint}
                  </Text>
                </View>
              )}
            </View>
            <View style={[styles.completeActions, styles.errorBlock]}>
              {exportError.canRetry && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityHint="書き出し設定に戻ります"
                  onPress={handleRetry}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    { backgroundColor: colors.foreground },
                    pressed && { opacity: 0.85 },
                  ]}
                >
                  <IconSymbol name="arrow.clockwise" size={20} color={colors.background} />
                  <Text style={[styles.actionBtnText, { color: colors.background }]}>再試行</Text>
                </Pressable>
              )}
              <Pressable
                accessibilityRole="button"
                onPress={() => router.back()}
                style={({ pressed }) => [
                  styles.actionBtn,
                  { backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border },
                  pressed && { opacity: 0.7 },
                ]}
              >
                <Text style={[styles.actionBtnText, { color: colors.foreground }]}>編集に戻る</Text>
              </Pressable>
            </View>
          </ScrollView>
        )}
      </View>
    </ScreenContainer>
  );
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 0.5,
  },
  headerBtn: {
    padding: 4,
  },
  headerTitle: {
    fontSize: 17,
    fontWeight: "600",
  },
  content: {
    flex: 1,
    padding: 20,
  },
  summaryCard: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 16,
    marginBottom: 24,
  },
  summaryTitle: {
    fontSize: 18,
    fontWeight: "700",
    marginBottom: 12,
  },
  summaryRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    paddingVertical: 6,
  },
  summaryLabel: {
    fontSize: 14,
  },
  summaryValue: {
    fontSize: 14,
    fontWeight: "600",
  },
  sectionTitle: {
    fontSize: 16,
    fontWeight: "700",
    marginBottom: 10,
  },
  optionRow: {
    minHeight: 48,
    flexDirection: "row",
    alignItems: "center",
    padding: 14,
    borderRadius: 12,
    borderWidth: 1.5,
    marginBottom: 8,
  },
  optionInfo: {
    flex: 1,
  },
  interchangeSection: {
    marginTop: 28,
  },
  interchangeButton: {
    gap: 12,
  },
  interchangeLabel: {
    fontSize: 16,
    fontWeight: "600",
  },
  interchangeDescription: {
    fontSize: 13,
    marginTop: 4,
  },
  interchangeStatus: {
    fontSize: 14,
  },
  customSize: {
    gap: 8,
    marginBottom: 8,
  },
  customWidthInput: {
    minHeight: 48,
    paddingHorizontal: 14,
    borderRadius: 12,
    borderWidth: 1.5,
    fontSize: 16,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: 8,
  },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1.5,
  },
  exportButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 16,
    borderRadius: 14,
    marginTop: 24,
  },
  exportButtonText: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "700",
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 40,
  },
  exportingTitle: {
    fontSize: 20,
    fontWeight: "700",
    marginTop: 20,
    marginBottom: 20,
  },
  progressBar: {
    width: "100%",
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 3,
  },
  progressMessage: {
    fontSize: 14,
    marginTop: 12,
  },
  cancelBtn: {
    marginTop: 24,
    paddingHorizontal: 24,
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  successIcon: {
    width: 96,
    height: 96,
    borderRadius: 48,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 20,
  },
  completeTitle: {
    fontSize: 24,
    fontWeight: "800",
  },
  completeHint: {
    fontSize: 15,
    marginTop: 8,
    marginBottom: 32,
    textAlign: "center",
  },
  errorContent: {
    flex: 0,
    flexGrow: 1,
    padding: 24,
  },
  errorBlock: {
    width: "100%",
    maxWidth: 440,
  },
  errorTitle: {
    textAlign: "center",
  },
  errorMessage: {
    fontSize: 15,
    lineHeight: 23,
    marginTop: 8,
    marginBottom: 20,
    textAlign: "center",
  },
  recoveryCard: {
    padding: 14,
    borderWidth: 1,
    borderRadius: 12,
    marginBottom: 20,
  },
  recoveryText: {
    fontSize: 14,
    lineHeight: 21,
  },
  completeActions: {
    flexDirection: "row",
    gap: 12,
    width: "100%",
  },
  dialogActions: {
    width: "100%",
    gap: 12,
  },
  dialogButton: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 52,
    paddingHorizontal: 16,
    borderRadius: 12,
  },
  actionBtn: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: 14,
    borderRadius: 12,
  },
  actionBtnText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "700",
  },
  snsRow: {
    flexDirection: "row",
    gap: 10,
    width: "100%",
    marginBottom: 16,
  },
  snsBtn: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    borderRadius: 12,
    gap: 2,
  },
});
