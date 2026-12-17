import { memo } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";

import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import {
  SNS_EXPORT_PRESETS,
  computeQueueProgress,
  summarizeQueue,
  type ExportPreset,
  type ExportQueueJob,
  type ExportQueueJobStatus,
} from "@/lib/export-queue";
import { resolveOutputSize } from "@/lib/render-plan/size";

export interface ExportQueueSectionProps {
  jobs: readonly ExportQueueJob[];
  /** The queue is exporting right now. */
  running: boolean;
  cancelling: boolean;
  /** Single export or another export is busy, or the screen cannot export at all. */
  disabled: boolean;
  onTogglePreset(presetId: string): void;
  onStart(): void;
  onCancel(): void;
  onRetryFailed(): void;
  onShare(job: ExportQueueJob): void;
}

// White text on each of these background colors stays above 4.5:1.
const STATUS_CHIPS: Record<ExportQueueJobStatus, { label: string; background: string }> = {
  pending: { label: "待機中", background: "#475569" },
  running: { label: "書き出し中", background: "#1D4ED8" },
  completed: { label: "完了", background: "#15803D" },
  failed: { label: "失敗", background: "#B91C1C" },
  cancelled: { label: "中止", background: "#A16207" },
};

const TAB_NUMS = { fontVariant: ["tabular-nums" as const] };

function presetSpec({ aspectRatio, settings }: ExportPreset) {
  const size = resolveOutputSize(aspectRatio, settings.quality);
  const codec = settings.codec === "h265" ? "H.265" : "H.264";
  return `${size.width}×${size.height} · ${settings.fps}fps · ${codec}`;
}

function percent(value: number): number {
  return Math.round(Math.min(1, Math.max(0, value)) * 100);
}

function ExportQueueSectionImpl({
  jobs,
  running,
  cancelling,
  disabled,
  onTogglePreset,
  onStart,
  onCancel,
  onRetryFailed,
  onShare,
}: ExportQueueSectionProps) {
  const colors = useColors();
  const summary = summarizeQueue(jobs);
  const overall = percent(computeQueueProgress(jobs));
  const selectionLocked = running || disabled;
  const canStart = !disabled && !running && summary.canStart;
  const canRetry = !disabled && !running && summary.canRetry;
  const jobById = new Map(jobs.map((job) => [job.id, job]));

  const startLabel = summary.pending > 0 ? `${summary.pending}本をまとめて書き出す` : "書き出すプリセットを選択";

  return (
    <View style={[styles.section, { borderColor: colors.border }]}>
      <Text accessibilityRole="header" style={[styles.title, { color: colors.foreground }]}>
        SNS 一括書き出し
      </Text>
      <Text style={[styles.lead, { color: colors.foreground }]}>
        複数のプリセットを選んで、順番に自動で書き出します。
      </Text>

      <View accessibilityRole="list" accessibilityLabel="書き出しプリセット">
        {SNS_EXPORT_PRESETS.map((preset) => {
          const job = jobById.get(preset.id);
          const selected = job !== undefined;
          const chip = job ? STATUS_CHIPS[job.status] : undefined;
          const rowLocked = selectionLocked || job?.status === "running";
          const showBar = job !== undefined && (job.status === "running" || job.status === "completed");
          const detail = job?.status === "failed" ? job.errorMessage : job?.message;
          const select = () => onTogglePreset(preset.id);
          return (
            <View
              key={preset.id}
              style={[
                styles.card,
                {
                  borderColor: selected ? colors.primary : colors.border,
                  backgroundColor: selected ? `${colors.primary}12` : "transparent",
                },
              ]}
            >
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel={`${preset.label}、${presetSpec(preset)}`}
                accessibilityHint={preset.platforms}
                accessibilityState={{ checked: selected, disabled: rowLocked }}
                aria-checked={selected}
                disabled={rowLocked}
                onPress={select}
                {...(Platform.OS === "web"
                  ? {
                      onKeyDown: (event: { key: string; preventDefault(): void; repeat?: boolean }) => {
                        if (event.key !== " ") return;
                        event.preventDefault();
                        if (!event.repeat) select();
                      },
                    }
                  : {})}
                style={({ pressed }) => [styles.row, rowLocked && !running && { opacity: 0.5 }, pressed && { opacity: 0.7 }]}
              >
                <View
                  style={[
                    styles.checkbox,
                    {
                      borderColor: selected ? colors.primary : colors.foreground,
                      backgroundColor: selected ? colors.primary : "transparent",
                    },
                  ]}
                >
                  {selected && <IconSymbol name="checkmark" size={16} color="#FFFFFF" />}
                </View>
                <View style={styles.rowInfo}>
                  <Text style={[styles.rowTitle, { color: colors.foreground }]} numberOfLines={2}>
                    {preset.label}
                  </Text>
                  <Text style={[styles.rowSpec, TAB_NUMS, { color: colors.foreground }]} numberOfLines={1}>
                    {presetSpec(preset)}
                  </Text>
                </View>
                {chip && (
                  <View style={[styles.chip, { backgroundColor: chip.background }]}>
                    <Text style={styles.chipText}>{chip.label}</Text>
                  </View>
                )}
              </Pressable>

              {job && (showBar || detail) && (
                <View style={styles.rowFooter}>
                  {showBar && (
                    <View style={styles.barRow}>
                      <View
                        accessibilityRole="progressbar"
                        accessibilityLabel={`${preset.label}の進捗`}
                        accessibilityValue={{ min: 0, max: 100, now: percent(job.progress) }}
                        style={[styles.bar, { backgroundColor: colors.border }]}
                      >
                        <View
                          style={[
                            styles.barFill,
                            { width: `${percent(job.progress)}%`, backgroundColor: chip?.background ?? colors.primary },
                          ]}
                        />
                      </View>
                      <Text style={[styles.percent, TAB_NUMS, { color: colors.foreground }]}>
                        {percent(job.progress)}%
                      </Text>
                    </View>
                  )}
                  {detail ? (
                    <Text
                      accessibilityLiveRegion={job.status === "failed" ? "assertive" : "polite"}
                      style={[styles.detail, { color: job.status === "failed" ? colors.error : colors.foreground }]}
                    >
                      {detail}
                    </Text>
                  ) : null}
                  {job.status === "completed" && job.outputUri && (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${preset.label}を共有`}
                      onPress={() => onShare(job)}
                      style={({ pressed }) => [
                        styles.shareButton,
                        { borderColor: colors.foreground },
                        pressed && { opacity: 0.7 },
                      ]}
                    >
                      <IconSymbol name="square.and.arrow.up" size={18} color={colors.foreground} />
                      <Text style={[styles.shareText, { color: colors.foreground }]}>共有</Text>
                    </Pressable>
                  )}
                </View>
              )}
            </View>
          );
        })}
      </View>

      {jobs.length > 0 && (running || summary.completed + summary.failed + summary.cancelled > 0) && (
        <View style={styles.overall}>
          <View
            accessibilityRole="progressbar"
            accessibilityLabel="全体の進捗"
            accessibilityValue={{ min: 0, max: 100, now: overall }}
            style={[styles.bar, { backgroundColor: colors.border }]}
          >
            <View style={[styles.barFill, { width: `${overall}%`, backgroundColor: colors.primary }]} />
          </View>
          <Text
            accessibilityLiveRegion="polite"
            style={[styles.summaryText, TAB_NUMS, { color: colors.foreground }]}
          >
            {`${summary.completed}/${summary.total} 完了`}
            {summary.failed > 0 ? ` · 失敗 ${summary.failed}` : ""}
            {summary.cancelled > 0 ? ` · 中止 ${summary.cancelled}` : ""}
            {` · ${overall}%`}
          </Text>
        </View>
      )}

      {running ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="一括書き出しをキャンセル"
          accessibilityState={{ disabled: cancelling, busy: cancelling }}
          disabled={cancelling}
          onPress={onCancel}
          style={({ pressed }) => [
            styles.button,
            { borderWidth: 1.5, borderColor: colors.foreground, backgroundColor: colors.surface },
            cancelling && { opacity: 0.5 },
            pressed && { opacity: 0.7 },
          ]}
        >
          <Text style={[styles.buttonText, { color: colors.foreground }]}>
            {cancelling ? "キャンセル中…" : "キャンセル"}
          </Text>
        </Pressable>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={startLabel}
            accessibilityState={{ disabled: !canStart }}
            disabled={!canStart}
            onPress={onStart}
            style={({ pressed }) => [
              styles.button,
              { backgroundColor: colors.primary },
              !canStart && { opacity: 0.5 },
              pressed && { transform: [{ scale: 0.97 }], opacity: 0.9 },
            ]}
          >
            <IconSymbol name="square.and.arrow.up" size={20} color="#FFFFFF" />
            <Text style={[styles.buttonText, { color: "#FFFFFF" }]}>{startLabel}</Text>
          </Pressable>
          {summary.canRetry && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="失敗・中止したプリセットだけやり直す"
              accessibilityState={{ disabled: !canRetry }}
              disabled={!canRetry}
              onPress={onRetryFailed}
              style={({ pressed }) => [
                styles.button,
                { borderWidth: 1.5, borderColor: colors.foreground, backgroundColor: colors.surface },
                !canRetry && { opacity: 0.5 },
                pressed && { opacity: 0.7 },
              ]}
            >
              <IconSymbol name="arrow.clockwise" size={20} color={colors.foreground} />
              <Text style={[styles.buttonText, { color: colors.foreground }]}>失敗分だけやり直す</Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  );
}

export const ExportQueueSection = memo(ExportQueueSectionImpl);

const styles = StyleSheet.create({
  section: {
    marginTop: 28,
    gap: 10,
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
  },
  lead: {
    fontSize: 13,
    lineHeight: 19,
    marginBottom: 2,
  },
  card: {
    borderWidth: 1.5,
    borderRadius: 12,
    marginBottom: 8,
    overflow: "hidden",
  },
  row: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  checkbox: {
    width: 26,
    height: 26,
    borderRadius: 7,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
  rowInfo: {
    flex: 1,
    minWidth: 0,
  },
  rowTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  rowSpec: {
    fontSize: 12,
    marginTop: 2,
  },
  chip: {
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "700",
  },
  rowFooter: {
    gap: 8,
    paddingHorizontal: 12,
    paddingBottom: 12,
  },
  barRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  bar: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  barFill: {
    height: "100%",
    borderRadius: 3,
  },
  percent: {
    minWidth: 40,
    textAlign: "right",
    fontSize: 13,
    fontWeight: "600",
  },
  detail: {
    fontSize: 13,
    lineHeight: 19,
  },
  shareButton: {
    minWidth: 44,
    minHeight: 44,
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 16,
    borderRadius: 10,
    borderWidth: 1.5,
  },
  shareText: {
    fontSize: 14,
    fontWeight: "600",
  },
  overall: {
    gap: 6,
  },
  summaryText: {
    fontSize: 13,
    fontWeight: "600",
  },
  button: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 16,
    borderRadius: 12,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: "700",
  },
});
