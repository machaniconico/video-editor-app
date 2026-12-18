import { useEffect, useRef, useState } from "react";
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { ScreenContainer } from "@/components/screen-container";
import { useColors } from "@/hooks/use-colors";
import { useEditor, type VideoProject } from "@/lib/editor-context";
import { projectStore } from "@/lib/autosave";
import {
  CACHE_CATEGORIES,
  cacheUriKey,
  clearMediaCache,
  collectProtectedMediaUris,
  formatBytes,
  scanMediaCache,
  type CacheCategory,
  type MediaCacheReport,
} from "@/lib/media-cache";
import {
  buildProxySummary,
  findOrphanProxySourceUris,
  loadProxyState,
  removeProxyEntries,
  saveProxyConfig,
  type ProxyConfig,
  type ProxyState,
} from "@/lib/proxy-media";

const labels: Record<CacheCategory, string> = {
  "paused-frames": "一時停止フレーム",
  "video-scopes": "映像スコープ",
  exports: "書き出し用ファイル",
  proxies: "プロキシ",
  other: "その他",
};

function confirmRemoval(title: string, detail: string) {
  if (Platform.OS === "web")
    return Promise.resolve(window.confirm(title + "\n" + detail));
  return new Promise<boolean>((resolve) =>
    Alert.alert(
      title,
      detail,
      [
        { text: "キャンセル", style: "cancel", onPress: () => resolve(false) },
        { text: "削除", style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    ),
  );
}

export function MediaStorageModal({ onClose }: { onClose: () => void }) {
  const colors = useColors();
  const { state } = useEditor();
  const latest = useRef(state);
  latest.current = state;
  const [report, setReport] = useState<MediaCacheReport>();
  const [proxy, setProxy] = useState<ProxyState>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const lock = useRef(false);
  const projects = [...state.projects, ...state.past, ...state.future];
  if (state.currentProject) projects.push(state.currentProject);
  const summary = proxy && buildProxySummary(projects, proxy.entries);
  const fg = { color: colors.foreground };
  const note = [styles.note, { color: colors.muted }];
  const row = [styles.row, { borderColor: colors.border }];

  async function refresh() {
    const [scan, data] = await Promise.all([
      scanMediaCache(),
      loadProxyState(),
    ]);
    setReport(scan);
    setProxy(data);
  }
  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      await task();
    } catch {
      setMessage("処理できませんでした。ストレージを再読み込みしてください。");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    void run(refresh);
  }, []);

  function save(config: ProxyConfig) {
    void run(async () => {
      await saveProxyConfig(config);
      setProxy((current) => current && { ...current, config });
    });
  }

  function clear(category?: CacheCategory | "orphans") {
    void run(async () => {
      const orphan = category === "orphans";
      const target = orphan
        ? "孤立プロキシ"
        : category
          ? labels[category]
          : "すべてのキャッシュ";
      const detail = orphan
        ? "未使用の登録と、対応するキャッシュ内のプロキシを削除します。"
        : "プロジェクトが参照中の素材は保護されます。削除は取り消せません。";
      if (!(await confirmRemoval(target + "を削除しますか？", detail))) return;
      // Fail closed when the durable project list cannot be verified.
      const stored: VideoProject[] | null = await projectStore.load();
      if (!stored) {
        setMessage("プロジェクトを確認できないため削除を中止しました。");
        return;
      }
      const { entries } = await loadProxyState();
      const current = latest.current;
      const all = [
        ...stored,
        ...current.projects,
        ...current.past,
        ...current.future,
      ];
      if (current.currentProject) all.push(current.currentProject);
      const protectedUris = collectProtectedMediaUris(all);
      const orphans = new Set(findOrphanProxySourceUris(all, entries));
      const onlyUris = new Set<string>();
      for (const [source, entry] of Object.entries(entries)) {
        protectedUris.add(source);
        if (orphan) {
          if (orphans.has(source)) onlyUris.add(entry.proxyUri);
          else protectedUris.add(entry.proxyUri);
        }
      }
      const result =
        orphan && !report?.supported
          ? null
          : await clearMediaCache({
              categories: orphan
                ? ["proxies"]
                : category
                  ? [category]
                  : undefined,
              protectedUris,
              onlyUris: orphan ? onlyUris : undefined,
            });
      const deleted = new Set(result?.deletedUris.map(cacheUriKey));
      const remove = Object.keys(entries).filter(
        (uri) =>
          deleted.has(cacheUriKey(entries[uri].proxyUri)) ||
          (orphan && !result?.failedCount && orphans.has(uri)),
      );
      if (remove.length) await removeProxyEntries(remove);
      await refresh();
      const status = result
        ? `${result.deletedCount} 件削除（${formatBytes(result.freedBytes)}）・保護 ${result.protectedCount} 件・失敗 ${result.failedCount} 件`
        : "";
      setMessage(
        orphan ? `登録を ${remove.length} 件整理しました。 ${status}` : status,
      );
    });
  }
  function action(
    text: string,
    onPress: () => void,
    disabled = false,
    label = text,
    selected?: boolean,
  ) {
    const inactive = disabled || busy;
    return (
      <Pressable
        accessibilityRole={selected === undefined ? "button" : "radio"}
        accessibilityLabel={label}
        aria-checked={selected}
        accessibilityState={{ disabled: inactive, checked: selected }}
        disabled={inactive}
        onPress={onPress}
        style={({ pressed }) => [
          styles.action,
          {
            backgroundColor: selected ? colors.foreground : colors.surface,
            borderColor: colors.border,
            opacity: inactive ? 0.5 : pressed ? 0.7 : 1,
          },
        ]}
      >
        <Text
          style={[
            styles.buttonText,
            { color: selected ? colors.background : colors.foreground },
          ]}
        >
          {text}
        </Text>
      </Pressable>
    );
  }

  return (
    <Modal visible onRequestClose={onClose}>
      <ScreenContainer
        edges={["top", "bottom", "left", "right"]}
        accessibilityViewIsModal
      >
        <View style={styles.body}>
          <View style={row}>
            <Text accessibilityRole="header" style={[styles.title, fg]}>
              ストレージ
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={onClose}
              style={styles.close}
            >
              <Text style={[styles.buttonText, fg]}>閉じる</Text>
            </Pressable>
          </View>
          {busy || message ? (
            <View style={styles.status}>
              <Text accessibilityLiveRegion="polite" style={fg}>
                {busy ? "処理中…" : message}
              </Text>
              {!busy && action("再読み込み", () => void run(refresh))}
            </View>
          ) : null}
          <ScrollView contentContainerStyle={styles.content}>
            {report && (
              <>
                <Text accessibilityRole="header" style={[styles.heading, fg]}>
                  メディアキャッシュ
                </Text>
                {report.supported ? (
                  <>
                    <Text style={[styles.title, fg]}>
                      {formatBytes(report.totalBytes)}{" "}
                      <Text style={styles.note}>
                        {report.fileCount} ファイル
                      </Text>
                    </Text>
                    <Text style={note}>
                      プロジェクトが参照中の素材は削除されません。
                    </Text>
                    {CACHE_CATEGORIES.map((key) => {
                      const usage = report.categories[key];
                      return (
                        <View key={key} style={row}>
                          <View style={styles.expand}>
                            <Text style={[styles.label, fg]}>
                              {labels[key]}
                            </Text>
                            <Text style={note}>
                              {formatBytes(usage.totalBytes)} ・{" "}
                              {usage.fileCount} 件
                            </Text>
                          </View>
                          {action(
                            "クリア",
                            () => clear(key),
                            !usage.fileCount,
                            labels[key] + "をクリア",
                          )}
                        </View>
                      );
                    })}
                    {action(
                      "キャッシュを一括クリア",
                      () => clear(),
                      !report.fileCount,
                    )}
                  </>
                ) : (
                  <Text style={note}>
                    この環境では端末のキャッシュを管理できません。
                  </Text>
                )}
              </>
            )}
            {proxy && summary && (
              <>
                <View style={[row, styles.section]}>
                  <Text
                    accessibilityRole="header"
                    style={[styles.heading, styles.expand, fg]}
                  >
                    プロキシ編集
                  </Text>
                  <Pressable
                    accessibilityRole="switch"
                    accessibilityLabel="プロキシ編集"
                    aria-checked={proxy.config.enabled}
                    accessibilityState={{
                      checked: proxy.config.enabled,
                      disabled: busy,
                    }}
                    style={styles.switch}
                    disabled={busy}
                    onPress={() =>
                      save({ ...proxy.config, enabled: !proxy.config.enabled })
                    }
                  >
                    <View
                      style={[
                        styles.track,
                        {
                          backgroundColor: proxy.config.enabled
                            ? colors.primary
                            : colors.border,
                          alignItems: proxy.config.enabled
                            ? "flex-end"
                            : "flex-start",
                        },
                      ]}
                    >
                      <View
                        style={[
                          styles.thumb,
                          { backgroundColor: colors.foreground },
                        ]}
                      />
                    </View>
                  </Pressable>
                </View>
                <Text style={note}>
                  登録済みの軽量動画をプレビューで使用します。書き出し時は常に元の高画質素材を使用します。
                </Text>
                <Text style={[styles.label, fg]}>プロキシの最大解像度</Text>
                <View
                  accessibilityRole="radiogroup"
                  accessibilityLabel="プロキシの最大解像度"
                  style={styles.choices}
                >
                  {([480, 720] as const).map((size) => (
                    <View key={size} style={styles.expand}>
                      {action(
                        size + "p",
                        () => save({ ...proxy.config, maxResolution: size }),
                        false,
                        size + "p",
                        proxy.config.maxResolution === size,
                      )}
                    </View>
                  ))}
                </View>
                <View style={row}>
                  <Text style={[styles.label, styles.expand, fg]}>
                    参照動画 {summary.videoCount} 件中 {summary.proxiedCount}{" "}
                    件が登録済み
                  </Text>
                  <Text style={fg}>{formatBytes(summary.totalBytes)}</Text>
                </View>
                {action(
                  `孤立プロキシを整理（${summary.orphanCount} 件）`,
                  () => clear("orphans"),
                  !summary.orphanCount,
                )}
              </>
            )}
          </ScrollView>
        </View>
      </ScreenContainer>
    </Modal>
  );
}
const styles = StyleSheet.create({
  body: {
    flex: 1,
    width: "100%",
    maxWidth: 620,
    alignSelf: "center",
    paddingHorizontal: 20,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  expand: { flex: 1 },
  title: {
    fontSize: 24,
    fontWeight: "800",
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  heading: { fontSize: 19, fontWeight: "700" },
  label: { fontSize: 15, fontWeight: "600" },
  note: { fontSize: 14, lineHeight: 21, fontVariant: ["tabular-nums"] },
  action: {
    minHeight: 46,
    minWidth: 46,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  buttonText: { fontSize: 15, fontWeight: "600" },
  close: {
    minWidth: 52,
    minHeight: 46,
    justifyContent: "center",
    alignItems: "center",
  },
  switch: { minHeight: 48, minWidth: 52, justifyContent: "center" },
  track: { width: 52, borderRadius: 15, padding: 3 },
  thumb: { width: 24, height: 24, borderRadius: 12 },
  choices: { flexDirection: "row", gap: 10 },
  content: { paddingVertical: 20, gap: 12 },
  section: { marginTop: 16 },
  status: { paddingVertical: 8, gap: 6 },
});
