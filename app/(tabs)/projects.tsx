import { useEffect, useCallback, useState } from "react";
import {
  Text,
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
  const { state, dispatch, loadProjects, removeProject, upsertProject } = useEditor();
  const [storageOpen, setStorageOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    loadProjects();
  }, [loadProjects]);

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

  const deleteProject = useCallback(
    (project: VideoProject) => {
      const doDelete = () => {
        dispatch({ type: "DELETE_PROJECT", payload: project.id });
        void removeProject(project.id);
        if (Platform.OS !== "web") {
          Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        }
      };

      if (Platform.OS === "web") {
        if (confirm(`「${project.title}」を削除しますか？`)) {
          doDelete();
        }
      } else {
        Alert.alert("プロジェクト削除", `「${project.title}」を削除しますか？`, [
          { text: "キャンセル", style: "cancel" },
          { text: "削除", style: "destructive", onPress: doDelete },
        ]);
      }
    },
    [dispatch, removeProject]
  );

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
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };

  const formatDuration = (seconds: number) => {
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  };

  const renderProject = ({ item }: { item: VideoProject }) => (
    <Pressable
      onPress={() => openProject(item)}
      style={({ pressed }) => [
        styles.card,
        { backgroundColor: colors.surface, borderColor: colors.border },
        pressed && { opacity: 0.7 },
      ]}
    >
      <View style={[styles.cardThumb, { backgroundColor: colors.border }]}>
        {item.thumbnailUri ? (
          <Image source={{ uri: item.thumbnailUri }} style={styles.cardThumbImg} contentFit="cover" />
        ) : (
          <IconSymbol name="film" size={28} color={colors.muted} />
        )}
        <View style={styles.durationBadge}>
          <Text style={styles.durationText}>{formatDuration(item.duration)}</Text>
        </View>
      </View>
      <View style={styles.cardBody}>
        <Text style={[styles.cardTitle, { color: colors.foreground }]} numberOfLines={1}>
          {item.title}
        </Text>
        <Text style={[styles.cardDate, { color: colors.muted }]}>{formatDate(item.createdAt)}</Text>
      </View>
      <Pressable
        onPress={() => void backupProject(item)}
        accessibilityRole="button"
        accessibilityLabel={`「${item.title}」のバックアップを書き出す`}
        hitSlop={4}
        style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.5 }]}
      >
        <IconSymbol name="square.and.arrow.up" size={20} color={colors.primary} />
      </Pressable>
      <Pressable
        onPress={() => deleteProject(item)}
        accessibilityRole="button"
        accessibilityLabel={`「${item.title}」を削除`}
        style={({ pressed }) => [styles.iconBtn, pressed && { opacity: 0.5 }]}
      >
        <IconSymbol name="trash.fill" size={18} color={colors.error} />
      </Pressable>
    </Pressable>
  );

  return (
    <ScreenContainer containerClassName="bg-background">
      <View style={styles.container}>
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
              disabled={state.isLoading || restoring}
              accessibilityRole="button"
              accessibilityState={{ disabled: state.isLoading || restoring }}
              style={({ pressed }) => [
                styles.restoreBtn,
                { borderColor: colors.border, backgroundColor: colors.surface },
                (pressed || state.isLoading || restoring) && { opacity: 0.5 },
              ]}
            >
              <IconSymbol name="archivebox.fill" size={18} color={colors.primary} />
              <Text style={[styles.restoreText, { color: colors.foreground }]}>ストレージ</Text>
            </Pressable>
            <Pressable
              onPress={() => void restoreFromJson()}
              disabled={restoring}
              accessibilityRole="button"
              accessibilityLabel="バックアップ JSON からプロジェクトを復元"
              accessibilityState={{ disabled: restoring, busy: restoring }}
              style={({ pressed }) => [
                styles.restoreBtn,
                { borderColor: colors.border, backgroundColor: colors.surface },
                pressed && { opacity: 0.6 },
                restoring && { opacity: 0.5 },
              ]}
            >
              <IconSymbol name="square.and.arrow.down" size={18} color={colors.primary} />
              <Text style={[styles.restoreText, { color: colors.foreground }]}>JSON復元</Text>
            </Pressable>
          </View>
          {storageOpen && <MediaStorageModal onClose={() => setStorageOpen(false)} />}
        </View>

        {state.projects.length === 0 ? (
          <View style={styles.emptyState}>
            <IconSymbol name="folder.fill" size={48} color={colors.muted} />
            <Text style={[styles.emptyText, { color: colors.muted }]}>
              プロジェクトがありません
            </Text>
            <Text style={[styles.emptySubtext, { color: colors.muted }]}>
              ホーム画面から新しいプロジェクトを作成してください
            </Text>
          </View>
        ) : (
          <FlatList
            data={state.projects}
            renderItem={renderProject}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            showsVerticalScrollIndicator={false}
          />
        )}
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
  card: {
    flexDirection: "row",
    alignItems: "center",
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginBottom: 10,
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
    width: 44,
    height: 44,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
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
    fontSize: 17,
    fontWeight: "600",
  },
  emptySubtext: {
    fontSize: 14,
    textAlign: "center",
  },
});
