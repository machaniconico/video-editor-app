import { isNativeRuntime } from "./text-file-picker";
import type { VideoProject } from "./editor-context";
import { generateEdl } from "./export-edl";
import { generateFcpxml } from "./export-fcpxml";
import { cleanInterchangeText } from "./interchange-timeline";

export type InterchangeFormat = "fcpxml" | "edl";

/** An export failure whose message is safe to show to the user as-is. */
export class InterchangeExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InterchangeExportError";
  }
}

export function exportFilename(title: string, format: InterchangeFormat | "srt" | "vtt" | "wav" | "videoedit.json"): string {
  const safe = cleanInterchangeText(title).normalize("NFC").replace(/[<>:"/\\|?*\u2028\u2029]/g, "_")
    .trim().replace(/^[. ]+|[. ]+$/g, "");
  // Keep the filename under common file-system byte limits, including Unicode titles.
  const stem = [...safe].slice(0, 60).join("").replace(/[. ]+$/g, "");
  const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i;
  return `${reserved.test(stem) ? "_" : ""}${stem || "project"}.${format}`;
}

export function downloadExportBlob(filename: string, part: BlobPart, type: string): void {
  if (typeof document === "undefined" || !document.body || typeof Blob !== "function"
    || typeof globalThis.URL?.createObjectURL !== "function") return;
  const link = document.createElement("a");
  const url = URL.createObjectURL(new Blob([part], { type }));
  link.href = url;
  link.download = filename;
  try {
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    // Some browsers consume the URL after the click handler returns.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export async function exportInterchangeFile(
  project: VideoProject,
  format: InterchangeFormat,
  options?: { fps?: number; width?: number; height?: number },
): Promise<{ filename: string; content: string; uri?: string }> {
  const filename = exportFilename(project.title, format);
  const content = format === "fcpxml" ? generateFcpxml(project, options) : generateEdl(project, options);
  const result = { filename, content };
  const mimeType = format === "fcpxml" ? "application/xml" : "text/plain";
  const uri = await saveTextExport(filename, content, mimeType);
  return uri ? { ...result, uri } : result;
}

export async function saveTextExport(filename: string, content: string, mimeType: string): Promise<string | undefined> {
  if (isNativeRuntime()) {
    const [{ Directory, File, Paths }, Sharing] = await Promise.all([import("expo-file-system"), import("expo-sharing")]);
    // The cache file is only reachable through the share sheet, so fail before writing it.
    if (!(await Sharing.isAvailableAsync())) {
      throw new InterchangeExportError("この端末ではファイルの共有機能を利用できません。");
    }
    const directory = new Directory(Paths.cache, `interchange-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    directory.create();
    const file = new File(directory, filename);
    file.create();
    file.write(content);
    await Sharing.shareAsync(file.uri, { mimeType, dialogTitle: filename });
    return file.uri;
  }
  downloadExportBlob(filename, content, `${mimeType};charset=utf-8`);
}
