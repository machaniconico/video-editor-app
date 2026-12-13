/**
 * Track 3B acceptance tests (SQ-01 .. SQ-15) for the SQLite project storage migration.
 * Written strictly from .omc/plans/track3b-sqlite-storage-spec.md (§3..§9); the SQL engine is the
 * real node:sqlite behind __tests__/helpers/sqlite-test-driver.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";

// The mocked AsyncStorage module is what lib/autosave.ts imports. It is intentionally separate
// from the injectable `mem` objects used for the storage-layer functions below.
const mockedStore = new Map<string, string>();
const mockedGetItem = vi.fn(async (key: string) => mockedStore.get(key) ?? null);
const mockedSetItem = vi.fn(async (key: string, value: string) => {
  mockedStore.set(key, value);
});
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: (key: string) => mockedGetItem(key),
    setItem: (key: string, value: string) => mockedSetItem(key, value),
  },
}));

import { createAutosaver, projectStore, STORAGE_KEY } from "../lib/autosave";
import {
  BACKEND_SENTINEL_KEY,
  BACKEND_SENTINEL_SQLITE,
  LEGACY_PROJECTS_KEY,
  ProjectStorageError,
  createLazyProjectBackend,
  createSQLiteProjectBackend,
  initProjectSchema,
  migrateLegacyProjects,
  resolveProjectStorageBackend,
} from "../lib/storage/project-storage";
import type {
  ProjectStorageBackend,
  ProjectStorageErrorCode,
  SQLiteBindValue,
  SQLiteDatabaseLike,
} from "../lib/storage/project-storage";
import { SQLITE_PLATFORM_SUPPORTED, getSQLiteOpener } from "../lib/storage/sqlite-driver";
import { cleanupTestDatabases, createTestSQLiteDatabase } from "./helpers/sqlite-test-driver";
import type { TestSQLiteDatabase } from "./helpers/sqlite-test-driver";

// ---- fixtures (SPEC §8.2) -------------------------------------------------------------------
type P = { id: string; title: string; trimEnd?: number; schemaVersion?: number };
const A: P = { id: "a", title: "A" };
const B: P = { id: "b", title: "B", trimEnd: 5 };
const C: P = { id: "c", title: "C" };
const NOW = 1_700_000_000_000;

const INSERT_PROJECTS = /^\s*INSERT\s+INTO\s+projects\b/i;
const INSERT_QUARANTINE = /^\s*INSERT\s+INTO\s+project_quarantine\b/i;
const INSERT_SCHEMA_META = /^\s*INSERT\s+INTO\s+schema_meta\b/i;
const DELETE_PROJECTS = /^\s*DELETE\s+FROM\s+projects\b/i;
const SELECT_PROJECTS = /^\s*SELECT[\s\S]*\bFROM\s+projects\b/i;

type ProjectRow = { id: string; doc: string; schema_version: number; sort_order: number; updated_at: number };
type QuarantineRow = {
  id: number;
  source: string;
  reason: string;
  legacy_index: number | null;
  project_id: string | null;
  raw: string;
  detail: string | null;
  quarantined_at: number;
};

/** Injectable AsyncStorageLike (Map + getItem / setItem as vi.fn). */
function makeMem(initial: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const getItem = vi.fn(async (key: string): Promise<string | null> => data.get(key) ?? null);
  const setItem = vi.fn(async (key: string, value: string): Promise<void> => {
    data.set(key, value);
  });
  return { data, getItem, setItem };
}
type Mem = ReturnType<typeof makeMem>;

const legacyReads = (mem: Mem) => mem.getItem.mock.calls.filter(([key]) => key === LEGACY_PROJECTS_KEY).length;
const legacyMem = (raw: string | null) => makeMem(raw === null ? {} : { [LEGACY_PROJECTS_KEY]: raw });

/** generateId that returns the given ids in order (and fails loudly if asked for more). */
function seqIds(...ids: string[]) {
  let next = 0;
  return () => {
    if (next >= ids.length) throw new Error("seqIds exhausted");
    return ids[next++] as string;
  };
}
const noId = () => {
  throw new Error("generateId must not be called");
};

const migrationDeps = (mem: Mem, generateId: () => string = noId) => ({
  asyncStorage: mem,
  generateId,
  now: () => NOW,
});

const migrate = (db: SQLiteDatabaseLike, mem: Mem, generateId?: () => string) =>
  migrateLegacyProjects(db, migrationDeps(mem, generateId));

async function freshDb(): Promise<TestSQLiteDatabase> {
  const db = createTestSQLiteDatabase();
  await initProjectSchema(db);
  return db;
}

async function migratedDb(raw: string | null): Promise<{ db: TestSQLiteDatabase; mem: Mem }> {
  const db = await freshDb();
  const mem = legacyMem(raw);
  await migrate(db, mem);
  return { db, mem };
}

const projectRows = (db: TestSQLiteDatabase) =>
  db.inspect<ProjectRow>(
    "SELECT id, doc, schema_version, sort_order, updated_at FROM projects ORDER BY sort_order ASC, id ASC",
  );
const projectIds = (db: TestSQLiteDatabase) =>
  db.inspect<{ id: string }>("SELECT id FROM projects ORDER BY id ASC").map((row) => row.id);
const countRows = (db: TestSQLiteDatabase, table: "projects" | "project_quarantine" | "schema_meta") =>
  db.inspect<{ c: number }>(`SELECT count(*) AS c FROM ${table}`)[0]?.c;
const quarantineRows = (db: TestSQLiteDatabase) =>
  db.inspect<QuarantineRow>("SELECT * FROM project_quarantine ORDER BY legacy_index ASC, id ASC");
const markerRows = (db: TestSQLiteDatabase) =>
  db.inspect<{ key: string; value: string }>("SELECT key, value FROM schema_meta WHERE key = 'legacy_import'");
const snapshotTransactions = (db: TestSQLiteDatabase) => ({ ...db.transactions });
const transactionDelta = (db: TestSQLiteDatabase, before: { begun: number; committed: number; rolledBack: number }) => ({
  begun: db.transactions.begun - before.begun,
  committed: db.transactions.committed - before.committed,
  rolledBack: db.transactions.rolledBack - before.rolledBack,
});
const columnOf = (db: TestSQLiteDatabase, id: string, column: "schema_version" | "sort_order" | "updated_at") =>
  db.inspect<Record<string, number>>(`SELECT ${column} FROM projects WHERE id = ?`, [id])[0]?.[column];

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  const outcome = await settle(promise);
  if (outcome.ok) throw new Error("expected the promise to reject, but it resolved");
  return outcome.error;
}

async function expectCode(promise: Promise<unknown>, code: ProjectStorageErrorCode): Promise<ProjectStorageError> {
  const error = await rejectionOf(promise);
  expect(error).toBeInstanceOf(ProjectStorageError);
  expect((error as ProjectStorageError).code).toBe(code);
  return error as ProjectStorageError;
}

/** A stub legacy backend (kind "async-storage") whose four operations are spies. */
function makeLegacyStub(listed: P[] = []) {
  return {
    kind: "async-storage" as const,
    load: vi.fn(async (): Promise<P[]> => listed),
    loadOne: vi.fn(async (_id: string): Promise<P | null> => null),
    upsert: vi.fn(async (_project: P): Promise<void> => {}),
    remove: vi.fn(async (_id: string): Promise<void> => {}),
  };
}

/** The backend resolveProjectStorageBackend returns for "sentinel present + no driver" (SQ-12-d). */
async function makeUnavailableBackend(): Promise<ProjectStorageBackend<P>> {
  const mem = makeMem({ [BACKEND_SENTINEL_KEY]: BACKEND_SENTINEL_SQLITE });
  return resolveProjectStorageBackend<P>({
    asyncStorage: mem,
    openDatabase: null,
    createLegacyBackend: () => makeLegacyStub(),
    generateId: noId,
    now: () => NOW,
  });
}

let warnSpy: MockInstance | undefined;
function spyWarn(): MockInstance {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  return warnSpy;
}

beforeEach(() => {
  mockedStore.clear();
  mockedGetItem.mockClear();
  mockedSetItem.mockClear();
});

afterEach(() => {
  cleanupTestDatabases();
  vi.useRealTimers();
  warnSpy?.mockRestore();
  warnSpy = undefined;
});

// ---------------------------------------------------------------------------------------------
describe("sqlite project storage (Track 3B)", () => {
  // -------------------------------------------------------------------------------------------
  it("SQ-01: initProjectSchema creates schema_meta / projects / project_quarantine with indexes, WAL and user_version 1", async () => {
    const db = createTestSQLiteDatabase();
    await initProjectSchema(db);

    // a. tables
    const tables = db
      .inspect<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      )
      .map((row) => row.name);
    expect(tables).toEqual(["project_quarantine", "projects", "schema_meta"]);

    // b. columns
    const columns = (table: string) =>
      db.inspect<{ name: string; notnull: number; pk: number }>(`PRAGMA table_info(${table})`);
    const projectColumns = columns("projects");
    expect(projectColumns.map((c) => c.name)).toEqual(["id", "doc", "schema_version", "sort_order", "updated_at"]);
    expect(projectColumns.find((c) => c.name === "id")?.pk).toBe(1);
    expect(projectColumns.every((c) => c.notnull === 1)).toBe(true);
    expect(columns("project_quarantine").map((c) => c.name)).toEqual([
      "id",
      "source",
      "reason",
      "legacy_index",
      "project_id",
      "raw",
      "detail",
      "quarantined_at",
    ]);
    expect(columns("schema_meta").map((c) => c.name)).toEqual(["key", "value"]);

    // c. indexes
    const indexes = db
      .inspect<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx\\_%' ESCAPE '\\' ORDER BY name",
      )
      .map((row) => row.name);
    expect(indexes).toEqual(["idx_project_quarantine_source", "idx_projects_sort_order"]);

    // d. user_version / journal_mode
    expect(db.inspect<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(1);
    expect(db.inspect<{ journal_mode: string }>("PRAGMA journal_mode")[0]?.journal_mode).toBe("wal");

    // e. WAL is requested outside any transaction; every CREATE runs inside the one exclusive transaction
    expect(db.log.some((s) => s.via === "db" && /PRAGMA\s+journal_mode\s*=\s*WAL/i.test(s.sql))).toBe(true);
    const creates = db.log.filter((s) => /^\s*CREATE\b/i.test(s.sql));
    expect(creates.length).toBeGreaterThan(0);
    expect(creates.every((s) => s.via === "txn")).toBe(true);
    expect(db.transactions.committed).toBe(1);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-02: initProjectSchema is idempotent and rejects a newer user_version without touching the database", async () => {
    // a. a second init issues no write and keeps the data
    const db = createTestSQLiteDatabase();
    await initProjectSchema(db);
    db.seed(
      "INSERT INTO projects (id, doc, schema_version, sort_order, updated_at) VALUES ('s', '{\"id\":\"s\"}', 1, 0, 1)",
    );
    db.clearLog();
    await initProjectSchema(db);
    expect(db.writes()).toEqual([]);
    expect(countRows(db, "projects")).toBe(1);
    expect(db.inspect<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(1);

    // b. a newer schema is refused and nothing is written
    const newer = createTestSQLiteDatabase();
    newer.seed("PRAGMA user_version = 2");
    await expectCode(initProjectSchema(newer), "UNSUPPORTED_SCHEMA");
    expect(newer.inspect("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);
    expect(newer.inspect<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(2);
    expect(newer.writes()).toEqual([]);

    // c. a failure in the middle of the DDL rolls everything back, a rerun succeeds
    const flaky = createTestSQLiteDatabase();
    const boom = new Error("ddl failed");
    flaky.failOn(/CREATE\s+TABLE[\s\S]*project_quarantine/i, boom);
    await rejectionOf(initProjectSchema(flaky));
    expect(flaky.inspect<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(0);
    expect(flaky.inspect("SELECT name FROM sqlite_master WHERE type = 'table'")).toEqual([]);

    await initProjectSchema(flaky);
    const tables = flaky
      .inspect<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
      )
      .map((row) => row.name);
    expect(tables).toEqual(["project_quarantine", "projects", "schema_meta"]);
    expect(flaky.inspect<{ user_version: number }>("PRAGMA user_version")[0]?.user_version).toBe(1);
    expect(flaky.inspect<{ journal_mode: string }>("PRAGMA journal_mode")[0]?.journal_mode).toBe("wal");
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-03: migrateLegacyProjects imports every valid legacy project in order inside one exclusive transaction and records the marker", async () => {
    const V2: P = { id: "v", title: "V", schemaVersion: 2 };
    const original = JSON.stringify([A, B, V2]);
    const mem = legacyMem(original);
    const db = await freshDb();
    db.clearLog();
    const before = snapshotTransactions(db);

    // a. result
    const result = await migrate(db, mem);
    expect(result).toEqual({ status: "migrated", imported: 3, quarantined: 0, repairedDuplicateIds: 0 });

    // b. rows
    const rows = projectRows(db);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "v"]);
    expect(rows.map((r) => JSON.parse(r.doc))).toEqual([A, B, V2]);
    expect(rows.map((r) => r.schema_version)).toEqual([1, 1, 2]);
    for (let i = 1; i < rows.length; i++) {
      expect((rows[i] as ProjectRow).sort_order).toBeGreaterThan((rows[i - 1] as ProjectRow).sort_order);
    }
    expect(rows.every((r) => r.updated_at === NOW)).toBe(true);

    // c. marker
    const marker = markerRows(db);
    expect(marker).toHaveLength(1);
    expect(JSON.parse((marker[0] as { value: string }).value)).toMatchObject({
      status: "done",
      version: 1,
      imported: 3,
      quarantined: 0,
      repairedDuplicateIds: 0,
      legacyLength: original.length,
      completedAt: NOW,
    });

    // d. one exclusive transaction, every write through txn, one INSERT per project
    expect(transactionDelta(db, before)).toMatchObject({ committed: 1, rolledBack: 0 });
    expect(db.writes().every((s) => s.via === "txn")).toBe(true);
    expect(db.writes().filter((s) => INSERT_PROJECTS.test(s.sql))).toHaveLength(3);

    // e. the legacy value is untouched and only read once
    expect(mem.data.get(LEGACY_PROJECTS_KEY)).toBe(original);
    expect(mem.setItem).not.toHaveBeenCalled();
    expect(mem.getItem.mock.calls).toEqual([[LEGACY_PROJECTS_KEY]]);

    // f. readable through the backend
    expect(await createSQLiteProjectBackend<P>(db).load()).toEqual([A, B, V2]);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-04: corrupt legacy records are quarantined, duplicate ids are re-identified, and valid records are still imported", async () => {
    const legacy: unknown[] = [
      A, // 0
      null, // 1
      42, // 2
      "str", // 3
      [1], // 4
      { title: "no id" }, // 5
      { id: "", title: "empty" }, // 6
      { id: 7, title: "num" }, // 7
      { id: "\uD800", title: "lone" }, // 8
      { id: "x\u0000y", title: "nul" }, // 9
      B, // 10
      { id: "a", title: "A dup" }, // 11
    ];
    const raw = JSON.stringify(legacy);

    // a-c. mixed legacy
    const db = await freshDb();
    const mem = legacyMem(raw);
    const result = await migrate(db, mem, seqIds("b", "gen_1"));
    expect(result).toEqual({ status: "migrated", imported: 3, quarantined: 9, repairedDuplicateIds: 1 });

    expect(await createSQLiteProjectBackend<P>(db).load()).toEqual([A, B, { id: "gen_1", title: "A dup" }]);

    const quarantine = quarantineRows(db);
    expect(quarantine).toHaveLength(9);
    expect(quarantine.map((r) => r.legacy_index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(quarantine.slice(0, 4).map((r) => [r.reason, r.raw])).toEqual([
      ["NOT_OBJECT", "null"],
      ["NOT_OBJECT", "42"],
      ["NOT_OBJECT", '"str"'],
      ["NOT_OBJECT", "[1]"],
    ]);
    quarantine.slice(4).forEach((row, i) => {
      expect(row.reason).toBe("INVALID_ID");
      expect(row.raw).toBe(JSON.stringify(legacy[5 + i]));
    });
    expect(quarantine.every((r) => r.source === "legacy_import")).toBe(true);
    expect(quarantine.every((r) => r.project_id === null)).toBe(true);
    expect(quarantine.every((r) => r.quarantined_at === NOW)).toBe(true);

    // d. an element that cannot be serialized is quarantined under its id
    const db2 = await freshDb();
    const raw2 = JSON.stringify([A, B]);
    const mem2 = legacyMem(raw2);
    const serialize = (value: unknown): string => {
      if (typeof value === "object" && value !== null && (value as { id?: unknown }).id === "b") {
        throw new Error("cannot serialize");
      }
      return JSON.stringify(value);
    };
    const result2 = await migrateLegacyProjects(db2, { ...migrationDeps(mem2), serialize });
    expect(result2).toMatchObject({ status: "migrated", imported: 1, quarantined: 1 });
    const unserializable = quarantineRows(db2);
    expect(unserializable).toHaveLength(1);
    expect(unserializable[0]).toMatchObject({
      reason: "UNSERIALIZABLE",
      legacy_index: 1,
      project_id: "b",
      raw: "",
    });
    expect(unserializable[0]?.detail).toContain("cannot serialize");
    expect(await createSQLiteProjectBackend<P>(db2).load()).toEqual([A]);

    // e. the legacy values never change
    expect(mem.data.get(LEGACY_PROJECTS_KEY)).toBe(raw);
    expect(mem2.data.get(LEGACY_PROJECTS_KEY)).toBe(raw2);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-05: a failure inside the import transaction rolls back projects, quarantine and marker, and a later retry completes the migration", async () => {
    const raw = JSON.stringify([A, null, B, C]);
    const expectEmptyAfterRollback = (db: TestSQLiteDatabase) => {
      expect(countRows(db, "projects")).toBe(0);
      expect(countRows(db, "project_quarantine")).toBe(0);
      expect(markerRows(db)).toEqual([]);
    };

    // a-d. the third project INSERT fails
    const db = await freshDb();
    const mem = legacyMem(raw);
    const boom = new Error("insert failed");
    db.failOn(INSERT_PROJECTS, boom, { skip: 2 });
    const before = snapshotTransactions(db);
    expect(await rejectionOf(migrate(db, mem))).toBe(boom);

    expectEmptyAfterRollback(db);
    expect(transactionDelta(db, before).rolledBack).toBe(1);
    expect(mem.data.get(LEGACY_PROJECTS_KEY)).toBe(raw);
    expect(mem.setItem).not.toHaveBeenCalled();

    const retry = await migrate(db, mem);
    expect(retry).toEqual({ status: "migrated", imported: 3, quarantined: 1, repairedDuplicateIds: 0 });
    expect(await createSQLiteProjectBackend<P>(db).load()).toEqual([A, B, C]);
    expect(legacyReads(mem)).toBe(2);

    // e. the marker statement itself fails
    const db2 = await freshDb();
    const mem2 = legacyMem(raw);
    const boom2 = new Error("marker failed");
    db2.failOn(INSERT_SCHEMA_META, boom2);
    const before2 = snapshotTransactions(db2);
    await rejectionOf(migrate(db2, mem2));
    expectEmptyAfterRollback(db2);
    expect(transactionDelta(db2, before2).rolledBack).toBe(1);
    expect(mem2.data.get(LEGACY_PROJECTS_KEY)).toBe(raw);
    expect(mem2.setItem).not.toHaveBeenCalled();

    const retry2 = await migrate(db2, mem2);
    expect(retry2).toEqual({ status: "migrated", imported: 3, quarantined: 1, repairedDuplicateIds: 0 });
    expect(await createSQLiteProjectBackend<P>(db2).load()).toEqual([A, B, C]);
    expect(legacyReads(mem2)).toBe(2);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-06: after the marker is committed, a restart or a concurrent call never re-imports, never re-reads AsyncStorage and performs zero writes", async () => {
    // a. a restart (new connection) with a diverged legacy value
    const { db, mem } = await migratedDb(JSON.stringify([A, B, C]));
    mem.data.set(LEGACY_PROJECTS_KEY, JSON.stringify([{ id: "x", title: "X" }]));
    mem.getItem.mockClear();
    mem.setItem.mockClear();
    const db2 = db.reopen();
    await initProjectSchema(db2);
    const again = await migrate(db2, mem);
    expect(again).toEqual({ status: "already-migrated", imported: 3, quarantined: 0, repairedDuplicateIds: 0 });
    expect(mem.getItem).not.toHaveBeenCalled();
    expect(db2.writes()).toEqual([]);
    expect(await createSQLiteProjectBackend<P>(db2).load()).toEqual([A, B, C]);

    // b. the marker's value is garbage: the row's existence alone means "done"
    db2.seed("UPDATE schema_meta SET value = 'garbage' WHERE key = 'legacy_import'");
    db2.clearLog();
    mem.getItem.mockClear();
    const garbled = await migrate(db2, mem);
    expect(garbled).toEqual({ status: "already-migrated", imported: 0, quarantined: 0, repairedDuplicateIds: 0 });
    expect(db2.writes()).toEqual([]);
    expect(mem.getItem).not.toHaveBeenCalled();

    // c. concurrent calls on one db collapse into a single import
    const db3 = await freshDb();
    const mem3 = legacyMem(JSON.stringify([A, B, C]));
    db3.clearLog();
    const results = await Promise.all([migrate(db3, mem3), migrate(db3, mem3), migrate(db3, mem3)]);
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === "migrated").length).toBeGreaterThanOrEqual(1);
    expect(statuses.every((s) => s === "migrated" || s === "already-migrated")).toBe(true);
    expect(db3.writes().filter((s) => INSERT_PROJECTS.test(s.sql))).toHaveLength(3);
    expect(countRows(db3, "projects")).toBe(3);
    expect(markerRows(db3)).toHaveLength(1);
    expect(db3.transactions.rolledBack).toBe(0);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-07: unparseable or non-array legacy data is quarantined as the raw string and the store starts empty; absent legacy data migrates to an empty store", async () => {
    const cases: { raw: string | null; reason: string | null }[] = [
      { raw: '[{"id":"a","title":"A"', reason: "LEGACY_JSON_PARSE" },
      { raw: '[{"id":"a","title":"日本語🎬"', reason: "LEGACY_JSON_PARSE" },
      { raw: '{"id":"a","title":"A"}', reason: "LEGACY_NOT_ARRAY" },
      { raw: "null", reason: "LEGACY_NOT_ARRAY" },
      { raw: '"text"', reason: "LEGACY_NOT_ARRAY" },
      { raw: "42", reason: "LEGACY_NOT_ARRAY" },
      { raw: null, reason: null },
      { raw: "", reason: null },
    ];

    for (const { raw, reason } of cases) {
      const label = JSON.stringify(raw);
      const db = await freshDb();
      const mem = legacyMem(raw);

      // a. never rejects
      const result = await migrate(db, mem);
      expect(result.status, label).toBe("migrated");
      expect(result.imported, label).toBe(0);
      expect(result.quarantined, label).toBe(reason === null ? 0 : 1);

      const quarantine = quarantineRows(db);
      expect(quarantine, label).toHaveLength(reason === null ? 0 : 1);
      if (reason !== null) {
        const row = quarantine[0] as QuarantineRow;
        expect(row.reason, label).toBe(reason);
        expect(row.legacy_index, label).toBeNull();
        expect(row.project_id, label).toBeNull();
        expect(row.raw, label).toBe(raw);
        if (reason === "LEGACY_JSON_PARSE") expect(row.detail?.length ?? 0, label).toBeGreaterThan(0);
      }

      // b. empty store, marker present, legacy untouched
      expect(countRows(db, "projects"), label).toBe(0);
      expect(markerRows(db), label).toHaveLength(1);
      expect(await createSQLiteProjectBackend<P>(db).load(), label).toEqual([]);
      expect(mem.data.get(LEGACY_PROJECTS_KEY), label).toBe(raw ?? undefined);
      expect(mem.setItem, label).not.toHaveBeenCalled();
    }
  });

  it("SQ-07-c: a store that started from broken legacy JSON is usable as an empty store", async () => {
    const { db } = await migratedDb('[{"id":"a","title":"A"');
    const backend = createSQLiteProjectBackend<P>(db, { now: () => NOW });
    await backend.upsert(A);
    expect(await backend.load()).toEqual([A]);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-08: sqlite backend CRUD — new projects go to the front, updates keep their position, loadOne and remove are idempotent", async () => {
    const db = await freshDb();
    const backend = createSQLiteProjectBackend<P>(db, { now: () => NOW });

    // a. kind
    expect(backend.kind).toBe("sqlite");

    // b. new projects are inserted at the front
    await backend.upsert(A);
    await backend.upsert(B);
    await backend.upsert(C);
    expect(await backend.load()).toEqual([C, B, A]);

    // c. an update keeps the position
    await backend.upsert({ id: "b", title: "B2" });
    expect(await backend.load()).toEqual([C, { id: "b", title: "B2" }, A]);

    // d. loadOne
    expect(await backend.loadOne("b")).toEqual({ id: "b", title: "B2" });
    expect(await backend.loadOne("zzz")).toBeNull();

    // e. remove is idempotent
    await backend.remove("b");
    expect(await backend.load()).toEqual([C, A]);
    await expect(backend.remove("b")).resolves.toBeUndefined();
    await expect(backend.remove("never")).resolves.toBeUndefined();

    // f. a migrated store keeps the legacy order, and a new project still goes first
    const { db: migrated } = await migratedDb(JSON.stringify([A, B, C]));
    const migratedBackend = createSQLiteProjectBackend<P>(migrated, { now: () => NOW });
    expect(await migratedBackend.load()).toEqual([A, B, C]);
    await migratedBackend.upsert({ id: "d", title: "D" });
    expect(await migratedBackend.load()).toEqual([{ id: "d", title: "D" }, A, B, C]);

    // g. Unicode ids are never normalized or case-folded; odd titles survive
    const unicodeDb = await freshDb();
    const unicodeBackend = createSQLiteProjectBackend<P>(unicodeDb, { now: () => NOW });
    const ids = ["é", "é", "A", "a", "プロジェクト🎬", " a "];
    const stored: P[] = [
      ...ids.map((id, i) => ({ id, title: `T${i}` })),
      { id: "t-emoji", title: "絵文字🎬" },
      { id: "t-nul", title: "nul\u0000in" },
      { id: "t-lone", title: "\uD83D" },
    ];
    for (const project of stored) await unicodeBackend.upsert(project);
    expect(countRows(unicodeDb, "projects")).toBe(stored.length);
    expect(await unicodeBackend.load()).toEqual([...stored].reverse());

    // h. results are fresh objects
    const first = await backend.load();
    (first[0] as P).title = "MUTATED";
    first.pop();
    expect(await backend.load()).toEqual([C, A]);

    // i. persisted across a new connection
    const reopened = createSQLiteProjectBackend<P>(db.reopen(), { now: () => NOW });
    expect(await reopened.load()).toEqual([C, A]);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-09: upsert and remove are partial updates — exactly one write statement touching only their own row — and invalid or unserializable projects are rejected without writing", async () => {
    const db = await freshDb();
    let now = 1000;
    const backend = createSQLiteProjectBackend<P>(db, { now: () => now });
    await backend.upsert(A);
    await backend.upsert(B);
    await backend.upsert(C);
    db.clearLog();
    now = 2000;
    const rowsBefore = projectRows(db);
    const rowOf = (rows: ProjectRow[], id: string) => rows.find((r) => r.id === id);

    // a. one statement, outside any exclusive transaction
    const before = snapshotTransactions(db);
    await backend.upsert({ id: "a", title: "A2" });
    const writes = db.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.via).toBe("db");
    expect(INSERT_PROJECTS.test(writes[0]?.sql ?? "")).toBe(true);
    expect(transactionDelta(db, before).begun).toBe(0);

    // b. only row "a" changed
    const rowsAfter = projectRows(db);
    expect(rowOf(rowsAfter, "b")).toEqual(rowOf(rowsBefore, "b"));
    expect(rowOf(rowsAfter, "c")).toEqual(rowOf(rowsBefore, "c"));
    expect(rowOf(rowsAfter, "b")?.updated_at).toBe(1000);
    expect(rowOf(rowsAfter, "c")?.updated_at).toBe(1000);
    expect(rowOf(rowsAfter, "a")?.updated_at).toBe(2000);
    expect(rowOf(rowsAfter, "a")?.sort_order).toBe(rowOf(rowsBefore, "a")?.sort_order);
    expect(JSON.parse(rowOf(rowsAfter, "a")?.doc ?? "null")).toEqual({ id: "a", title: "A2" });

    // c. remove is one DELETE
    db.clearLog();
    const beforeRemove = snapshotTransactions(db);
    await backend.remove("c");
    expect(db.writes()).toHaveLength(1);
    expect(DELETE_PROJECTS.test(db.writes()[0]?.sql ?? "")).toBe(true);
    expect(db.writes()[0]?.via).toBe("db");
    expect(transactionDelta(db, beforeRemove).begun).toBe(0);

    // d. invalid projects are rejected before any write
    db.clearLog();
    const invalid: unknown[] = [null, [], {}, { id: "" }, { id: 5 }, { id: "\uD800" }, { id: "x\u0000y" }, "a"];
    for (const bad of invalid) {
      await expectCode(backend.upsert(bad as P), "INVALID_PROJECT");
    }
    expect(db.writes()).toEqual([]);

    // e. unserializable projects are rejected before any write
    const loadedBefore = await backend.load();
    const circular: Record<string, unknown> = { id: "cyc", title: "cycle" };
    circular.self = circular;
    const circularError = await expectCode(backend.upsert(circular as unknown as P), "UNSERIALIZABLE");
    expect((circularError as { cause?: unknown }).cause).toBeInstanceOf(Error);
    await expectCode(backend.upsert({ id: "big", title: "big", n: BigInt(10) } as unknown as P), "UNSERIALIZABLE");
    expect(db.writes()).toEqual([]);
    expect(await backend.load()).toEqual(loadedBefore);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-10: concurrent backend operations are applied in call order, a failed operation does not block later ones, and an older schemaVersion never overwrites a newer row", async () => {
    // a. FIFO
    const db = await freshDb();
    const backend = createSQLiteProjectBackend<P>(db, { now: () => NOW });
    const a1: P = { id: "a", title: "a1" };
    const b1: P = { id: "b", title: "b1" };
    const a2: P = { id: "a", title: "a2" };
    const c1: P = { id: "c", title: "c1" };
    const a3: P = { id: "a", title: "a3" };
    await Promise.all([
      backend.upsert(a1),
      backend.upsert(b1),
      backend.upsert(a2),
      backend.remove("b"),
      backend.upsert(c1),
      backend.upsert(a3),
    ]);
    expect(await backend.load()).toEqual([c1, a3]);

    // b. a load issued before an upsert does not see it
    const z: P = { id: "z", title: "Z" };
    const [list] = await Promise.all([backend.load(), backend.upsert(z)]);
    expect(list.some((p) => p.id === "z")).toBe(false);
    expect((await backend.load()).some((p) => p.id === "z")).toBe(true);

    // c. a failed operation does not block the following ones
    const db2 = await freshDb();
    const backend2 = createSQLiteProjectBackend<P>(db2, { now: () => NOW });
    const boom = new Error("insert failed");
    db2.failOn(INSERT_PROJECTS, boom);
    const settled = await Promise.allSettled([backend2.upsert(A), backend2.upsert(B), backend2.upsert(C)]);
    expect(settled.map((s) => s.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect((settled[0] as PromiseRejectedResult).reason).toBe(boom);
    expect(await backend2.load()).toEqual([C, B]);

    // d. version guard
    const db3 = await freshDb();
    const backend3 = createSQLiteProjectBackend<P>(db3, { now: () => NOW });
    await backend3.upsert({ id: "v", title: "new", schemaVersion: 3 });
    await expectCode(backend3.upsert({ id: "v", title: "old", schemaVersion: 2 }), "NEWER_VERSION");
    await expectCode(backend3.upsert({ id: "v", title: "none" }), "NEWER_VERSION");
    expect((await backend3.loadOne("v"))?.title).toBe("new");
    expect(columnOf(db3, "v", "schema_version")).toBe(3);

    // e. equal or newer versions pass; odd schemaVersion values are stored as 1
    await backend3.upsert({ id: "v", title: "same", schemaVersion: 3 });
    expect((await backend3.loadOne("v"))?.title).toBe("same");
    await backend3.upsert({ id: "v", title: "newer", schemaVersion: 4 });
    expect(columnOf(db3, "v", "schema_version")).toBe(4);
    await backend3.upsert({ id: "w0", title: "zero", schemaVersion: 0 });
    await backend3.upsert({ id: "w1", title: "fraction", schemaVersion: 1.5 });
    await backend3.upsert({ id: "w2", title: "string", schemaVersion: "2" as unknown as number });
    expect(columnOf(db3, "w0", "schema_version")).toBe(1);
    expect(columnOf(db3, "w1", "schema_version")).toBe(1);
    expect(columnOf(db3, "w2", "schema_version")).toBe(1);
  });

  it("SQ-10-f: a later operation does not start before an earlier one has finished", async () => {
    const db = await freshDb();
    const backend = createSQLiteProjectBackend<P>(db, { now: () => NOW });
    await backend.upsert(A);
    db.clearLog();

    // a database whose project SELECT stays pending until the gate opens
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const gated: SQLiteDatabaseLike = {
      execAsync: (sql) => db.execAsync(sql),
      runAsync: (sql, params) => db.runAsync(sql, params),
      getFirstAsync: (sql, params) => db.getFirstAsync(sql, params),
      getAllAsync: async <R>(sql: string, params?: SQLiteBindValue[]) => {
        if (SELECT_PROJECTS.test(sql)) await gate;
        return db.getAllAsync<R>(sql, params);
      },
      withExclusiveTransactionAsync: (task) => db.withExclusiveTransactionAsync(task),
    };
    const gatedBackend = createSQLiteProjectBackend<P>(gated, { now: () => NOW });

    const z: P = { id: "z", title: "Z" };
    const loading = gatedBackend.load();
    const saving = gatedBackend.upsert(z);
    const removing = gatedBackend.remove("a");
    await new Promise((r) => setTimeout(r, 0));
    expect(db.writes()).toEqual([]); // nothing after the pending load has been issued yet

    open();
    const [listed] = await Promise.all([loading, saving, removing]);
    expect(listed).toEqual([A]);
    expect(db.writes()).toHaveLength(2);
    expect(await backend.load()).toEqual([z]);
  });

  // -------------------------------------------------------------------------------------------
  it("SQ-11: a corrupt stored row is moved to project_quarantine atomically on load and the remaining projects are returned", async () => {
    const warn = spyWarn();
    const db = await freshDb();
    const backend = createSQLiteProjectBackend<P>(db, { now: () => NOW });
    await backend.upsert(A);
    await backend.upsert(B);
    await backend.upsert(C);
    const insertRaw = "INSERT INTO projects (id, doc, schema_version, sort_order, updated_at) VALUES (?, ?, 1, ?, ?)";
    db.seed("UPDATE projects SET doc = '{broken' WHERE id = 'b'");
    db.seed(insertRaw, ["n", "[1,2]", 10, NOW]);
    db.seed(insertRaw, ["m", '{"id":"zzz","title":"M"}', 11, NOW]);

    // a. the quarantine transaction fails: load still resolves, nothing is moved
    const boom = new Error("quarantine insert failed");
    db.failOn(INSERT_QUARANTINE, boom);
    warn.mockClear();
    const beforeFailure = snapshotTransactions(db);
    expect(await backend.load()).toEqual([C, A]);
    expect(warn).toHaveBeenCalled();
    expect(projectIds(db)).toEqual(["a", "b", "c", "m", "n"]);
    expect(countRows(db, "project_quarantine")).toBe(0);
    expect(transactionDelta(db, beforeFailure).rolledBack).toBe(1);

    // b. loadOne of a corrupt row is null
    expect(await backend.loadOne("b")).toBeNull();

    // c-d. without the fault the corrupt rows are moved in one transaction
    db.clearLog();
    const beforeMove = snapshotTransactions(db);
    expect(await backend.load()).toEqual([C, A]);
    expect(projectIds(db)).toEqual(["a", "c"]);
    const quarantine = db.inspect<QuarantineRow>("SELECT * FROM project_quarantine ORDER BY project_id ASC");
    expect(quarantine).toHaveLength(3);
    expect(quarantine.every((r) => r.source === "load" && r.reason === "ROW_CORRUPT" && r.legacy_index === null)).toBe(
      true,
    );
    expect(quarantine.map((r) => r.project_id)).toEqual(["b", "m", "n"]);
    expect(quarantine.map((r) => r.raw)).toEqual(["{broken", '{"id":"zzz","title":"M"}', "[1,2]"]);
    expect(transactionDelta(db, beforeMove).committed).toBe(1);
    const moves = db.writes().filter((s) => INSERT_QUARANTINE.test(s.sql) || DELETE_PROJECTS.test(s.sql));
    expect(moves.filter((s) => INSERT_QUARANTINE.test(s.sql))).toHaveLength(3);
    expect(moves.filter((s) => DELETE_PROJECTS.test(s.sql))).toHaveLength(3);
    expect(moves.every((s) => s.via === "txn")).toBe(true);

    // e. the next load has nothing left to do
    db.clearLog();
    expect(await backend.load()).toEqual([C, A]);
    expect(db.writes()).toEqual([]);
  });

  // -------------------------------------------------------------------------------------------
  describe("SQ-12: resolveProjectStorageBackend selects sqlite, the legacy fallback or unavailable from the sentinel and driver state, and never rejects", () => {
    const rejectingOpen = () => Promise.reject(new Error("open failed"));

    function resolveWith(mem: Mem, openDatabase: (() => Promise<SQLiteDatabaseLike>) | null) {
      const legacy = makeLegacyStub();
      const createLegacyBackend = vi.fn(() => legacy);
      const resolved = resolveProjectStorageBackend<P>({
        asyncStorage: mem,
        openDatabase,
        createLegacyBackend,
        generateId: noId,
        now: () => NOW,
      });
      return { legacy, createLegacyBackend, resolved };
    }
    const sentinelMem = (extra: Record<string, string> = {}) =>
      makeMem({ [BACKEND_SENTINEL_KEY]: BACKEND_SENTINEL_SQLITE, ...extra });

    it("SQ-12-a: no sentinel and no driver resolves to the legacy backend without writing", async () => {
      spyWarn();
      const mem = makeMem();
      const { legacy, resolved } = resolveWith(mem, null);
      expect(await resolved).toBe(legacy);
      expect(mem.setItem).not.toHaveBeenCalled();
      expect(mem.getItem.mock.calls.every(([key]) => key === BACKEND_SENTINEL_KEY)).toBe(true);
      expect(mem.getItem).toHaveBeenCalled();
    });

    it("SQ-12-b: no sentinel and a working database selects sqlite, migrates and writes the sentinel once", async () => {
      const raw = JSON.stringify([A, B]);
      const mem = legacyMem(raw);
      const db = createTestSQLiteDatabase();
      const { createLegacyBackend, resolved } = resolveWith(mem, async () => db);
      const backend = await resolved;
      expect(backend.kind).toBe("sqlite");
      expect(await backend.load()).toEqual([A, B]);
      expect(mem.setItem.mock.calls).toEqual([[BACKEND_SENTINEL_KEY, BACKEND_SENTINEL_SQLITE]]);
      expect(mem.data.get(LEGACY_PROJECTS_KEY)).toBe(raw);
      expect(createLegacyBackend).not.toHaveBeenCalled();
    });

    it("SQ-12-c: sentinel present and a migrated database selects sqlite without reading the legacy key or writing", async () => {
      const raw = JSON.stringify([A, B]);
      const { db } = await migratedDb(raw);
      const mem = sentinelMem({ [LEGACY_PROJECTS_KEY]: raw });
      const { resolved } = resolveWith(mem, async () => db.reopen());
      const backend = await resolved;
      expect(backend.kind).toBe("sqlite");
      expect(await backend.load()).toEqual([A, B]);
      expect(legacyReads(mem)).toBe(0);
      expect(mem.setItem).not.toHaveBeenCalled();
    });

    it("SQ-12-d: sentinel present and no driver is unavailable and every operation rejects with UNAVAILABLE", async () => {
      spyWarn();
      const mem = sentinelMem({ [LEGACY_PROJECTS_KEY]: JSON.stringify([A]) });
      const { createLegacyBackend, resolved } = resolveWith(mem, null);
      const backend = await resolved;
      expect(backend.kind).toBe("unavailable");
      await expectCode(backend.load(), "UNAVAILABLE");
      await expectCode(backend.loadOne("a"), "UNAVAILABLE");
      await expectCode(backend.upsert(A), "UNAVAILABLE");
      await expectCode(backend.remove("a"), "UNAVAILABLE");
      expect(createLegacyBackend).not.toHaveBeenCalled();
      expect(legacyReads(mem)).toBe(0);
      expect(mem.setItem).not.toHaveBeenCalled();
    });

    it("SQ-12-e: sentinel present and a failing open is unavailable and warns", async () => {
      const warn = spyWarn();
      const mem = sentinelMem();
      const { resolved } = resolveWith(mem, rejectingOpen);
      expect((await resolved).kind).toBe("unavailable");
      expect(warn).toHaveBeenCalled();
    });

    it("SQ-12-f: no sentinel and a failing open falls back to the legacy backend and warns", async () => {
      const warn = spyWarn();
      const mem = makeMem();
      const { legacy, resolved } = resolveWith(mem, rejectingOpen);
      expect(await resolved).toBe(legacy);
      expect(mem.setItem).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    });

    it("SQ-12-g: no sentinel and a failing migration falls back to the legacy backend and leaves the database empty", async () => {
      spyWarn();
      const mem = legacyMem(JSON.stringify([A]));
      const db = createTestSQLiteDatabase();
      db.failOn(INSERT_PROJECTS, new Error("insert failed"));
      const { legacy, resolved } = resolveWith(mem, async () => db);
      expect(await resolved).toBe(legacy);
      expect(markerRows(db)).toEqual([]);
      expect(countRows(db, "projects")).toBe(0);
      expect(mem.setItem).not.toHaveBeenCalled();
    });

    it("SQ-12-h: an unreadable sentinel without a driver is unavailable", async () => {
      spyWarn();
      const mem = makeMem();
      mem.getItem.mockImplementation(async (key: string) => {
        if (key === BACKEND_SENTINEL_KEY) throw new Error("sentinel read failed");
        return mem.data.get(key) ?? null;
      });
      const { resolved } = resolveWith(mem, null);
      expect((await resolved).kind).toBe("unavailable");
    });

    it("SQ-12-i: an unreadable sentinel with a working database selects sqlite and writes nothing", async () => {
      const mem = legacyMem(JSON.stringify([A]));
      mem.getItem.mockImplementation(async (key: string) => {
        if (key === BACKEND_SENTINEL_KEY) throw new Error("sentinel read failed");
        return mem.data.get(key) ?? null;
      });
      const { resolved } = resolveWith(mem, async () => createTestSQLiteDatabase());
      const backend = await resolved;
      expect(backend.kind).toBe("sqlite");
      expect(await backend.load()).toEqual([A]);
      expect(mem.setItem).not.toHaveBeenCalled();
    });

    it("SQ-12-j: a failing sentinel write still yields sqlite and warns", async () => {
      const warn = spyWarn();
      const mem = legacyMem(JSON.stringify([A]));
      mem.setItem.mockRejectedValue(new Error("write failed"));
      const { resolved } = resolveWith(mem, async () => createTestSQLiteDatabase());
      expect((await resolved).kind).toBe("sqlite");
      expect(warn).toHaveBeenCalled();
    });

    it("SQ-12-k: a migrated database without the sentinel repairs the sentinel and never reads the legacy key", async () => {
      const raw = JSON.stringify([A, B]);
      const { db } = await migratedDb(raw);
      const mem = legacyMem(raw);
      const { resolved } = resolveWith(mem, async () => db.reopen());
      expect((await resolved).kind).toBe("sqlite");
      expect(mem.setItem.mock.calls).toEqual([[BACKEND_SENTINEL_KEY, BACKEND_SENTINEL_SQLITE]]);
      expect(legacyReads(mem)).toBe(0);
    });

    it("SQ-12-l: an unknown non-null sentinel counts as sqlite-authoritative and is unavailable without a driver", async () => {
      spyWarn();
      const mem = makeMem({ [BACKEND_SENTINEL_KEY]: "sqlite-v9" });
      const { resolved } = resolveWith(mem, null);
      expect((await resolved).kind).toBe("unavailable");
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("SQ-13: createLazyProjectBackend gates every operation behind one resolution, memoizes a usable backend and re-resolves after an unavailable result", () => {
    const sqliteBackend = async () => createSQLiteProjectBackend<P>(await freshDb(), { now: () => NOW });

    it("SQ-13-a: kind is lazy and creating it does not resolve", async () => {
      const resolve = vi.fn(async () => sqliteBackend());
      const lazy = createLazyProjectBackend<P>(resolve);
      expect(lazy.kind).toBe("lazy");
      await new Promise((r) => setTimeout(r, 0));
      expect(resolve).not.toHaveBeenCalled();
    });

    it("SQ-13-b/c: operations issued during resolution share one resolve() and run in call order; later operations do not resolve again", async () => {
      const backend = await sqliteBackend();
      let release!: (value: ProjectStorageBackend<P>) => void;
      const gate = new Promise<ProjectStorageBackend<P>>((res) => {
        release = res;
      });
      const resolve = vi.fn(() => gate);
      const lazy = createLazyProjectBackend<P>(resolve);

      const loading = lazy.load();
      const savingA = lazy.upsert(A);
      const savingB = lazy.upsert(B);
      await new Promise((r) => setTimeout(r, 0));
      expect(resolve).toHaveBeenCalledTimes(1);

      release(backend);
      const [listed] = await Promise.all([loading, savingA, savingB]);
      expect(listed).toEqual([]);
      expect(await backend.load()).toEqual([B, A]);

      await lazy.load();
      await lazy.loadOne("a");
      await lazy.remove("zzz");
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it("SQ-13-d: an unavailable result rejects the operation with UNAVAILABLE and the next operation resolves again", async () => {
      spyWarn();
      const unavailable = await makeUnavailableBackend();
      const usable = await sqliteBackend();
      let calls = 0;
      const resolve = vi.fn(async () => (++calls === 1 ? unavailable : usable));
      const lazy = createLazyProjectBackend<P>(resolve);

      await expectCode(lazy.upsert(A), "UNAVAILABLE");
      await lazy.upsert(A);
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(await lazy.load()).toEqual([A]);
      await lazy.remove("zzz");
      expect(resolve).toHaveBeenCalledTimes(2);
    });

    it("SQ-13-e: a rejecting resolve() surfaces as UNAVAILABLE and is retried by the next operation", async () => {
      const usable = await sqliteBackend();
      let calls = 0;
      const resolve = vi.fn(async () => {
        if (++calls === 1) throw new Error("boom");
        return usable;
      });
      const lazy = createLazyProjectBackend<P>(resolve);

      await expectCode(lazy.load(), "UNAVAILABLE");
      expect(await lazy.load()).toEqual([]);
      expect(resolve).toHaveBeenCalledTimes(2);
    });

    it("SQ-13-f: an async-storage result is used as is and never re-resolved", async () => {
      const stub = makeLegacyStub([A]);
      const resolve = vi.fn(async (): Promise<ProjectStorageBackend<P>> => stub);
      const lazy = createLazyProjectBackend<P>(resolve);

      await lazy.upsert(B);
      expect(stub.upsert.mock.calls).toEqual([[B]]);
      expect(await lazy.load()).toEqual([A]);
      await lazy.loadOne("a");
      await lazy.remove("a");
      expect(stub.load).toHaveBeenCalledTimes(1);
      expect(stub.loadOne.mock.calls).toEqual([["a"]]);
      expect(stub.remove.mock.calls).toEqual([["a"]]);
      expect(resolve).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("SQ-14: createAutosaver on the sqlite backend keeps debounce, flush, tombstone, retry and unconfirmed-overlay semantics", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      expect(mockedGetItem).not.toHaveBeenCalled();
      expect(mockedSetItem).not.toHaveBeenCalled();
    });

    async function setup(seed: P[] = []) {
      const db = await freshDb();
      let now = 1000;
      const backend = createSQLiteProjectBackend<P>(db, { now: () => now });
      for (const project of seed) await backend.upsert(project);
      db.clearLog();
      return {
        db,
        backend,
        autosaver: createAutosaver<P>(500, backend),
        setNow: (value: number) => {
          now = value;
        },
      };
    }

    it("SQ-14-a: rapid edits debounce into one sqlite write with the last edit", async () => {
      const { db, backend, autosaver: s } = await setup();
      for (let i = 1; i <= 5; i++) {
        s.schedule({ id: "a", title: `t${i}` });
        await vi.advanceTimersByTimeAsync(100);
      }
      expect(db.writes()).toEqual([]);
      await vi.advanceTimersByTimeAsync(500);
      await s.flush();
      expect(db.writes()).toHaveLength(1);
      expect((await backend.loadOne("a"))?.title).toBe("t5");
    });

    it("SQ-14-b: flush writes a pending edit at once and cancels its timer", async () => {
      const { db, backend, autosaver: s } = await setup();
      s.schedule({ id: "a", title: "pending" });
      await s.flush();
      expect(db.writes()).toHaveLength(1);
      expect((await backend.loadOne("a"))?.title).toBe("pending");
      await vi.advanceTimersByTimeAsync(1000);
      await s.flush();
      expect(db.writes()).toHaveLength(1);
    });

    it("SQ-14-c: saving one project keeps the position and the other rows untouched", async () => {
      const { db, setNow, autosaver: s } = await setup([A, B, C]);
      const before = projectRows(db);
      setNow(2000);
      s.schedule({ id: "b", title: "B2" });
      await s.flush();
      expect(await s.load()).toEqual([C, { id: "b", title: "B2" }, A]);
      const after = projectRows(db);
      for (const id of ["a", "c"]) {
        expect(after.find((r) => r.id === id)).toEqual(before.find((r) => r.id === id));
      }
    });

    it("SQ-14-d: a new unsaved project is overlaid first, and stays first once saved", async () => {
      const { backend, autosaver: s } = await setup([A, B, C]);
      s.schedule({ id: "n", title: "N" });
      expect((await s.load())?.[0]).toEqual({ id: "n", title: "N" });
      await s.flush();
      expect((await s.load())?.[0]).toEqual({ id: "n", title: "N" });
      expect((await backend.load())[0]).toEqual({ id: "n", title: "N" });
    });

    it("SQ-14-e: a failed save is retried after 1000 ms, stays visible through load, and warns", async () => {
      const warn = spyWarn();
      const { db, backend, autosaver: s } = await setup([A]);
      db.failOn(INSERT_PROJECTS, new Error("disk full"));
      s.schedule({ id: "a", title: "x" });
      await expect(s.flush()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
      expect((await backend.loadOne("a"))?.title).toBe("A");
      expect(s.hasPending("a")).toBe(true);
      expect((await s.load())?.find((p) => p.id === "a")?.title).toBe("x");

      await vi.advanceTimersByTimeAsync(1000);
      await s.flush();
      expect((await backend.loadOne("a"))?.title).toBe("x");
      expect(s.hasPending("a")).toBe(false);
    });

    it("SQ-14-f: a delete tombstones the id and a later save of it is dropped", async () => {
      const { db, autosaver: s } = await setup([A, B]);
      const removing = s.remove("a");
      s.schedule({ id: "a", title: "late" });
      await Promise.all([removing, s.flush()]);
      expect(db.inspect("SELECT id FROM projects WHERE id = 'a'")).toEqual([]);
      expect(s.isRemoved("a")).toBe(true);
      expect((await s.load())?.some((p) => p.id === "a")).toBe(false);
    });

    it("SQ-14-g: a failed delete does not tombstone, keeps the row and still allows updates", async () => {
      const warn = spyWarn();
      const { db, backend, autosaver: s } = await setup([A, B, C]);
      db.failOn(DELETE_PROJECTS, new Error("delete failed"));
      await expect(s.remove("b")).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
      expect(s.isRemoved("b")).toBe(false);
      expect(projectIds(db)).toContain("b");
      s.schedule({ id: "b", title: "B3" });
      await s.flush();
      expect((await backend.loadOne("b"))?.title).toBe("B3");
    });

    it("SQ-14-h: a failed read makes load resolve null and the next load recovers", async () => {
      spyWarn();
      const { db, autosaver: s } = await setup([A]);
      db.failOn(SELECT_PROJECTS, new Error("read failed"));
      expect(await s.load()).toBeNull();
      expect(await s.load()).toEqual([A]);
    });

    it("SQ-14-i: an unavailable first resolution is retried through the save retry and the edit lands", async () => {
      const warn = spyWarn();
      const unavailable = await makeUnavailableBackend();
      const db = await freshDb();
      const usable = createSQLiteProjectBackend<P>(db, { now: () => NOW });
      let calls = 0;
      const lazy = createLazyProjectBackend<P>(async () => (++calls === 1 ? unavailable : usable));
      const s = createAutosaver<P>(500, lazy);

      s.schedule({ id: "q", title: "Q" });
      await s.flush();
      expect(db.inspect("SELECT id FROM projects WHERE id = 'q'")).toEqual([]);
      expect(warn).toHaveBeenCalled();
      expect(s.hasPending("q")).toBe(true);

      await vi.advanceTimersByTimeAsync(1000);
      await s.flush();
      expect(db.inspect("SELECT id FROM projects WHERE id = 'q'")).toEqual([{ id: "q" }]);
    });
  });

  // -------------------------------------------------------------------------------------------
  describe("SQ-15: without an injected backend the autosaver reads and writes STORAGE_KEY exactly as before, and the default platform driver reports no SQLite", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it("SQ-15-a: the legacy key and the autosave key are the same literal", () => {
      expect(LEGACY_PROJECTS_KEY).toBe(STORAGE_KEY);
      expect(STORAGE_KEY).toBe("video_editor_projects");
    });

    it("SQ-15-b: the default (web / vitest) driver reports no SQLite", () => {
      expect(SQLITE_PLATFORM_SUPPORTED).toBe(false);
      expect(getSQLiteOpener()).toBeNull();
    });

    it("SQ-15-c/d: the default autosaver produces exactly the old AsyncStorage call sequence", async () => {
      const s = createAutosaver<P>(500);
      s.schedule(A);
      await s.flush();
      expect(mockedGetItem.mock.calls).toEqual([[STORAGE_KEY]]);
      expect(mockedSetItem.mock.calls).toEqual([[STORAGE_KEY, JSON.stringify([A])]]);

      mockedGetItem.mockClear();
      mockedSetItem.mockClear();
      await s.remove("a");
      expect(mockedGetItem).toHaveBeenCalledTimes(1);
      expect(mockedSetItem).toHaveBeenCalledTimes(1);

      mockedGetItem.mockClear();
      mockedSetItem.mockClear();
      await s.remove("none");
      expect(mockedGetItem).toHaveBeenCalledTimes(1);
      expect(mockedSetItem).not.toHaveBeenCalled();

      mockedGetItem.mockClear();
      mockedSetItem.mockClear();
      await s.load();
      expect(mockedGetItem).toHaveBeenCalledTimes(1);
      expect(mockedSetItem).not.toHaveBeenCalled();
    });

    it("SQ-15-e: projectStore only touches STORAGE_KEY and never the backend sentinel", async () => {
      mockedStore.set(STORAGE_KEY, JSON.stringify([A, B]));
      mockedGetItem.mockClear();
      expect(await projectStore.load()).toEqual([A, B]);
      expect(mockedGetItem).toHaveBeenCalled();
      expect(mockedGetItem.mock.calls.every(([key]) => key === STORAGE_KEY)).toBe(true);
      expect(mockedGetItem.mock.calls.some(([key]) => key === BACKEND_SENTINEL_KEY)).toBe(false);
      expect(mockedSetItem.mock.calls.some(([key]) => key === BACKEND_SENTINEL_KEY)).toBe(false);
    });

    it("SQ-15-f: an injected backend receives the autosaver's operations and AsyncStorage stays untouched", async () => {
      const stub = makeLegacyStub([A]);
      const s = createAutosaver<P>(500, stub);

      s.schedule(B);
      await s.flush();
      expect(stub.upsert).toHaveBeenCalledTimes(1);
      expect(stub.upsert.mock.calls[0]?.[0]).toEqual(B);

      await s.remove("a");
      expect(stub.remove.mock.calls).toEqual([["a"]]);

      expect(await s.load()).toEqual([]);
      expect(stub.load).toHaveBeenCalledTimes(1);

      expect(mockedGetItem).not.toHaveBeenCalled();
      expect(mockedSetItem).not.toHaveBeenCalled();
    });
  });
});
