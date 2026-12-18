import type { VideoProject } from "./editor-context";
import { collectProjectMediaRefs } from "./media-relink";
import { validProxySource } from "./proxy-math";
import type { ProxyConfig, ProxyState } from "./proxy-media";
import {
  isProxyEntryCurrent,
  type ProxyBatchProgress,
  type ProxyBatchResult,
} from "./proxy-transcode-service";

export function findMissingProxySourceUris(
  projects: readonly VideoProject[],
  entries: ProxyState["entries"],
  config: ProxyConfig,
) {
  const missing = new Set<string>();
  for (const project of projects)
    for (const { kind, uri } of collectProjectMediaRefs(project)) {
      if (
        kind === "video" &&
        validProxySource(uri) &&
        (!entries[uri] || !isProxyEntryCurrent(entries[uri], config))
      )
        missing.add(uri);
    }
  return [...missing];
}
const unsupported = "この環境ではプロキシを生成できません。";
export function proxyGenerateButtonState({
  enabled,
  supported,
  missingCount,
  generating,
  busy,
}: {
  enabled: boolean;
  supported: boolean;
  missingCount: number;
  generating: boolean;
  busy: boolean;
}) {
  return {
    label: "未作成のプロキシを生成（" + missingCount + " 件）",
    disabled: !enabled || !supported || !missingCount || generating || busy,
    note: !supported
      ? unsupported
      : !enabled
        ? "プロキシ編集をオンにすると生成できます。"
        : undefined,
  };
}
export function proxyBatchStatusText(p: ProxyBatchProgress | ProxyBatchResult) {
  if (!("outcome" in p))
    return `プロキシを生成中… ${p.completed}/${p.total} 件（${Math.floor(p.overallFraction * 100)}%）`;
  switch (p.outcome) {
    case "unsupported":
      return unsupported;
    case "output-unwritable":
      return "プロキシを保存できませんでした。空き容量を確認してください。";
    case "cancelled":
      return `プロキシの生成をキャンセルしました（${p.created} 件生成済み）。`;
    case "interrupted":
      return `プロキシの生成が中断されました（${p.created} 件生成済み）。`;
    default:
      return p.created || p.failed
        ? `プロキシを ${p.created} 件生成しました。` +
            (p.failed ? `失敗 ${p.failed} 件。` : "")
        : "生成が必要なプロキシはありません。";
  }
}
export function shouldAutoGenerate(p: {
  focused: boolean;
  appActive: boolean;
  enabled: boolean;
  supported: boolean;
}) {
  return p.focused && p.appActive && p.enabled && p.supported;
}
export function nextPreviewProxies(
  applied: ProxyState | null,
  latest: ProxyState | null,
  isPlaying: boolean,
) {
  if (isPlaying || applied === latest) return applied;
  if (!applied || !latest) return latest;
  const a = applied.config,
    b = latest.config;
  if (
    a.enabled !== b.enabled ||
    a.quality !== b.quality ||
    a.maxResolution !== b.maxResolution ||
    Object.keys(applied.entries).length !== Object.keys(latest.entries).length
  )
    return latest;
  for (const [uri, x] of Object.entries(applied.entries)) {
    const y = latest.entries[uri];
    if (
      !y ||
      x.sourceUri !== y.sourceUri ||
      x.proxyUri !== y.proxyUri ||
      x.width !== y.width ||
      x.height !== y.height ||
      x.createdAt !== y.createdAt ||
      x.sizeBytes !== y.sizeBytes
    )
      return latest;
  }
  return applied;
}
