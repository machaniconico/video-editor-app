/**
 * v1 / v2 のプロジェクト文書を ProjectDocV2 にする純粋な移行。
 *
 * 決定的・冪等で入力を変更しない。出力は JSON 往復で不変で、入力と参照を共有しない。
 */
import { COLOR_PARAM_KEYS, LEGACY_PROJECT_KEYS, projectStructureSchema, type ProjectDocV2 } from "./schema";

export type MigrationReport = {
  /** 出力が JSON 正規化後の入力と異なる */
  migrated: boolean;
  /** 引き継がなかった入力のパス(一意・昇順) */
  dropped: string[];
  /** 不正な値を既定値に置き換えたパス(一意・昇順) */
  repaired: string[];
};

export type MigrationErrorCode = "INVALID" | "UNSUPPORTED_VERSION";

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  /** 入れ子の構造不正の位置(例 `tracks[0].clips[2].id`) */
  readonly path?: string;

  constructor(code: MigrationErrorCode, message: string, path?: string) {
    super(message);
    this.name = "MigrationError";
    this.code = code;
    this.path = path;
  }
}

type JsonObject = { [key: string]: unknown };
type Log = { dropped: Set<string>; repaired: Set<string> };

const EPOCH = "1970-01-01T00:00:00.000Z";
const LEGACY_TEXT_Y = { top: 10, center: 45, bottom: 80 } as const;

const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);
const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNonEmptyString = (v: unknown): v is string => isString(v) && v !== "";
const isNonBlankString = (v: unknown): v is string => isString(v) && v.trim() !== "";
const isStringOrNull = (v: unknown): v is string | null => v === null || isString(v);
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isFiniteNumberOrNull = (v: unknown): v is number | null => v === null || isFiniteNumber(v);
const isPositiveNumber = (v: unknown): v is number => isFiniteNumber(v) && v > 0;
const isTextPosition = (v: unknown): v is keyof typeof LEGACY_TEXT_Y =>
  v === "top" || v === "center" || v === "bottom";

const has = (o: JsonObject, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/**
 * 既知フィールドを読む。キーが無ければ既定値(報告なし)、
 * キーがあって正準な値でなければ既定値にして repaired に載せる。
 */
function read<T>(
  log: Log,
  source: JsonObject,
  prefix: string,
  key: string,
  isCanonical: (v: unknown) => v is T,
  fallback: T,
): T {
  if (!has(source, key)) return fallback;
  const value = source[key];
  if (isCanonical(value)) return value;
  log.repaired.add(prefix + key);
  return fallback;
}

/** read の結果を同じ場所へ書き戻す */
function fill<T>(
  log: Log,
  target: JsonObject,
  prefix: string,
  key: string,
  isCanonical: (v: unknown) => v is T,
  fallback: T,
): T {
  const value = read(log, target, prefix, key, isCanonical, fallback);
  target[key] = value;
  return value;
}

/** 使用済みなら `~2`, `~3` … の最小未使用を付け、使用済みに加える */
function uniqueId(base: string, used: Set<string>): string {
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base}~${n}`;
  used.add(id);
  return id;
}

/** 構造検査と修復を通ったトラックの clips */
const clipsOf = (track: JsonObject) => track.clips as JsonObject[];

// ---------------------------------------------------------------------------
// 入力の判定
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): boolean {
  try {
    if (!isObject(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === null || proto === Object.prototype;
  } catch {
    // Proxy のトラップや失効した Proxy が投げる例外は、元の例外を出さず不正な入力にする
    return false;
  }
}

/** `text` は変更の有無の比較に使う。`doc` は入力と参照を共有しないので書き換えてよい */
function normalizeInput(input: unknown): { text: string; doc: JsonObject } {
  const invalid = () => new MigrationError("INVALID", "プロジェクトが JSON オブジェクトではありません");
  if (!isPlainObject(input)) throw invalid();
  let text: string;
  let doc: unknown;
  try {
    // 入力に触れるのはこの 1 回だけ。toJSON・getter・Proxy のトラップを二度呼ばない
    const raw = JSON.stringify(input);
    doc = JSON.parse(raw);
    // 列挙順や数値の表記(-0、1e400 など)が揺れうるので、parse 後の値を直列化し直して基準にする
    text = JSON.stringify(doc);
    if (text !== raw) doc = JSON.parse(text);
  } catch {
    throw invalid();
  }
  if (!isObject(doc)) throw invalid();
  return { text, doc };
}

function readVersion(doc: JsonObject): 1 | 2 {
  if (!has(doc, "schemaVersion")) return 1;
  const version = doc.schemaVersion;
  if (version === 1 || version === 2) return version;
  if (typeof version === "number" && Number.isInteger(version) && version > 2) {
    throw new MigrationError("UNSUPPORTED_VERSION", `未対応の schemaVersion です: ${version}`);
  }
  throw new MigrationError("INVALID", "schemaVersion が不正です");
}

function assertStructure(doc: JsonObject): void {
  const result = projectStructureSchema.safeParse(doc);
  if (result.success) return;
  const path = result.error.issues[0].path.reduce<string>((joined, segment) => {
    if (typeof segment === "number") return `${joined}[${segment}]`;
    return joined ? `${joined}.${String(segment)}` : String(segment);
  }, "");
  throw new MigrationError("INVALID", `プロジェクトの構造が不正です: ${path}`, path);
}

// ---------------------------------------------------------------------------
// フィールドの修復(v1 / v2 共通)
// ---------------------------------------------------------------------------

function repairTopLevel(log: Log, doc: JsonObject): void {
  fill(log, doc, "", "title", isString, "");
  fill(log, doc, "", "createdAt", isString, EPOCH);
  fill(log, doc, "", "updatedAt", isString, EPOCH);
  fill(log, doc, "", "thumbnailUri", isStringOrNull, null);
  fill(log, doc, "", "aspectRatio", isString, "16:9");
  fill(log, doc, "", "textRefWidth", isPositiveNumber, 360);
}

/** メディアクリップの時間指定。v1 ルートの旧単一クリップ項目も同じ規則で読む */
function readTiming(log: Log, source: JsonObject, prefix: string) {
  const duration = read(log, source, prefix, "duration", isFiniteNumberOrNull, null);
  const trimStart = read(log, source, prefix, "trimStart", isFiniteNumber, 0);
  // 長さが分かる時の trimEnd は数値、不明なら null も正準
  const trimEnd = read<number | null>(
    log,
    source,
    prefix,
    "trimEnd",
    duration === null ? isFiniteNumberOrNull : isFiniteNumber,
    duration,
  );
  const speed = read(log, source, prefix, "speed", isFiniteNumber, 1);
  return { duration, trimStart, trimEnd, speed };
}

function repairMediaClip(log: Log, clip: JsonObject, prefix: string): void {
  fill(log, clip, prefix, "sourceUri", isString, "");
  fill(log, clip, prefix, "name", isString, "");
  Object.assign(clip, readTiming(log, clip, prefix));
  fill(log, clip, prefix, "timelineOffset", isFiniteNumber, 0);
  fill(log, clip, prefix, "volume", isFiniteNumber, 1);
}

function repairEffect(log: Log, effect: JsonObject, prefix: string): void {
  fill(log, effect, prefix, "enabled", isBoolean, true);
  // 未知の type は固有フィールドに触れない
  switch (effect.type) {
    case "preset":
    case "lut":
    case "fx":
      fill(log, effect, prefix, "intensity", isFiniteNumber, 100);
      break;
    case "vignette":
    case "sharpen":
      fill(log, effect, prefix, "amount", isFiniteNumber, 0);
      break;
    case "color": {
      const params = fill<JsonObject>(log, effect, prefix, "params", isObject, {});
      for (const key of COLOR_PARAM_KEYS) fill(log, params, `${prefix}params.`, key, isFiniteNumber, 0);
      break;
    }
  }
}

function repairAdjustmentClip(log: Log, clip: JsonObject, prefix: string): void {
  fill(log, clip, prefix, "timelineOffset", isFiniteNumber, 0);
  // null = 終端まで。非有限の置き換えは報告しない
  if (!isFiniteNumber(clip.endTime)) clip.endTime = null;
  const effects = fill(log, clip, prefix, "effects", isArray, []) as JsonObject[];
  effects.forEach((effect, i) => repairEffect(log, effect, `${prefix}effects[${i}].`));
}

function repairTrack(log: Log, track: JsonObject, prefix: string): void {
  fill(log, track, prefix, "label", isString, "");
  fill(log, track, prefix, "color", isString, "");
  const clips = fill(log, track, prefix, "clips", isArray, []) as JsonObject[];

  if (track.type === "adjustment") {
    fill(log, track, prefix, "isHidden", isBoolean, false);
    clips.forEach((clip, i) => repairAdjustmentClip(log, clip, `${prefix}clips[${i}].`));
    return;
  }

  fill(log, track, prefix, "isMuted", isBoolean, false);
  fill(log, track, prefix, "isSolo", isBoolean, false);
  fill(log, track, prefix, "volume", isFiniteNumber, 1);
  clips.forEach((clip, i) => repairMediaClip(log, clip, `${prefix}clips[${i}].`));
}

function repairOverlays(log: Log, overlays: JsonObject[]): void {
  const usedIds = new Set(overlays.map((o) => o.id).filter(isString));
  overlays.forEach((overlay, i) => {
    const prefix = `textOverlays[${i}].`;
    if (!isString(overlay.id)) {
      if (has(overlay, "id")) log.repaired.add(`${prefix}id`);
      overlay.id = uniqueId(`text-${i}`, usedIds);
    }
    fill(log, overlay, prefix, "text", isString, "");
    fill(log, overlay, prefix, "fontSize", isFiniteNumber, 24);
    fill(log, overlay, prefix, "x", isFiniteNumber, 50);
    fill(log, overlay, prefix, "y", isFiniteNumber, 50);
    fill(log, overlay, prefix, "rotation", isFiniteNumber, 0);
    fill(log, overlay, prefix, "startTime", isFiniteNumber, 0);
    fill(log, overlay, prefix, "endTime", isFiniteNumberOrNull, null);
  });
}

// ---------------------------------------------------------------------------
// v1 の旧項目の変換
// ---------------------------------------------------------------------------

type UsedIds = { tracks: Set<string>; clips: Set<string> };

function synthesizeVideoTrack(log: Log, doc: JsonObject, tracks: JsonObject[], used: UsedIds): JsonObject | null {
  const { videoUri } = doc;
  if (!isNonBlankString(videoUri)) return null;
  if (tracks.some((t) => t.type === "video" && clipsOf(t).length > 0)) return null;

  const { duration, trimStart, trimEnd, speed } = readTiming(log, doc, "");
  return {
    id: uniqueId(`${doc.id}:v`, used.tracks),
    type: "video",
    label: "ビデオ 1",
    clips: [
      {
        id: uniqueId(`${doc.id}:v:0`, used.clips),
        sourceUri: videoUri,
        name: "メイン動画",
        duration,
        trimStart,
        trimEnd,
        timelineOffset: 0,
        speed,
        volume: 1,
      },
    ],
    isMuted: false,
    isSolo: false,
    volume: 1,
    color: "#6366F1",
    isHidden: false,
  };
}

function synthesizeBgmTrack(log: Log, doc: JsonObject, tracks: JsonObject[], used: UsedIds): JsonObject | null {
  const bgm = doc.bgmTrack;
  if (!isObject(bgm)) return null;
  const { uri, duration } = bgm;
  const occupied = tracks.some((t) => t.type === "bgm" && clipsOf(t).length > 0);
  if (!isNonBlankString(uri) || !isFiniteNumber(duration) || occupied) {
    log.dropped.add("bgmTrack");
    return null;
  }

  const name = read(log, bgm, "bgmTrack.", "title", isString, "BGM") || "BGM";
  const volume = read(log, bgm, "bgmTrack.", "volume", isFiniteNumber, 1);
  return {
    id: uniqueId(`${doc.id}:bgm`, used.tracks),
    type: "bgm",
    label: "BGM 1",
    clips: [
      {
        id: uniqueId(`${doc.id}:bgm:0`, used.clips),
        sourceUri: uri,
        name,
        duration,
        trimStart: 0,
        trimEnd: duration,
        timelineOffset: 0,
        speed: 1,
        volume,
      },
    ],
    isMuted: false,
    isSolo: false,
    volume: 1,
    color: "#10B981",
  };
}

/** 旧ルート項目をエフェクトにする。順序は preset → color → vignette → sharpen → fx */
function convertLegacyEffects(log: Log, doc: JsonObject): JsonObject[] {
  const converted: JsonObject[] = [];
  const { filter, colorAdjustments, effects } = doc;

  // "original" は「フィルターなし」の番兵
  if (isObject(filter) && isNonEmptyString(filter.id) && filter.id !== "original") {
    const intensity = read(log, filter, "filter.", "intensity", isFiniteNumber, 100);
    converted.push({ type: "preset", presetId: filter.id, intensity });
  }

  if (isObject(colorAdjustments)) {
    const value = (key: string) => read(log, colorAdjustments, "colorAdjustments.", key, isFiniteNumber, 0);
    const params = Object.fromEntries(COLOR_PARAM_KEYS.map((key) => [key, value(key)]));
    const vignette = value("vignetteAmount");
    const sharpness = value("sharpness");
    if (Object.values(params).some((v) => v !== 0)) converted.push({ type: "color", params });
    if (vignette > 0) converted.push({ type: "vignette", amount: vignette });
    if (sharpness > 0) converted.push({ type: "sharpen", amount: sharpness });
  }

  if (isArray(effects)) {
    effects.forEach((effect, i) => {
      if (!isObject(effect) || !isString(effect.type)) {
        log.dropped.add(`effects[${i}]`);
        return;
      }
      const intensity = read(log, effect, `effects[${i}].`, "intensity", isFiniteNumber, 100);
      converted.push({ ...effect, type: "fx", fx: effect.type, intensity });
    });
  } else if (effects !== undefined && effects !== null) {
    log.dropped.add("effects");
  }

  return converted;
}

function synthesizeAdjustmentTrack(log: Log, doc: JsonObject, used: UsedIds): JsonObject | null {
  const effects = convertLegacyEffects(log, doc);
  if (effects.length === 0) return null;

  const trackId = uniqueId(`${doc.id}:adj`, used.tracks);
  const clipId = uniqueId(`${doc.id}:adj:0`, used.clips);
  return {
    id: trackId,
    type: "adjustment",
    label: "調整 1",
    color: "#9CA3AF",
    isHidden: false,
    clips: [
      {
        id: clipId,
        timelineOffset: 0,
        endTime: null,
        effects: effects.map((effect, k) => ({ ...effect, id: `${clipId}:e${k}`, enabled: true })),
      },
    ],
  };
}

function convertLegacyText(log: Log, legacy: unknown, overlays: JsonObject[]): void {
  if (!isObject(legacy) || !isNonBlankString(legacy.text)) return;
  if (overlays.length > 0) {
    log.dropped.add("textOverlay");
    return;
  }

  const prefix = "textOverlay.";
  const position = read(log, legacy, prefix, "position", isTextPosition, "center");
  overlays.push({
    ...legacy,
    id: read(log, legacy, prefix, "id", isNonEmptyString, "legacy-text"),
    fontSize: read(log, legacy, prefix, "fontSize", isFiniteNumber, 24),
    color: read(log, legacy, prefix, "color", isString, "#FFFFFF"),
    position,
    bold: read(log, legacy, prefix, "bold", isBoolean, false),
    italic: read(log, legacy, prefix, "italic", isBoolean, false),
    rotation: read(log, legacy, prefix, "rotation", isFiniteNumber, 0),
    alignment: read(log, legacy, prefix, "alignment", isString, "center"),
    // 旧テキストは位置と表示区間が固定だったので、保存値は使わない
    x: 10,
    y: LEGACY_TEXT_Y[position],
    startTime: 0,
    endTime: null,
  });
}

function convertLegacyFields(log: Log, doc: JsonObject, tracks: JsonObject[], overlays: JsonObject[]): void {
  const used: UsedIds = {
    tracks: new Set(tracks.map((t) => t.id as string)),
    clips: new Set(tracks.flatMap((t) => clipsOf(t).map((c) => c.id as string))),
  };
  const video = synthesizeVideoTrack(log, doc, tracks, used);
  const bgm = synthesizeBgmTrack(log, doc, tracks, used);
  const adjustment = synthesizeAdjustmentTrack(log, doc, used);
  const result = [video, ...tracks, bgm, adjustment].filter((t): t is JsonObject => t !== null);
  doc.tracks = result;

  // videoUri がどのクリップからも参照されなくなる場合だけ記録する
  const { videoUri } = doc;
  const referenced = result.some(
    (t) => t.type !== "adjustment" && clipsOf(t).some((c) => c.sourceUri === videoUri),
  );
  if (isNonBlankString(videoUri) && !video && !referenced) log.dropped.add("videoUri");

  convertLegacyText(log, doc.textOverlay, overlays);
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

/**
 * @throws {MigrationError} 移行できない入力(`INVALID`)または未来の版(`UNSUPPORTED_VERSION`)
 */
export function migrateProject(input: unknown): { project: ProjectDocV2; report: MigrationReport } {
  const { text, doc } = normalizeInput(input);
  const version = readVersion(doc);
  if (!isNonEmptyString(doc.id)) throw new MigrationError("INVALID", "id がありません");
  assertStructure(doc);

  const log: Log = { dropped: new Set(), repaired: new Set() };
  repairTopLevel(log, doc);

  // tracks / textOverlays は null でも「空」として扱い、報告しない
  const tracks = (doc.tracks ?? []) as JsonObject[];
  const overlays = (doc.textOverlays ?? []) as JsonObject[];
  doc.tracks = tracks;
  doc.textOverlays = overlays;
  // 旧項目の変換より先に行い、report の添字を入力配列の位置にする
  tracks.forEach((track, i) => repairTrack(log, track, `tracks[${i}].`));
  repairOverlays(log, overlays);

  if (version === 1) {
    convertLegacyFields(log, doc, tracks, overlays);
  } else {
    // v2 に残っていた旧キーは解釈せずに捨てる
    for (const key of LEGACY_PROJECT_KEYS) if (has(doc, key)) log.dropped.add(key);
  }
  // delete すると深い文書の直列化が失敗しうるので、残すキーだけで root を作り直す。
  // Object.fromEntries はキー順を保ち、own の __proto__ もデータプロパティのまま写す
  const legacyKeys = new Set<string>(LEGACY_PROJECT_KEYS);
  const project: JsonObject = Object.fromEntries(Object.entries(doc).filter(([key]) => !legacyKeys.has(key)));
  project.schemaVersion = 2;

  let serialized: string;
  try {
    serialized = JSON.stringify(project);
  } catch {
    throw new MigrationError("INVALID", "プロジェクトを JSON に直列化できません");
  }

  return {
    project: project as unknown as ProjectDocV2,
    report: {
      migrated: serialized !== text,
      dropped: [...log.dropped].sort(),
      repaired: [...log.repaired].sort(),
    },
  };
}
