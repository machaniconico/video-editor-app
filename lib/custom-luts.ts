import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  bakeCubeLutToU8RgbBase64,
  CubeLutError,
  decodeU8RgbBase64Bytes,
  decodeU8RgbBase64ToCubeLut,
  parseCubeLut,
} from "./engine/cube-lut";
import type { AsyncStorageLike } from "./storage/project-storage";

export type { AsyncStorageLike } from "./storage/project-storage";
export type StorageLike = AsyncStorageLike;
export const CUSTOM_LUTS_STORAGE_KEY = "video_editor_custom_luts";
export const MAX_CUSTOM_LUTS = 12;
export const CUSTOM_LUT_NAME_LIMIT = 60;

export type CustomLutEntry = {
  id: string;
  name: string;
  lutId: string;
  data: string;
  sourceSize: number;
  createdAt: string;
};

type CustomLutStore = { version: 1; luts: CustomLutEntry[] };

/** Filter ids of imported LUTs carry this prefix, so they never collide with built-in preset ids. */
const CUSTOM_LUT_ID_PREFIX = "lut-";

export function isCustomLutFilterId(id: unknown): boolean {
  return typeof id === "string" && id.startsWith(CUSTOM_LUT_ID_PREFIX);
}

const CUBE_ERROR_MESSAGES: Record<CubeLutError["code"], string> = {
  EMPTY: "内容が空です。.cube の中身を貼り付けるか、ファイルを選んでください。",
  UNSUPPORTED_1D: "1D LUT には対応していません。3D LUT（LUT_3D_SIZE）の .cube を使ってください。",
  INVALID_SIZE: "LUT_3D_SIZE がないか、対応範囲（2〜65）の外です。",
  INVALID_DOMAIN: "DOMAIN_MIN と DOMAIN_MAX の指定が正しくありません。",
  MALFORMED_LINE: "読み取れない行があります。データは1行につき R G B の3つの数値です。",
  ENTRY_COUNT_MISMATCH: "データの行数が LUT_3D_SIZE と一致しません。途中で切れていないか確認してください。",
  TOO_LARGE: "サイズが大きすぎます。16MB 以下の .cube を使ってください。",
};

export function cubeLutErrorMessage(error: unknown): string {
  return error instanceof CubeLutError
    ? CUBE_ERROR_MESSAGES[error.code]
    : "LUT を保存できませんでした。空き容量を確認して、もう一度お試しください。";
}

export function sanitizeCustomLutName(value: string): string {
  return Array.from(value.replace(/[\p{Cc}]/gu, " ").trim()).slice(0, CUSTOM_LUT_NAME_LIMIT).join("").trimEnd();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cleanId(value: unknown): string | undefined {
  return typeof value === "string" && /^[\w-]{1,100}$/u.test(value) ? value : undefined;
}

function cleanEntry(input: unknown): CustomLutEntry | undefined {
  const value = asRecord(input);
  if (!value || !isCustomLutFilterId(value.id)) return undefined;
  const id = cleanId(value.id);
  const name = typeof value.name === "string" ? sanitizeCustomLutName(value.name) : "";
  const lutId = typeof value.lutId === "string" && /^[0-9a-f]{64}$/u.test(value.lutId) ? value.lutId : undefined;
  const data = typeof value.data === "string" && decodeU8RgbBase64ToCubeLut(value.data) ? value.data : undefined;
  const sourceSize =
    typeof value.sourceSize === "number" && Number.isInteger(value.sourceSize) &&
    value.sourceSize >= 2 && value.sourceSize <= 65
      ? value.sourceSize
      : undefined;
  const createdAt =
    typeof value.createdAt === "string" && value.createdAt.trim().length > 0 && value.createdAt.length <= 64
      ? value.createdAt
      : undefined;
  if (!id || !name || !lutId || !data || sourceSize === undefined || !createdAt) return undefined;
  const bytes = decodeU8RgbBase64Bytes(data);
  if (!bytes || bytesToHex(sha256(bytes)) !== lutId) return undefined;
  return { id, name, lutId, data, sourceSize, createdAt };
}

function cleanList(value: unknown): CustomLutEntry[] {
  const luts: CustomLutEntry[] = [];
  if (!Array.isArray(value)) return luts;
  const seenIds = new Set<string>();
  const seenLutIds = new Set<string>();
  for (const raw of value) {
    const entry = cleanEntry(raw);
    if (!entry || seenIds.has(entry.id) || seenLutIds.has(entry.lutId)) continue;
    luts.push(entry);
    seenIds.add(entry.id);
    seenLutIds.add(entry.lutId);
    if (luts.length === MAX_CUSTOM_LUTS) break;
  }
  return luts;
}

async function readStore(storage: AsyncStorageLike): Promise<CustomLutStore> {
  const raw = await storage.getItem(CUSTOM_LUTS_STORAGE_KEY);
  let input: Record<string, unknown> | undefined;
  try {
    input = raw ? asRecord(JSON.parse(raw)) : undefined;
  } catch {
    // A malformed value can be replaced by the next successful save.
  }
  if (input?.version !== 1) return { version: 1, luts: [] };
  return { version: 1, luts: cleanList(input.luts) };
}

const pendingWrites = new WeakMap<AsyncStorageLike, Promise<CustomLutStore>>();

export async function loadCustomLuts(storage: AsyncStorageLike): Promise<CustomLutEntry[]> {
  await pendingWrites.get(storage)?.catch(() => undefined);
  return (await readStore(storage)).luts;
}

function updateStore(
  storage: AsyncStorageLike,
  edit: (store: CustomLutStore) => CustomLutStore,
): Promise<CustomLutStore> {
  // Serialize read-modify-writes per storage adapter within this app session.
  const pending = Promise.resolve(pendingWrites.get(storage)).catch(() => undefined).then(async () => {
    const store = edit(await readStore(storage));
    await storage.setItem(CUSTOM_LUTS_STORAGE_KEY, JSON.stringify(store));
    return store;
  });
  pendingWrites.set(storage, pending);
  return pending.finally(() => {
    if (pendingWrites.get(storage) === pending) pendingWrites.delete(storage);
  });
}

export async function importCustomCubeLut(
  storage: AsyncStorageLike,
  cubeText: string,
  fallbackName?: string,
): Promise<CustomLutEntry> {
  const parsed = parseCubeLut(cubeText);
  const baked = bakeCubeLutToU8RgbBase64(parsed);
  const fallback = sanitizeCustomLutName(fallbackName ?? "");
  const name = sanitizeCustomLutName(parsed.title ?? "") || fallback || "Custom LUT";
  let imported: CustomLutEntry | undefined;

  await updateStore(storage, (store) => {
    const existing = store.luts.find((item) => item.lutId === baked.lutId);
    const createdAt = existing?.createdAt ?? new Date().toISOString();
    let id = existing?.id;
    if (!id) {
      const usedIds = new Set(store.luts.map((item) => item.id));
      const stamp = createdAt.replace(/[^\w-]/g, "");
      let sequence = 0;
      do {
        id = `${CUSTOM_LUT_ID_PREFIX}${stamp}-${++sequence}`;
      } while (usedIds.has(id));
    }
    imported = {
      id,
      name,
      lutId: baked.lutId,
      data: baked.data,
      sourceSize: parsed.size,
      createdAt,
    };
    const luts = [imported, ...store.luts.filter((item) => item.lutId !== baked.lutId)]
      .slice(0, MAX_CUSTOM_LUTS);
    return { version: 1, luts };
  });

  return imported!;
}

export async function deleteCustomLut(storage: AsyncStorageLike, id: string): Promise<CustomLutEntry[]> {
  const store = await updateStore(storage, (current) => ({
    version: 1,
    luts: current.luts.filter((item) => item.id !== id),
  }));
  return store.luts;
}
