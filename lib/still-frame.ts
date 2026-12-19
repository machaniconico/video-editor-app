import type { TimelineTrack } from "./editor-context";
import { EDITOR_FPS } from "./editor-timing";
import { downloadExportBlob } from "./export-interchange";
import { cleanInterchangeText } from "./interchange-timeline";
import { clipEndTime, sanitizeClipTiming, sanitizeSourceTime, timelineToSourceTime } from "./timeline-seek";

export function buildStillFrameFilename(projectTitle: string, timeSec: number, ext: "png" | "jpg" = "png") {
  const safe = cleanInterchangeText(projectTitle).normalize("NFC")
    .replace(/[<>:"/\\|?*\u2028\u2029]/g, "").replace(/^[.\s]+/, "");
  const title = [...safe].slice(0, 40).join("").trimEnd() || "frame";
  const frames = Math.floor(sanitizeSourceTime(timeSec) * EDITOR_FPS + 1e-6);
  const seconds = Math.floor(frames / EDITOR_FPS);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${title}_${pad(Math.floor(seconds / 60))}m${pad(seconds % 60)}s${pad(frames % EDITOR_FPS)}f.${ext}`;
}

type Source = { uri: string; timeMs: number };

export function resolveStillFrameFallbackSource(
  tracks: TimelineTrack[], currentTime: number, projectVideoUri: string,
): Source | null {
  const time = sanitizeSourceTime(currentTime);
  // timelineToSourceTime also selects nearest edges in gaps. Only pass covering clips.
  const clips = tracks.flatMap(track => track.type === "video" && !track.isHidden ? track.clips : [])
    .filter(c => c.sourceUri?.trim() && sanitizeClipTiming(c).timelineOffset <= time && time < clipEndTime(c));
  const { clip, sourceTime } = timelineToSourceTime(clips, time);
  const uri = clip?.sourceUri || projectVideoUri;
  return uri?.trim() ? { uri, timeMs: Math.round(sourceTime * 1000) } : null;
}

interface Params {
  projectTitle: string;
  currentTime: number;
  pausedImageUri?: string | null;
  fallbackSource?: Source | null;
}

type Result =
  | { ok: true; assetUri: string; filename: string; usedRenderedFrame: boolean; albumFailed?: boolean }
  | { ok: false; reason: "no-source" | "permission" | "unsupported" | "error"; message: string };

interface NativeDeps {
  requestPermission(): Promise<boolean>;
  getThumbnailAsync(uri: string, options: { time: number; quality: number }): Promise<{ uri: string }>;
  newCacheUri(filename: string): string;
  copyFile(from: string, to: string): Promise<void>;
  deleteFile(uri: string): Promise<void>;
  saveToLibrary(uri: string): Promise<{ assetUri: string; albumFailed?: boolean }>;
}

async function nativeDeps(os: string): Promise<NativeDeps> {
  const { Directory, File, Paths } = await import("expo-file-system");
  const library = await import("expo-media-library");
  const directory = new Directory(Paths.cache, `still-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return {
    requestPermission: async () => (await library.requestPermissionsAsync(os !== "ios")).granted,
    getThumbnailAsync: async (uri, options) => (await import("expo-video-thumbnails")).getThumbnailAsync(uri, options),
    newCacheUri(filename) {
      directory.create();
      return new File(directory, filename).uri;
    },
    async copyFile(from, to) { new File(from).copy(new File(to)); },
    async deleteFile(uri) {
      const file = new File(uri);
      if (file.exists) file.delete();
      if (directory.exists && !directory.list().length) directory.delete();
    },
    async saveToLibrary(uri) {
      const asset = await library.createAssetAsync(uri);
      let albumFailed = false;
      try {
        const album = await library.getAlbumAsync("VideoEdit Pro");
        if (album) albumFailed = !(await library.addAssetsToAlbumAsync([asset], album, false));
        else await library.createAlbumAsync("VideoEdit Pro", asset, false);
      } catch {
        albumFailed = true; // The asset is already saved.
      }
      const info = await library.getAssetInfoAsync(asset).catch(() => null);
      return { assetUri: info?.localUri || info?.uri || asset.uri, albumFailed };
    },
  };
}

// Expo's web thumbnail module always throws. Decode at the source's original resolution.
async function webFrame(source: Source): Promise<string> {
  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.muted = true;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(reject, 15000);
      video.onerror = reject;
      video.onloadedmetadata = () => { video.currentTime = source.timeMs / 1000; };
      video.onseeked = () => resolve();
      video.src = source.uri;
      video.load();
    });
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const context = canvas.getContext("2d");
    if (!context || !canvas.width || !canvas.height) throw new Error("No video frame");
    context.drawImage(video, 0, 0);
    return canvas.toDataURL("image/png");
  } finally {
    clearTimeout(timeout);
    video.onloadedmetadata = video.onseeked = video.onerror = null;
    video.removeAttribute("src");
    video.load();
  }
}

export async function captureStillFrameToLibrary(
  { projectTitle, currentTime, pausedImageUri, fallbackSource }: Params,
  deps?: NativeDeps | { platform: "web" },
): Promise<Result> {
  const rendered = pausedImageUri?.trim();
  const source = fallbackSource?.uri.trim() ? fallbackSource : null;
  if (!rendered && !source) return { ok: false, reason: "no-source", message: "保存する動画がありません。" };
  const cleanup: string[] = [];
  let native: NativeDeps | undefined;
  try {
    const os = deps ? ("platform" in deps ? deps.platform : "native") : (await import("react-native")).Platform.OS;
    const filename = buildStillFrameFilename(projectTitle, currentTime, rendered || os === "web" ? "png" : "jpg");
    if (os === "web") {
      if (typeof document === "undefined" || !document.body || !("download" in document.createElement("a"))
        || typeof Blob !== "function" || typeof globalThis.URL?.createObjectURL !== "function") {
        return { ok: false, reason: "unsupported", message: "このブラウザでは静止画をダウンロードできません。" };
      }
      const assetUri = rendered || await webFrame(source!);
      const response = await fetch(assetUri);
      if (!response.ok) throw new Error("Image unavailable");
      downloadExportBlob(filename, await response.blob(), "image/png");
      return { ok: true, assetUri, filename, usedRenderedFrame: !!rendered };
    }
    native = deps && !("platform" in deps) ? deps : await nativeDeps(os);
    if (!await native.requestPermission()) {
      return { ok: false, reason: "permission", message: "端末の設定で写真へのアクセスを許可してください。" };
    }
    const image = rendered || (await native.getThumbnailAsync(source!.uri, { time: source!.timeMs, quality: 1 })).uri;
    if (!rendered && image !== source?.uri) cleanup.push(image);
    const copy = native.newCacheUri(filename);
    if (copy === image || copy === source?.uri) throw new Error("Unsafe destination");
    cleanup.push(copy);
    await native.copyFile(image, copy);
    return { ok: true, ...await native.saveToLibrary(copy), filename, usedRenderedFrame: !!rendered };
  } catch {
    return { ok: false, reason: "error", message: "静止画を保存できませんでした。動画を読み込めるか、空き容量があるか確認してください。" };
  } finally {
    for (const uri of cleanup) {
      try { await native?.deleteFile(uri); } catch { /* Preserve the save result. */ }
    }
  }
}
