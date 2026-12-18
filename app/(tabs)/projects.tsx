import { useEffect, useCallback, useMemo, useRef, useState } from "react";
import {
  Text,
  TextInput,
  View,
  FlatList,
  Pressable,
  StyleSheet,
  Alert,
  Platform,
} from "react-native";
import { Image } from "expo-image";
import { useRouter } from "expo-router";
import * as Haptics from "expo-haptics";

import { MediaStorageModal } from "@/components/editor/media-storage-modal";
import { ScreenContainer } from "@/components/screen-container";
import { IconSymbol } from "@/components/ui/icon-symbol";
import { useColors } from "@/hooks/use-colors";
import { useEditor, type VideoProject } from "@/lib/editor-context";
import { exportProjectBackupFile, parseProjectBackup, pickProjectBackupJson } from "@/lib/project-backup";
import { projectStore } from "@/lib/autosave";
import {
  buildDuplicatedProject, filterAndSortProjects, loadPinnedProjectIds,
  savePinnedProjectIds, togglePinnedProjectId, type ProjectSortKey,
} from "@/lib/projects-hub";

const sortOptions = [
  ["updatedDesc", "更新順"], ["createdDesc", "作成順"], ["titleAsc", "タイトル"], ["durationDesc", "尺"],
] as const;

function notify(title: string, message: string) {
  if (Platform.OS === "web") {
    alert(`${title}\n${message}`);
  } else {
    Alert.alert(title, message);
  }
}

export default function ProjectsScreen() {
  const colors = useColors();
  const router = useRouter();
  const { state, dispatch, loadProjects, upsertProject } = useEditor();
  const [storageOpen, setStorageOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const [query, setQuery] = useState("");
  const [sortBy, setSortBy] = useState<ProjectSortKey>("updatedDesc");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [pins, setPins] = useState<Set<string> | undefined>();
  const [pinError, setPinError] = useState<"read" | "cleanup" | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const disabled = busy || restoring || state.isLoading;
  const pinDisabled = disabled || !pins || !!pinError;

  const visible = useMemo(() => filterAndSortProjects(state.projects, {
    query, sortBy, pinnedOnly, pinnedIds: pins,
  }), [state.projects, query, sortBy, pinnedOnly, pins]);

  // Guard repeated taps synchronously, including the interval before React renders.
  const runAction = useCallback(async (action: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    try {
      await action();
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }, []);

  const readPins = useCallback(() => runAction(async () => {
    try {
      setPins(await loadPinnedProjectIds());
      setPinError(null);
    } catch {
      setPinError("read");
    }
  }), [runAction]);

  useEffect(() => {
    void loadProjects();
    void readPins();
  }, [loadProjects, readPins]);

  const togglePin = (id: string) => runAction(async () => {
    if (!pins || pinError) return;
    const next = togglePinnedProjectId(pins, id);
    try {
      await savePinnedProjectIds(next);
      setPins(next);
    } catch {
      notify("ピン留めを変更できませんでした", "もう一度お試しください。");
    }
  });

  const saveAfterDelete = async (next: Set<string>) => {
    try {
      await savePinnedProjectIds(next);
      setPinError(null);
    } catch {
      setPinError("cleanup");
    }
  };

  const duplicate = (project: VideoProject) => runAction(async () => {
    try {
      const copy = buildDuplicatedProject(project, new Set(state.projects.map((p) => p.id)), new Date().toISOString());
      await projectStore.insertConfirmed(copy);
      dispatch({ type: "ADD_PROJECT", payload: copy });
      notify("複製しました", `「${copy.title}」を保存しました。`);
    } catch {
      notify("複製できませんでした", "端末の空き容量を確認し、もう一度お試しください。");
    }
  });

  const openProject = useCallback(
    (project: VideoProject) => {
      if (Platform.OS !== "web") {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      }
      dispatch({ type: "SET_CURRENT_PROJECT", payload: project });
      router.push("/editor" as any);
    },
    [dispatch, router]
  );

  const deleteProject = (project: VideoProject) => {
    if (!pins || pinError) return;
    const doDelete = () => runAction(async () => {
      try {
        await projectStore.removeConfirmed(project.id);
      } catch {
        notify("削除できませんでした", "もう一度お試しください。");
        return;
      }
      dispatch({ type: "DELETE_PROJECT", payload: project.id });
      // A failed list load can leave an incomplete list. Only prune confirmed deletions.
      if (pins.has(project.id)) {
        const next = new Set(pins);
        next.delete(project.id);
        setPins(next);
        await saveAfterDelete(next);
      }
      if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    });
    const message = `「${project.title}」を削除しますか？`;
    if (Platform.OS === "web") {
      if (confirm(message)) void doDelete();
    } else {
      Alert.alert("プロジェクト削除", message, [
        { text: "キャンセル", style: "cancel" },
        { text: "削除", style: "destructive", onPress: doDelete },
      ]);
    }
  };

  const backupProject = useCallback(async (project: VideoProject) => {
    try {
      const { filename } = await exportProjectBackupFile(project);
      if (Platform.OS === "web") notify("バックアップを保存しました", filename);
    } catch (e) {
      notify("バックアップに失敗しました", e instanceof Error ? e.message : "不明なエラーが発生しました。");
    }
  }, []);

  const restoreFromJson = useCallback(async () => {
    if (restoring) return;
    setRestoring(true);
    try {
      const raw = await pickProjectBackupJson();
      if (raw === null) return;
      const result = parseProjectBackup(raw, { existingIds: new Set(state.projects.map((p) => p.id)), forceNewId: true });
      if (!result.ok) {
        notify("復元できませんでした", result.error);
        return;
      }
      dispatch({ type: "ADD_PROJECT", payload: result.project });
      let message = `「${result.project.title}」を復元しました。`;
      try {
        await upsertProject(result.project);
      } catch {
        message += "\n端末への保存に失敗しました。エディターで開いて編集すると再保存されます。";
      }
      if (result.warnings.length > 0) message += `\n\n${result.warnings.join("\n")}`;
      if (Platform.OS !== "web") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      notify("復元しました", message);
    } catch (e) {
      notify("復元できませんでした", e instanceof Error ? e.message : "ファイルを読み込めませんでした。");
    } finally {
      setRestoring(false);
    }
  }, [restoring, state.projects, dispatch, upsertProject]);

  const formatDate = (dateStr: string) => {
    const d = new Date(dateStr);
    if (!Number.isFinite(d.getTime())) return "日付不明";
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };

  const formatDuration = (seconds: number) => {
    if (!Number.isFinite(seconds)) return "--:--";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  const renderProject = ({ item }: { item: VideoProject }) => {
    const duration = formatDuration(item.duration);
    const dateLabel = sortBy === "createdDesc" ? `作成 ${formatDate(item.createdAt)}` : `更新 ${formatDate(item.updatedAt)}`;
    const pinned = pins?.has(item.id) ?? false;
    const pinLabel = pinned ? "ピン解除" : "ピン留め";
    return (
      <View style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`「${item.title}」を開く、${dateLabel}、尺 ${duration}`}
          disabled={busy}
          onPress={() => openProject(item)}
          style={({ pressed }) => [styles.open, pressed && styles.dim]}
        >
          <View style={[styles.cardThumb, { backgroundColor: colors.border }]}>
            {item.thumbnailUri ? (
              <Image source={{ uri: item.thumbnailUri }} style={styles.cardThumbImg} contentFit="cover" />
            ) : (
              <IconSymbol name="film" size={28} color={colors.muted} />
            )}
            <View style={styles.durationBadge}>
              <Text style={styles.durationText}>{duration}</Text>
            </View>
          </View>
          <View style={styles.cardBody}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]} numberOfLines={2}>
              {item.title}
            </Text>
            <Text style={[styles.cardDate, { color: colors.muted }]}>
              {dateLabel}
            </Text>
          </View>
          <IconSymbol name="chevron.right" size={18} color={colors.muted} />
        </Pressable>
        <View style={[styles.toolbar, { borderColor: colors.border }]}>
          <Pressable
            onPress={() => void togglePin(item.id)}
            accessibilityRole="button"
            accessibilityLabel={`「${item.title}」を${pinLabel}`}
            accessibilityState={{ selected: pinned, disabled: pinDisabled }}
            aria-pressed={Platform.OS === "web" ? pinned : undefined}
            disabled={pinDisabled}
            style={({ pressed }) => [styles.tool, (pressed || pinDisabled) && styles.dim]}
          >
            {pinned && <IconSymbol name="checkmark" size={16} color={colors.primary} />}
            <Text style={[styles.label, { color: pinned ? colors.foreground : colors.muted }]}>{pinLabel}</Text>
          </Pressable>
          <Pressable
            onPress={() => void duplicate(item)}
            accessibilityRole="button"
            accessibilityLabel={`「${item.title}」を複製`}
            disabled={disabled}
            style={({ pressed }) => [styles.tool, (pressed || disabled) && styles.dim]}
          >
            <IconSymbol name="doc.on.doc" size={16} color={colors.muted} />
            <Text style={[styles.label, { color: colors.muted }]}>複製</Text>
          </Pressable>
          <Pressable
            onPress={() => void backupProject(item)}
            accessibilityRole="button"
            accessibilityLabel={`「${item.title}」のバックアップを書き出す`}
            style={({ pressed }) => [styles.iconBtn, pressed && styles.dim]}
          >
            <IconSymbol name="square.and.arrow.up" size={20} color={colors.muted} />
          </Pressable>
          <Pressable
            onPress={() => deleteProject(item)}
            accessibilityRole="button"
            accessibilityLabel={`「${item.title}」を削除`}
            disabled={pinDisabled}
            style={({ pressed }) => [styles.iconBtn, (pressed || pinDisabled) && styles.dim]}
          >
            <IconSymbol name="trash.fill" size={18} color={colors.error} />
          </Pressable>
        </View>
      </View>
    );
  };

  const header = (
    <>
      <View style={styles.header}>
        <View style={styles.headerTitle}>
          <Text style={[styles.title, { color: colors.foreground }]}>プロジェクト</Text>
          <Text style={[styles.subtitle, { color: colors.muted }]}>
            {state.projects.length} 件
          </Text>
        </View>
        <View style={styles.actions}>
          <Pressable
            onPress={() => setStorageOpen(true)}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityState={{ disabled }}
            style={({ pressed }) => [
              styles.restoreBtn,
              { borderColor: colors.border, backgroundColor: colors.surface },
              (pressed || disabled) && { opacity: 0.5 },
            ]}
          >
            <IconSymbol name="archivebox.fill" size={18} color={colors.primary} />
            <Text style={[styles.restoreText, { color: colors.foreground }]}>ストレージ</Text>
          </Pressable>
          <Pressable
            onPress={() => void restoreFromJson()}
            disabled={disabled}
            accessibilityRole="button"
            accessibilityLabel="バックアップ JSON からプロジェクトを復元"
            accessibilityState={{ disabled, busy: restoring }}
            style={({ pressed }) => [
              styles.restoreBtn,
              { borderColor: colors.border, backgroundColor: colors.surface },
              pressed && { opacity: 0.6 },
              disabled && styles.dim,
            ]}
          >
            <IconSymbol name="square.and.arrow.down" size={18} color={colors.primary} />
            <Text style={[styles.restoreText, { color: colors.foreground }]}>JSON復元</Text>
          </Pressable>
        </View>
      </View>

      {pinError && (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => pins ? void runAction(() => saveAfterDelete(pins)) : void readPins()}
          style={({ pressed }) => [styles.retry, (pressed || busy) && styles.dim]}
        >
          <Text style={{ color: colors.warning }}>
            {pinError === "read" ? "ピン留めを読み込めませんでした。" : "削除したプロジェクトのピン解除を保存できませんでした。"}
            再試行
          </Text>
        </Pressable>
      )}
      {state.projects.length > 0 && (
        <View style={styles.filters}>
          <View style={[styles.search, { backgroundColor: colors.surface, borderColor: colors.border }]}>
            <TextInput
              value={query}
              onChangeText={setQuery}
              accessibilityLabel="タイトルで検索"
              placeholder="タイトルで検索"
              placeholderTextColor={colors.muted}
              autoCapitalize="none"
              returnKeyType="search"
              style={[styles.input, { color: colors.foreground }]}
            />
            {!!query && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="検索をクリア"
                onPress={() => setQuery("")}
                style={({ pressed }) => [styles.iconBtn, pressed && styles.dim]}
              >
                <IconSymbol name="xmark" size={18} color={colors.foreground} />
              </Pressable>
            )}
          </View>
          <View style={styles.actions}>
            {sortOptions.map(([key, label]) => {
              const selected = key === sortBy;
              return (
                <Pressable
                  key={key}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  aria-pressed={Platform.OS === "web" ? selected : undefined}
                  onPress={() => setSortBy(key)}
                  style={({ pressed }) => [
                    styles.chip,
                    { borderColor: selected ? colors.primary : colors.border,
                      backgroundColor: selected ? colors.surface : colors.background },
                    pressed && styles.dim,
                  ]}
                >
                  <Text style={[styles.label, { color: selected ? colors.foreground : colors.muted }]}>{label}</Text>
                </Pressable>
              );
            })}
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: pinnedOnly }}
              aria-checked={Platform.OS === "web" ? pinnedOnly : undefined}
              accessibilityLabel="ピン留めのみ"
              onPress={() => setPinnedOnly((previous) => !previous)}
              style={({ pressed }) => [styles.pinFilter, pressed && styles.dim]}
            >
              <View style={[styles.check, { borderColor: pinnedOnly ? colors.primary : colors.muted }]}>
                {pinnedOnly && <IconSymbol name="checkmark" size={16} color={colors.foreground} />}
              </View>
              <Text style={[styles.label, { color: colors.foreground }]}>ピン留めのみ</Text>
            </Pressable>
          </View>
        </View>
      )}
    </>
  );

  return (
    <ScreenContainer containerClassName="bg-background">
      <View style={styles.container}>
        {storageOpen && <MediaStorageModal onClose={() => setStorageOpen(false)} />}
        <FlatList
          data={visible}
          renderItem={renderProject}
          keyExtractor={(item) => item.id}
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={header}
          ListEmptyComponent={state.projects.length > 0 ? (
            <View style={styles.emptyState}>
              <Text style={[styles.emptyText, { color: colors.foreground }]}>条件に合うプロジェクトがありません</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => { setQuery(""); setPinnedOnly(false); }}
                style={({ pressed }) => [styles.restoreBtn, { borderColor: colors.border }, pressed && styles.dim]}
              >
                <Text style={[styles.label, { color: colors.foreground }]}>絞り込みを解除</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.emptyState}>
              <IconSymbol name="folder.fill" size={48} color={colors.muted} />
              <Text style={[styles.emptyText, { color: colors.muted }]}>
                プロジェクトがありません
              </Text>
              <Text style={[styles.emptySubtext, { color: colors.muted }]}>
                ホーム画面から新しいプロジェクトを作成してください
              </Text>
            </View>
          )}
        />
      </View>
    </ScreenContainer>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: 20,
  },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  header: {
    flexWrap: "wrap",
    paddingTop: 8,
    paddingBottom: 20,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  headerTitle: {
    flexWrap: "wrap",
    flexDirection: "row",
    alignItems: "baseline",
    gap: 12,
  },
  restoreBtn: {
    minWidth: 44,
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 10,
    borderRadius: 22,
    borderWidth: 1,
  },
  restoreText: {
    fontSize: 14,
    fontWeight: "600",
  },
  title: {
    fontSize: 32,
    fontWeight: "800",
    letterSpacing: -0.5,
  },
  subtitle: {
    fontSize: 16,
  },
  dim: { opacity: 0.5 },
  retry: { minHeight: 48, justifyContent: "center", marginBottom: 8 },
  filters: { gap: 8, marginBottom: 12 },
  search: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 10 },
  input: { flex: 1, minWidth: 0, minHeight: 48, paddingHorizontal: 12, fontSize: 16 },
  chip: {
    minHeight: 44, minWidth: 44, paddingHorizontal: 8, borderRadius: 10, borderWidth: 1,
    alignItems: "center", justifyContent: "center",
  },
  label: { fontSize: 14, fontWeight: "600" },
  pinFilter: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 },
  check: { width: 18, height: 18, borderWidth: 1, borderRadius: 4 },
  card: { borderRadius: 12, borderWidth: 1, marginBottom: 12 },
  open: { flexDirection: "row", alignItems: "center", padding: 12 },
  toolbar: {
    flexDirection: "row", flexWrap: "wrap", alignItems: "center",
    paddingHorizontal: 4, borderTopWidth: StyleSheet.hairlineWidth,
  },
  tool: {
    flexDirection: "row", flexGrow: 1, minHeight: 48, minWidth: 48, gap: 4,
    alignItems: "center", justifyContent: "center", paddingHorizontal: 4,
  },
  cardThumb: {
    width: 80,
    height: 56,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  cardThumbImg: {
    width: 80,
    height: 56,
  },
  durationBadge: {
    position: "absolute",
    bottom: 4,
    right: 4,
    backgroundColor: "rgba(0,0,0,0.7)",
    borderRadius: 4,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  durationText: {
    color: "#FFFFFF",
    fontSize: 10,
    fontWeight: "600",
  },
  cardBody: {
    flex: 1,
    marginLeft: 12,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  cardDate: {
    fontSize: 13,
    marginTop: 2,
  },
  iconBtn: {
    width: 48,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    flexGrow: 1,
    paddingBottom: 20,
  },
  emptyState: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
    paddingBottom: 60,
  },
  emptyText: {
    textAlign: "center",
    fontSize: 17,
    fontWeight: "600",
  },
  emptySubtext: {
    fontSize: 14,
    textAlign: "center",
  },
});
