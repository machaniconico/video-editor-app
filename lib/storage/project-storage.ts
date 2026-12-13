export const LEGACY_PROJECTS_KEY = "video_editor_projects";
export const BACKEND_SENTINEL_KEY = "video_editor_projects_backend";
export const BACKEND_SENTINEL_SQLITE = "sqlite-v1";
export const PROJECT_DB_NAME = "video_editor_projects.db";
export const PROJECT_DB_SCHEMA_VERSION = 1;
export const LEGACY_IMPORT_MARKER_KEY = "legacy_import";

export type SQLiteBindValue = string | number | null;
export type SQLiteRunResult = { changes: number; lastInsertRowId: number };
export interface SQLiteTransactionLike {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, params?: SQLiteBindValue[]): Promise<SQLiteRunResult>;
  getFirstAsync<R>(sql: string, params?: SQLiteBindValue[]): Promise<R | null>;
  getAllAsync<R>(sql: string, params?: SQLiteBindValue[]): Promise<R[]>;
}
export interface SQLiteDatabaseLike extends SQLiteTransactionLike {
  withExclusiveTransactionAsync(task: (txn: SQLiteTransactionLike) => Promise<void>): Promise<void>;
}
export interface AsyncStorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export type ProjectStorageBackendKind = "async-storage" | "sqlite" | "lazy" | "unavailable";
export interface ProjectStorageBackend<T extends { id: string }> {
  readonly kind: ProjectStorageBackendKind;
  load(): Promise<T[]>;
  loadOne(id: string): Promise<T | null>;
  upsert(project: T): Promise<void>;
  remove(id: string): Promise<void>;
}

export type ProjectStorageErrorCode =
  | "UNAVAILABLE" | "UNSUPPORTED_SCHEMA" | "INVALID_PROJECT" | "UNSERIALIZABLE" | "NEWER_VERSION";

export class ProjectStorageError extends Error {
  constructor(readonly code: ProjectStorageErrorCode, message: string = code, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProjectStorageError";
  }
}

export type QuarantineReason =
  | "LEGACY_JSON_PARSE" | "LEGACY_NOT_ARRAY" | "NOT_OBJECT" | "INVALID_ID" | "UNSERIALIZABLE" | "ROW_CORRUPT";

const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY NOT NULL,
  doc TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_sort_order ON projects (sort_order, id);
CREATE TABLE IF NOT EXISTS project_quarantine (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  reason TEXT NOT NULL,
  legacy_index INTEGER,
  project_id TEXT,
  raw TEXT NOT NULL,
  detail TEXT,
  quarantined_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_quarantine_source ON project_quarantine (source, quarantined_at);
`;

async function readSchemaVersion(db: SQLiteTransactionLike): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
  const version = row?.user_version;
  if (version !== 0 && version !== PROJECT_DB_SCHEMA_VERSION) {
    throw new ProjectStorageError("UNSUPPORTED_SCHEMA", `Unsupported project database schema: ${version}`);
  }
  return version;
}

export async function initProjectSchema(db: SQLiteDatabaseLike): Promise<void> {
  await db.execAsync("PRAGMA journal_mode = WAL");
  if (await readSchemaVersion(db) === 0) {
    await db.withExclusiveTransactionAsync(async (txn) => {
      if (await readSchemaVersion(txn) === 0) {
        await txn.execAsync(SCHEMA_DDL);
        await txn.execAsync(`PRAGMA user_version = ${PROJECT_DB_SCHEMA_VERSION}`);
      }
    });
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidId(id: unknown): id is string {
  // In Unicode mode, a surrogate pair is a single code point outside this range.
  return typeof id === "string" && id.length > 0 && !id.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(id);
}

function schemaVersionOf(project: Record<string, unknown>): number {
  const version = project.schemaVersion;
  return typeof version === "number" && Number.isInteger(version) && version >= 1 ? version : 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type QuarantineRecord = {
  reason: QuarantineReason;
  index: number | null;
  projectId: string | null;
  raw: string;
  detail: string | null;
};

function insertQuarantine(
  txn: SQLiteTransactionLike,
  source: "legacy_import" | "load",
  record: QuarantineRecord,
  timestamp: number,
): Promise<SQLiteRunResult> {
  return txn.runAsync(
    `INSERT INTO project_quarantine (source, reason, legacy_index, project_id, raw, detail, quarantined_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [source, record.reason, record.index, record.projectId, record.raw, record.detail, timestamp],
  );
}

type ProjectRow = { id: string; doc: string };
type ImportProject = ProjectRow & { schemaVersion: number };
type MigrationDeps = {
  asyncStorage: Pick<AsyncStorageLike, "getItem">;
  generateId: () => string;
  now?: () => number;
  serialize?: (value: unknown) => string;
};

export type LegacyMigrationResult = {
  status: "migrated" | "already-migrated";
  imported: number;
  quarantined: number;
  repairedDuplicateIds: number;
};

function serializeDocument(value: unknown, serialize: (value: unknown) => string): string {
  const doc = serialize(value);
  if (typeof doc !== "string") throw new TypeError("Serialization did not produce a string");
  return doc;
}

function classifyLegacy(raw: string | null, { generateId, serialize = JSON.stringify }: MigrationDeps) {
  const projects: ImportProject[] = [];
  const quarantine: QuarantineRecord[] = [];
  let repairedDuplicateIds = 0;
  const classified = () => ({ projects, quarantine, repairedDuplicateIds });

  if (!raw) return classified();

  let legacy: unknown;
  try {
    legacy = JSON.parse(raw);
  } catch (error) {
    quarantine.push({
      reason: "LEGACY_JSON_PARSE", index: null, projectId: null, raw, detail: errorMessage(error),
    });
    return classified();
  }
  if (!Array.isArray(legacy)) {
    quarantine.push({ reason: "LEGACY_NOT_ARRAY", index: null, projectId: null, raw, detail: null });
    return classified();
  }

  const reservedIds = new Set<string>();
  for (const item of legacy) {
    if (isObject(item) && isValidId(item.id)) reservedIds.add(item.id);
  }

  const seenIds = new Set<string>();
  for (const [index, item] of legacy.entries()) {
    if (!isObject(item) || !isValidId(item.id)) {
      let serialized = "";
      try {
        serialized = serializeDocument(item, serialize);
      } catch {
        // The legacy key retains the original payload.
      }
      quarantine.push({
        reason: isObject(item) ? "INVALID_ID" : "NOT_OBJECT",
        index, projectId: null, raw: serialized, detail: null,
      });
      continue;
    }

    const originalId = item.id;
    const duplicate = seenIds.has(originalId);
    seenIds.add(originalId);
    let id = originalId;
    if (duplicate) {
      do {
        id = generateId();
      } while (!isValidId(id) || reservedIds.has(id));
      reservedIds.add(id);
    }

    let doc: string;
    try {
      doc = serializeDocument(duplicate ? { ...item, id } : item, serialize);
    } catch (error) {
      quarantine.push({
        reason: "UNSERIALIZABLE", index, projectId: originalId, raw: "", detail: errorMessage(error),
      });
      continue;
    }
    projects.push({ id, doc, schemaVersion: schemaVersionOf(item) });
    if (duplicate) repairedDuplicateIds += 1;
  }
  return classified();
}

async function readImportMarker(db: SQLiteTransactionLike): Promise<LegacyMigrationResult | null> {
  const marker = await db.getFirstAsync<{ value: string }>(
    "SELECT value FROM schema_meta WHERE key = ?", [LEGACY_IMPORT_MARKER_KEY],
  );
  if (!marker) return null;

  let counts: unknown;
  try {
    counts = JSON.parse(marker.value);
  } catch {
    // The existence of the marker row is sufficient to prevent another import.
  }
  const count = (key: string) => {
    const value = isObject(counts) ? counts[key] : undefined;
    return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
  };
  return {
    status: "already-migrated",
    imported: count("imported"),
    quarantined: count("quarantined"),
    repairedDuplicateIds: count("repairedDuplicateIds"),
  };
}

async function importLegacyProjects(db: SQLiteDatabaseLike, deps: MigrationDeps): Promise<LegacyMigrationResult> {
  const previous = await readImportMarker(db);
  if (previous) return previous;

  const raw = await deps.asyncStorage.getItem(LEGACY_PROJECTS_KEY);
  const { projects, quarantine, repairedDuplicateIds } = classifyLegacy(raw, deps);
  const now = deps.now ?? Date.now;
  const counts = { imported: projects.length, quarantined: quarantine.length, repairedDuplicateIds };
  let result: LegacyMigrationResult = { status: "migrated", ...counts };

  await db.withExclusiveTransactionAsync(async (txn) => {
    const marker = await readImportMarker(txn);
    if (marker) {
      result = marker;
      return;
    }

    for (const [order, { id, doc, schemaVersion }] of projects.entries()) {
      await txn.runAsync(
        "INSERT INTO projects (id, doc, schema_version, sort_order, updated_at) VALUES (?, ?, ?, ?, ?)",
        [id, doc, schemaVersion, order, now()],
      );
    }
    for (const record of quarantine) await insertQuarantine(txn, "legacy_import", record, now());

    await txn.runAsync("INSERT INTO schema_meta (key, value) VALUES (?, ?)", [
      LEGACY_IMPORT_MARKER_KEY,
      JSON.stringify({
        status: "done", version: 1, ...counts, legacyLength: raw?.length ?? 0, completedAt: now(),
      }),
    ]);
  });
  return result;
}

const migrationsInFlight = new WeakMap<SQLiteDatabaseLike, Promise<LegacyMigrationResult>>();

export function migrateLegacyProjects(db: SQLiteDatabaseLike, deps: MigrationDeps): Promise<LegacyMigrationResult> {
  const pending = migrationsInFlight.get(db);
  if (pending) return pending;

  const migration = importLegacyProjects(db, deps).finally(() => {
    migrationsInFlight.delete(db);
  });
  migrationsInFlight.set(db, migration);
  return migration;
}

function createQueue() {
  let tail = Promise.resolve();
  return <R>(operation: () => Promise<R>): Promise<R> => {
    const result = tail.then(operation);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
}

function parseProjectRow<T extends { id: string }>(row: ProjectRow): T | null {
  try {
    const value: unknown = JSON.parse(row.doc);
    if (isObject(value) && value.id === row.id) return value as T;
  } catch {
    // Invalid JSON follows the same quarantine path as an invalid shape.
  }
  console.warn("Corrupt project storage row:", row.id);
  return null;
}

const DELETE_PROJECT = "DELETE FROM projects WHERE id = ?";

export function createSQLiteProjectBackend<T extends { id: string }>(
  db: SQLiteDatabaseLike,
  { now = Date.now }: { now?: () => number } = {},
): ProjectStorageBackend<T> {
  const enqueue = createQueue();
  return {
    kind: "sqlite",

    load: () => enqueue(async () => {
      const rows = await db.getAllAsync<ProjectRow>("SELECT id, doc FROM projects ORDER BY sort_order ASC, id ASC");
      const projects: T[] = [];
      const corrupt: ProjectRow[] = [];
      for (const row of rows) {
        const parsed = parseProjectRow<T>(row);
        if (parsed) projects.push(parsed);
        else corrupt.push(row);
      }

      if (corrupt.length > 0) {
        try {
          await db.withExclusiveTransactionAsync(async (txn) => {
            for (const row of corrupt) {
              await insertQuarantine(txn, "load", {
                reason: "ROW_CORRUPT", index: null, projectId: row.id, raw: row.doc, detail: null,
              }, now());
              await txn.runAsync(DELETE_PROJECT, [row.id]);
            }
          });
        } catch (error) {
          console.warn("Failed to quarantine corrupt project rows:", error);
        }
      }
      return projects;
    }),

    loadOne: (id) => enqueue(async () => {
      const row = await db.getFirstAsync<ProjectRow>("SELECT id, doc FROM projects WHERE id = ?", [id]);
      return row ? parseProjectRow<T>(row) : null;
    }),

    upsert: (project) => enqueue(async () => {
      if (!isObject(project) || !isValidId(project.id)) throw new ProjectStorageError("INVALID_PROJECT");
      const id = project.id;
      let doc: string;
      try {
        doc = serializeDocument(project, JSON.stringify);
      } catch (cause) {
        throw new ProjectStorageError("UNSERIALIZABLE", "Could not serialize project", { cause });
      }
      const serialized: unknown = JSON.parse(doc);
      if (!isObject(serialized) || serialized.id !== id)
        throw new ProjectStorageError("INVALID_PROJECT", "Serialized project id mismatch");

      const { changes } = await db.runAsync(
        `INSERT INTO projects (id, doc, schema_version, sort_order, updated_at)
         VALUES (?, ?, ?, (SELECT COALESCE(MIN(sort_order), 0) - 1 FROM projects), ?)
         ON CONFLICT(id) DO UPDATE SET
           doc = excluded.doc, schema_version = excluded.schema_version, updated_at = excluded.updated_at
         WHERE excluded.schema_version >= projects.schema_version`,
        [id, doc, schemaVersionOf(project), now()],
      );
      if (changes === 0) throw new ProjectStorageError("NEWER_VERSION");
    }),

    remove: (id) => enqueue(async () => {
      await db.runAsync(DELETE_PROJECT, [id]);
    }),
  };
}

function unavailableBackend<T extends { id: string }>(cause: unknown): ProjectStorageBackend<T> {
  const reject = async (): Promise<never> => {
    throw new ProjectStorageError("UNAVAILABLE", "Project storage is unavailable", { cause });
  };
  return { kind: "unavailable", load: reject, loadOne: reject, upsert: reject, remove: reject };
}

export async function resolveProjectStorageBackend<T extends { id: string }>(deps: {
  asyncStorage: AsyncStorageLike;
  openDatabase: (() => Promise<SQLiteDatabaseLike>) | null;
  createLegacyBackend: () => ProjectStorageBackend<T>;
  generateId: () => string;
  now?: () => number;
}): Promise<ProjectStorageBackend<T>> {
  const { asyncStorage, openDatabase, createLegacyBackend, now } = deps;
  // Undefined represents an unreadable sentinel. Only a confirmed null permits fallback.
  let sentinel: string | null | undefined;
  let failure: unknown;
  try {
    sentinel = await asyncStorage.getItem(BACKEND_SENTINEL_KEY);
  } catch (cause) {
    failure = cause;
  }

  if (openDatabase) {
    try {
      const db = await openDatabase();
      await initProjectSchema(db);
      await migrateLegacyProjects(db, deps);
      if (sentinel === null) {
        try {
          await asyncStorage.setItem(BACKEND_SENTINEL_KEY, BACKEND_SENTINEL_SQLITE);
        } catch (cause) {
          console.warn("Could not write the project storage sentinel:", cause);
        }
      }
      return createSQLiteProjectBackend<T>(db, { now });
    } catch (cause) {
      failure = cause;
      console.warn("Could not initialize SQLite project storage:", cause);
    }
  }

  if (sentinel === null) {
    try {
      return createLegacyBackend();
    } catch (cause) {
      failure = cause;
    }
  }
  const cause = failure ?? new Error("SQLite project storage driver is unavailable");
  console.warn("Project storage is unavailable:", cause);
  return unavailableBackend<T>(cause);
}

export function createLazyProjectBackend<T extends { id: string }>(
  resolve: () => Promise<ProjectStorageBackend<T>>,
): ProjectStorageBackend<T> {
  const enqueue = createQueue();
  let resolution: Promise<ProjectStorageBackend<T>> | undefined;

  const delegate = <R>(operation: (backend: ProjectStorageBackend<T>) => Promise<R>): Promise<R> => {
    // Capture the same attempt for all calls made while resolution is pending.
    const selected = resolution ??= Promise.resolve().then(resolve).then(
      (backend) => {
        if (backend.kind !== "sqlite" && backend.kind !== "async-storage") resolution = undefined;
        return backend;
      },
      (cause: unknown) => {
        resolution = undefined;
        return unavailableBackend<T>(cause);
      },
    );

    return enqueue(async () => {
      const backend = await selected;
      if (backend.kind === "lazy") throw new ProjectStorageError("UNAVAILABLE");
      if (backend.kind === "unavailable") {
        try {
          await operation(backend);
        } catch (cause) {
          if (cause instanceof ProjectStorageError && cause.code === "UNAVAILABLE") throw cause;
          throw new ProjectStorageError("UNAVAILABLE", undefined, { cause });
        }
        throw new ProjectStorageError("UNAVAILABLE");
      }
      return operation(backend);
    });
  };

  return {
    kind: "lazy",
    load: () => delegate((backend) => backend.load()),
    loadOne: (id) => delegate((backend) => backend.loadOne(id)),
    upsert: (project) => delegate((backend) => backend.upsert(project)),
    remove: (id) => delegate((backend) => backend.remove(id)),
  };
}
