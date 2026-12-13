import {
  PROJECT_DB_NAME,
  type SQLiteBindValue,
  type SQLiteDatabaseLike,
  type SQLiteTransactionLike,
} from "./project-storage";

type ExpoSQLiteDatabase = import("expo-sqlite").SQLiteDatabase;

export const SQLITE_PLATFORM_SUPPORTED = true;

let connection: Promise<SQLiteDatabaseLike> | undefined;

function hasNulInLookupBindings(sql: string, params: SQLiteBindValue[]): boolean {
  // iOS binds text as a C string, which would match the prefix before NUL.
  return (
    /^(?:SELECT|DELETE)\b/i.test(sql.trimStart()) &&
    params.some((param) => typeof param === "string" && param.includes("\u0000"))
  );
}

function adaptExpoSQLiteQueries(db: ExpoSQLiteDatabase): SQLiteTransactionLike {
  // Expo's array overload requires an array even when there are no bindings.
  return {
    execAsync: (sql) => db.execAsync(sql),
    runAsync: (sql, params = []) =>
      hasNulInLookupBindings(sql, params)
        ? Promise.resolve({ changes: 0, lastInsertRowId: 0 })
        : db.runAsync(sql, params),
    getFirstAsync: <R>(sql: string, params: SQLiteBindValue[] = []) =>
      hasNulInLookupBindings(sql, params)
        ? Promise.resolve(null)
        : db.getFirstAsync<R>(sql, params),
    getAllAsync: <R>(sql: string, params: SQLiteBindValue[] = []) =>
      hasNulInLookupBindings(sql, params)
        ? Promise.resolve([])
        : db.getAllAsync<R>(sql, params),
  };
}

function adaptExpoSQLiteDatabase(db: ExpoSQLiteDatabase): SQLiteDatabaseLike {
  return {
    ...adaptExpoSQLiteQueries(db),
    withExclusiveTransactionAsync: async (task) => {
      let threw = false;
      let caught: unknown;
      try {
        await db.withExclusiveTransactionAsync(async (txn) => {
          try {
            await task(adaptExpoSQLiteQueries(txn));
          } catch (error: unknown) {
            threw = true;
            caught = error;
            // Expo 16.0.10 only rethrows truthy errors after rollback.
            throw error || new Error("Transaction aborted with falsy throw");
          }
        });
      } catch (error: unknown) {
        if (!threw) throw error;
      }
      if (threw) throw caught;
    },
  };
}

export function getSQLiteOpener(): (() => Promise<SQLiteDatabaseLike>) | null {
  try {
    // Metro treats this guarded dependency as optional.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require("expo-sqlite") as Partial<
      Pick<typeof import("expo-sqlite"), "openDatabaseAsync">
    >;
    const openDatabase = sqlite.openDatabaseAsync;
    if (typeof openDatabase !== "function") return null;

    return () => {
      connection ??= Promise.resolve()
        .then(() => openDatabase.call(sqlite, PROJECT_DB_NAME))
        .then(adaptExpoSQLiteDatabase)
        .catch((error: unknown) => {
          connection = undefined;
          throw error;
        });
      return connection;
    };
  } catch {
    return null;
  }
}
