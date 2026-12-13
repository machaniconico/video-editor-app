import Module, { createRequire } from "node:module";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import type { SQLiteDatabase, SQLiteRunResult } from "expo-sqlite";
import {
  PROJECT_DB_NAME,
  type SQLiteDatabaseLike,
  type SQLiteRunResult as StorageRunResult,
  type SQLiteTransactionLike,
} from "../lib/storage/project-storage";

const nodeRequire = createRequire(import.meta.url);
const expoEntry = nodeRequire.resolve("expo-sqlite");
let previousModule: NodeJS.Module | undefined;

beforeEach(() => {
  vi.resetModules();
  previousModule = nodeRequire.cache[expoEntry];
});

afterEach(() => {
  if (previousModule) {
    nodeRequire.cache[expoEntry] = previousModule;
  } else {
    delete nodeRequire.cache[expoEntry];
  }
});

async function loadNativeDriver(expoExports: object) {
  // The native driver uses CommonJS require, which bypasses Vitest's import mocks.
  const mockModule = new Module(expoEntry);
  mockModule.exports = expoExports;
  mockModule.loaded = true;
  nodeRequire.cache[expoEntry] = mockModule;
  return import("../lib/storage/sqlite-driver.native");
}

function mockQueries(id: string) {
  const row = { id };
  const runResult: SQLiteRunResult = { changes: 1, lastInsertRowId: 42 };
  return {
    execAsync: vi
      .fn<SQLiteDatabase["execAsync"]>()
      .mockResolvedValue(undefined),
    runAsync: vi.fn<SQLiteDatabase["runAsync"]>().mockResolvedValue(runResult),
    getFirstAsync: vi
      .fn<SQLiteDatabase["getFirstAsync"]>()
      .mockResolvedValue(row),
    getAllAsync: vi
      .fn<SQLiteDatabase["getAllAsync"]>()
      .mockResolvedValue([row]),
  };
}

async function getOpener(expoExports: object) {
  const driver = await loadNativeDriver(expoExports);
  expect(driver.SQLITE_PLATFORM_SUPPORTED).toBe(true);
  const opener = driver.getSQLiteOpener();
  if (!opener) throw new Error("Expected the native SQLite opener");
  return opener;
}

describe("native SQLite driver contract", () => {
  it("exposes the storage contract and forwards database queries and results", async () => {
    const rawDb = mockQueries("db");
    const open = await getOpener({
      openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
    });
    const db = await open();

    type ExpoTask = Parameters<
      SQLiteDatabase["withExclusiveTransactionAsync"]
    >[0];
    type ExpoTransaction = Parameters<ExpoTask>[0];
    type QueryMethod = keyof SQLiteTransactionLike;
    expectTypeOf(db).toEqualTypeOf<SQLiteDatabaseLike>();
    expectTypeOf<ReturnType<SQLiteDatabase["runAsync"]>>().toEqualTypeOf<
      Promise<SQLiteRunResult>
    >();
    expectTypeOf<SQLiteRunResult>().toMatchTypeOf<StorageRunResult>();
    expectTypeOf<Pick<ExpoTransaction, QueryMethod>>().toEqualTypeOf<
      Pick<SQLiteDatabase, QueryMethod>
    >();

    const bindings = ["db", 7, null];
    await expect(
      db.execAsync("CREATE TABLE example (id TEXT)"),
    ).resolves.toBeUndefined();
    await expect(
      db.runAsync("INSERT INTO example VALUES (?, ?, ?)", bindings),
    ).resolves.toEqual({
      changes: 1,
      lastInsertRowId: 42,
    });
    await expect(
      db.getFirstAsync<{ id: string }>("SELECT id WHERE id = ?", ["db"]),
    ).resolves.toEqual({ id: "db" });
    await expect(
      db.getAllAsync<{ id: string }>("SELECT id FROM example"),
    ).resolves.toEqual([{ id: "db" }]);

    expect(rawDb.execAsync.mock.calls).toEqual([
      ["CREATE TABLE example (id TEXT)"],
    ]);
    expect(rawDb.runAsync.mock.calls).toEqual([
      ["INSERT INTO example VALUES (?, ?, ?)", bindings],
    ]);
    expect(rawDb.getFirstAsync.mock.calls).toEqual([
      ["SELECT id WHERE id = ?", ["db"]],
    ]);
    expect(rawDb.getAllAsync.mock.calls).toEqual([
      ["SELECT id FROM example", []],
    ]);
    expect(rawDb.runAsync.mock.contexts[0]).toBe(rawDb);
  });

  it("forwards exclusive transaction queries through Expo's transaction connection", async () => {
    const rawTxn = mockQueries("txn");
    rawTxn.getFirstAsync.mockResolvedValueOnce(null);
    const rawDb = {
      ...mockQueries("db"),
      withExclusiveTransactionAsync: vi.fn(
        async (task: (txn: typeof rawTxn) => Promise<void>) => {
          await task(rawTxn);
        },
      ),
    };
    const open = await getOpener({
      openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
    });
    const db = await open();

    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync("PRAGMA user_version = 1");
      await expect(txn.runAsync("DELETE FROM example")).resolves.toEqual({
        changes: 1,
        lastInsertRowId: 42,
      });
      await expect(
        txn.getFirstAsync<{ id: string }>("SELECT id FROM example"),
      ).resolves.toBeNull();
      await expect(
        txn.getAllAsync<{ id: string }>("SELECT id WHERE id = ?", ["txn"]),
      ).resolves.toEqual([{ id: "txn" }]);
    });

    expect(rawDb.withExclusiveTransactionAsync).toHaveBeenCalledOnce();
    expect(rawDb.withExclusiveTransactionAsync.mock.contexts[0]).toBe(rawDb);
    expect(rawTxn.execAsync.mock.calls).toEqual([["PRAGMA user_version = 1"]]);
    expect(rawTxn.runAsync.mock.calls).toEqual([["DELETE FROM example", []]]);
    expect(rawTxn.getFirstAsync.mock.calls).toEqual([
      ["SELECT id FROM example", []],
    ]);
    expect(rawTxn.getAllAsync.mock.calls).toEqual([
      ["SELECT id WHERE id = ?", ["txn"]],
    ]);
    expect(rawTxn.runAsync.mock.contexts[0]).toBe(rawTxn);
    expect(rawDb.execAsync).not.toHaveBeenCalled();
    expect(rawDb.runAsync).not.toHaveBeenCalled();
    expect(rawDb.getFirstAsync).not.toHaveBeenCalled();
    expect(rawDb.getAllAsync).not.toHaveBeenCalled();
  });

  it.each([0, "", false, null, undefined, new Error("boom")])(
    "rolls back and rejects with the original thrown value %o",
    async (thrown) => {
      const rawTxn = mockQueries("txn");
      const nativeCatch = vi.fn<(error: unknown) => void>();
      const rawDb = {
        ...mockQueries("db"),
        async withExclusiveTransactionAsync(
          task: (txn: typeof rawTxn) => Promise<void>,
        ) {
          let error: unknown;
          await rawTxn.execAsync("BEGIN");
          try {
            await task(rawTxn);
            await rawTxn.execAsync("COMMIT");
          } catch (caught: unknown) {
            nativeCatch(caught);
            await rawTxn.execAsync("ROLLBACK");
            error = caught;
          }
          // Expo 16.0.10 only propagates truthy errors after rollback.
          if (error) throw error;
        },
      };
      const open = await getOpener({
        openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
      });
      const db = await open();

      const transaction = db.withExclusiveTransactionAsync(async () => {
        throw thrown;
      });

      await expect(transaction).rejects.toBe(thrown);
      expect(rawTxn.execAsync.mock.calls).toEqual([["BEGIN"], ["ROLLBACK"]]);
      expect(nativeCatch.mock.calls).toEqual([[thrown || expect.any(Error)]]);
    },
  );

  it("preserves an Expo commit error after a successful task", async () => {
    const error = new Error("COMMIT failed");
    const rawTxn = mockQueries("txn");
    const rawDb = {
      ...mockQueries("db"),
      async withExclusiveTransactionAsync(
        task: (txn: typeof rawTxn) => Promise<void>,
      ) {
        await task(rawTxn);
        throw error;
      },
    };
    const open = await getOpener({
      openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
    });
    const db = await open();
    const task = vi.fn().mockResolvedValue(undefined);

    await expect(db.withExclusiveTransactionAsync(task)).rejects.toBe(error);
    expect(task).toHaveBeenCalledOnce();
  });

  it("skips native SELECT and DELETE with NUL bindings on both connections", async () => {
    const rawTxn = mockQueries("a");
    const rawDb = {
      ...mockQueries("a"),
      async withExclusiveTransactionAsync(
        task: (txn: typeof rawTxn) => Promise<void>,
      ) {
        await task(rawTxn);
      },
    };
    const open = await getOpener({
      openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
    });
    const db = await open();

    async function checkQueries(queries: SQLiteTransactionLike) {
      const bindings = [7, "a\u0000b"];
      const select = " \n select id FROM projects WHERE version = ? AND id = ?";
      const remove = "\t DeLeTe FROM projects WHERE version = ? AND id = ?";

      await expect(queries.runAsync(remove, bindings)).resolves.toEqual({
        changes: 0,
        lastInsertRowId: 0,
      });
      await expect(queries.getFirstAsync(select, bindings)).resolves.toBeNull();
      await expect(queries.getAllAsync(select, bindings)).resolves.toEqual([]);
    }

    await checkQueries(db);
    await db.withExclusiveTransactionAsync(checkQueries);

    for (const raw of [rawDb, rawTxn]) {
      expect(raw.runAsync).not.toHaveBeenCalled();
      expect(raw.getFirstAsync).not.toHaveBeenCalled();
      expect(raw.getAllAsync).not.toHaveBeenCalled();
    }
  });

  it("forwards an INSERT with a NUL in the quarantine raw binding", async () => {
    const rawDb = mockQueries("db");
    const open = await getOpener({
      openDatabaseAsync: vi.fn().mockResolvedValue(rawDb),
    });
    const db = await open();
    const sql = "INSERT INTO quarantine (raw) VALUES (?)";
    const bindings = ["a\u0000b"];

    await expect(db.runAsync(sql, bindings)).resolves.toEqual({
      changes: 1,
      lastInsertRowId: 42,
    });
    expect(rawDb.runAsync.mock.calls).toEqual([[sql, bindings]]);
  });

  it("opens lazily and shares one connection across concurrent and later calls", async () => {
    const openDatabaseAsync = vi.fn().mockResolvedValue(mockQueries("db"));
    const driver = await loadNativeDriver({ openDatabaseAsync });
    const firstOpener = driver.getSQLiteOpener();
    const secondOpener = driver.getSQLiteOpener();
    if (!firstOpener || !secondOpener)
      throw new Error("Expected both native SQLite openers");
    expect(openDatabaseAsync).not.toHaveBeenCalled();

    const pending = firstOpener();
    expect(secondOpener()).toBe(pending);
    const connection = await pending;
    expect(await secondOpener()).toBe(connection);
    expect(openDatabaseAsync.mock.calls).toEqual([[PROJECT_DB_NAME]]);
  });

  it("propagates an open rejection and caches the next successful open", async () => {
    const error = new Error("Unable to open SQLite");
    const openDatabaseAsync = vi
      .fn()
      .mockRejectedValueOnce(error)
      .mockResolvedValueOnce(mockQueries("db"));
    const open = await getOpener({ openDatabaseAsync });

    const failed = open();
    expect(open()).toBe(failed);
    await expect(failed).rejects.toBe(error);
    const retried = open();
    expect(retried).not.toBe(failed);
    const connection = await retried;
    expect(await open()).toBe(connection);
    expect(openDatabaseAsync.mock.calls).toEqual([
      [PROJECT_DB_NAME],
      [PROJECT_DB_NAME],
    ]);
  });

  it("returns null when openDatabaseAsync is unavailable", async () => {
    const driver = await loadNativeDriver({});
    expect(driver.getSQLiteOpener()).toBeNull();
  });
});
