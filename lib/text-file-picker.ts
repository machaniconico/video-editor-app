export function byteLength(text: string): number {
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
  let bytes = 0;
  for (const char of text) {
    const point = char.codePointAt(0)!;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const isNativeRuntime = () =>
  process.env.EXPO_OS === "ios" || process.env.EXPO_OS === "android" || globalThis.navigator?.product === "ReactNative";

export async function pickTextFile(accept: string, maxBytes: number, tooLarge: Error): Promise<string | null> {
  if (isNativeRuntime()) {
    const DocumentPicker = await import("expo-document-picker");
    const result = await DocumentPicker.getDocumentAsync({ type: "*/*", copyToCacheDirectory: true, multiple: false });
    const asset = result.canceled ? null : result.assets?.[0];
    if (!asset) return null;
    if (typeof asset.size === "number" && asset.size > maxBytes) throw tooLarge;
    const { File } = await import("expo-file-system");
    const file = new File(asset.uri);
    if (file.size > maxBytes) throw tooLarge;
    return file.text();
  }
  if (typeof document === "undefined") return null;
  return new Promise<string | null>((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.style.display = "none";
    const cleanup = () => input.remove();
    input.addEventListener("cancel", () => {
      cleanup();
      resolve(null);
    });
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      cleanup();
      if (!file) return resolve(null);
      if (file.size > maxBytes) return reject(tooLarge);
      file.text().then(resolve, reject);
    });
    document.body.appendChild(input);
    input.click();
  });
}
