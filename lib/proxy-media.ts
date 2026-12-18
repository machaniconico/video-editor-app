import AsyncStorage from "@react-native-async-storage/async-storage";
import type { VideoProject } from "./editor-context";
import { collectProjectMediaRefs } from "./media-relink";

export type ProxyConfig = {
  enabled: boolean;
  maxResolution: 480 | 720;
  quality: "fast" | "balanced";
};
export type ProxyEntry = {
  sourceUri: string;
  proxyUri: string;
  createdAt: string;
  width?: number;
  height?: number;
  sizeBytes: number;
};
export interface ProxyState {
  config: ProxyConfig;
  entries: Record<string, ProxyEntry>;
}
export interface ProxySummary {
  videoCount: number;
  proxiedCount: number;
  orphanCount: number;
  totalBytes: number;
}
const KEY = "video_editor_proxy_state_v1";
export function normalizeProxyConfig(raw: unknown): ProxyConfig {
  const config = raw as Partial<ProxyConfig> | null;
  return {
    enabled: config?.enabled === true,
    maxResolution: config?.maxResolution === 480 ? 480 : 720,
    quality: config?.quality === "fast" ? "fast" : "balanced",
  };
}

function validUri(uri: unknown): uri is string {
  if (
    typeof uri !== "string" ||
    !uri.trim() ||
    uri !== uri.trim() ||
    /[\x00-\x1f\\]/.test(uri)
  )
    return false;
  if (
    /^[a-z][\w+.-]*:/i.test(uri) &&
    !/^(file|https?|blob|content|ph):.+/i.test(uri)
  )
    return false;
  try {
    return !decodeURIComponent(uri.split(/[?#]/)[0]).includes("..");
  } catch {
    return false;
  }
}
function validEntry(key: string, value: unknown): value is ProxyEntry {
  const entry = value as ProxyEntry | null;
  return (
    !!key.trim() &&
    entry?.sourceUri === key &&
    validUri(entry.proxyUri) &&
    entry.proxyUri !== key &&
    typeof entry.createdAt === "string" &&
    Number.isFinite(Date.parse(entry.createdAt)) &&
    Number.isSafeInteger(entry.sizeBytes) &&
    entry.sizeBytes >= 0 &&
    [entry.width, entry.height].every(
      (n) => n === undefined || (Number.isSafeInteger(n) && n > 0),
    )
  );
}
async function read(): Promise<ProxyState> {
  const json = await AsyncStorage.getItem(KEY);
  let raw: Partial<ProxyState> = {};
  try {
    raw = JSON.parse(json ?? "{}") ?? {};
  } catch {
    /* recover from a damaged local record */
  }
  const entries = Object.fromEntries(
    Object.entries(raw.entries ?? {}).filter(([key, value]) =>
      validEntry(key, value),
    ),
  );
  return { config: normalizeProxyConfig(raw.config), entries };
}

let writes = Promise.resolve();
export async function loadProxyState() {
  await writes;
  return read();
}
function update(change: (state: ProxyState) => void) {
  const pending = writes.then(async () => {
    const state = await read();
    change(state);
    await AsyncStorage.setItem(KEY, JSON.stringify(state));
  });
  writes = pending.catch(() => undefined);
  return pending;
}
export function saveProxyConfig(config: ProxyConfig) {
  return update((state) => {
    state.config = normalizeProxyConfig(config);
  });
}
export async function registerProxyEntry(entry: ProxyEntry) {
  if (!validEntry(entry.sourceUri, entry))
    throw new Error("プロキシの情報が不正です");
  return update((state) => {
    state.entries = { ...state.entries, [entry.sourceUri]: entry };
  });
}
export function removeProxyEntries(sourceUris: readonly string[]) {
  return update((state) => {
    for (const uri of sourceUris) delete state.entries[uri];
  });
}

// Preview only. Never persist this substitution in a project or feed it to export.
export function resolvePlaybackUri(
  sourceUri: string,
  config: ProxyConfig,
  entries: Record<string, ProxyEntry>,
): string {
  const entry = entries[sourceUri];
  return config.enabled === true &&
    entry?.sourceUri === sourceUri &&
    validUri(entry.proxyUri)
    ? entry.proxyUri
    : sourceUri;
}
function videoSources(projects: readonly VideoProject[]) {
  const videos = new Set<string>();
  for (const project of projects)
    for (const ref of collectProjectMediaRefs(project))
      if (ref.kind === "video") videos.add(ref.uri);
  return videos;
}
export function findOrphanProxySourceUris(
  projects: readonly VideoProject[],
  entries: Record<string, ProxyEntry>,
) {
  const videos = videoSources(projects);
  return Object.keys(entries).filter((uri) => !videos.has(uri));
}
export function buildProxySummary(
  projects: readonly VideoProject[],
  entries: Record<string, ProxyEntry>,
): ProxySummary {
  const videos = videoSources(projects);
  const summary = {
    videoCount: videos.size,
    proxiedCount: 0,
    orphanCount: 0,
    totalBytes: 0,
  };
  for (const [uri, entry] of Object.entries(entries)) {
    if (!validEntry(uri, entry)) continue;
    if (videos.has(uri)) summary.proxiedCount++;
    else summary.orphanCount++;
    summary.totalBytes += entry.sizeBytes;
  }
  return summary;
}
