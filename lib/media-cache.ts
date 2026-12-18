import type { VideoProject } from "./editor-context";
import { collectProjectMediaRefs } from "./media-relink";

export const CACHE_CATEGORIES = [
  "paused-frames",
  "video-scopes",
  "exports",
  "proxies",
  "other",
] as const;
export type CacheCategory = (typeof CACHE_CATEGORIES)[number];
export interface CacheFsAdapter {
  rootUri: string;
  list(): Promise<readonly { name: string; sizeBytes: number }[]>;
  remove(uri: string): Promise<void>;
}
interface Usage {
  fileCount: number;
  totalBytes: number;
}
export interface MediaCacheReport extends Usage {
  supported: boolean;
  categories: Record<CacheCategory, Usage>;
}
export interface MediaCacheClearResult {
  deletedCount: number;
  freedBytes: number;
  failedCount: number;
  protectedCount: number;
  deletedUris: string[];
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  let index = 0;
  while (bytes >= 1024 && index < 3) {
    bytes /= 1024;
    index++;
  }
  return `${index ? Number(bytes.toFixed(1)) : Math.floor(bytes)} ${["B", "KB", "MB", "GB"][index]}`;
}

export function classifyCacheEntry(relativePath: string): CacheCategory {
  if (relativePath.includes("..")) return "other";
  if (/^preview_frame_\d+\.png$/.test(relativePath)) return "paused-frames";
  if (/^scope_frame_\d+\.png$/.test(relativePath)) return "video-scopes";
  if (/^export_\d+(\.partial)?\.mp4$/.test(relativePath)) return "exports";
  if (/^(proxy_|proxies\/)[^/\\]+\.(mp4|mov|webm)$/i.test(relativePath))
    return "proxies";
  return "other";
}

export function collectProtectedMediaUris(
  projects: readonly VideoProject[],
): Set<string> {
  const uris = new Set<string>();
  for (const project of projects) {
    for (const ref of collectProjectMediaRefs(project)) uris.add(ref.uri);
    if (project.thumbnailUri) uris.add(project.thumbnailUri);
    for (const slot of project.frameSlots ?? [])
      if (slot?.thumbnailUri) uris.add(slot.thumbnailUri);
  }
  return uris;
}

// Compare file URLs, decoded paths and common local aliases conservatively.
export function cacheUriKey(uri: string) {
  let path = uri.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    /* literal percent in a local path */
  }
  return path
    .replace(/^file:\/\/(localhost)?/i, "")
    .replace(/\/+/g, "/")
    .replace(/^\/private\/var\//, "/var/")
    .normalize("NFC");
}

async function nativeAdapter(): Promise<CacheFsAdapter | undefined> {
  try {
    const { Platform } = await import("react-native");
    if (Platform.OS === "web") return;
    const { Paths, File } = await import("expo-file-system");
    const root = Paths.cache;
    return {
      rootUri: root.uri,
      async list() {
        return root
          .list()
          .filter(
            (item): item is InstanceType<typeof File> => item instanceof File,
          )
          .map((file) => ({ name: file.name, sizeBytes: file.size }));
      },
      async remove(uri) {
        new File(uri).delete();
      },
    };
  } catch {
    return undefined;
  }
}

// Only direct children. Never pass a directory, caller URI or path from storage to delete().
async function enumerate(adapter?: CacheFsAdapter) {
  const fs = adapter ?? (await nativeAdapter());
  if (!fs || !fs.rootUri || /[?#\\]|\.\.|%2e|%25/i.test(fs.rootUri)) return;
  const root = fs.rootUri.replace(/\/+$/, "") + "/";
  try {
    const files = (await fs.list()).flatMap(({ name, sizeBytes }) => {
      if (
        !name ||
        name === "." ||
        name.includes("..") ||
        /[\\/:%?#\x00-\x1f]/.test(name)
      )
        return [];
      return [
        {
          uri: root + encodeURIComponent(name),
          category: classifyCacheEntry(name),
          bytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
        },
      ];
    });
    return { fs, files };
  } catch {
    return undefined;
  }
}

export async function scanMediaCache(
  fs?: CacheFsAdapter,
): Promise<MediaCacheReport> {
  const scan = await enumerate(fs);
  const categories = Object.fromEntries(
    CACHE_CATEGORIES.map((key) => [key, { fileCount: 0, totalBytes: 0 }]),
  ) as Record<CacheCategory, Usage>;
  const report = { supported: !!scan, fileCount: 0, totalBytes: 0, categories };
  for (const { category, bytes } of scan?.files ?? []) {
    report.fileCount++;
    report.totalBytes += bytes;
    categories[category].fileCount++;
    categories[category].totalBytes += bytes;
  }
  return report;
}

export async function clearMediaCache(
  options: {
    categories?: readonly CacheCategory[];
    protectedUris?: ReadonlySet<string>;
    onlyUris?: ReadonlySet<string>;
  } = {},
  fs?: CacheFsAdapter,
): Promise<MediaCacheClearResult> {
  const scan = await enumerate(fs);
  const result: MediaCacheClearResult = {
    deletedCount: 0,
    freedBytes: 0,
    failedCount: scan ? 0 : 1,
    protectedCount: 0,
    deletedUris: [],
  };
  if (!scan) return result;
  const protectedKeys = new Set(
    Array.from(options.protectedUris ?? [], (uri) =>
      cacheUriKey(uri).toLowerCase(),
    ),
  );
  const targets =
    options.onlyUris && new Set(Array.from(options.onlyUris, cacheUriKey));
  for (const { uri, category, bytes } of scan.files) {
    if (options.categories && !options.categories.includes(category)) continue;
    const key = cacheUriKey(uri);
    if (targets && !targets.has(key)) continue;
    if (protectedKeys.has(key.toLowerCase())) {
      result.protectedCount++;
      continue;
    }
    try {
      await scan.fs.remove(uri);
      result.deletedUris.push(uri);
      result.deletedCount++;
      result.freedBytes += bytes;
    } catch {
      result.failedCount++;
    }
  }
  return result;
}
