/**
 * Test driver for Track 3B (SQLite project storage): wraps the REAL `node:sqlite`
 * `DatabaseSync` into `SQLiteDatabaseLike`, with rules that are stricter than a device
 * (SPEC §8.1 T-0..T-9). Statements are really executed by the SQL engine; nothing here
 * interprets SQL.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  SQLiteBindValue,
  SQLiteDatabaseLike,
  SQLiteRunResult,
  SQLiteTransactionLike,
} from "../../lib/storage/project-storage";

export type LoggedStatement = {
  sql: string;
  params: SQLiteBindValue[];
  via: "db" | "txn";
  method: "exec" | "run" | "getFirst" | "getAll";
};

export type TestSQLiteDatabase = SQLiteDatabaseLike & {
  readonly log: LoggedStatement[]; // BEGIN / COMMIT / ROLLBACK are not included
  readonly transactions: { begun: number; committed: number; rolledBack: number };
  clearLog(): void; // empties `log` only
  writes(): LoggedStatement[]; // the part of `log` for which isWriteStatement is true
  failOn(pattern: RegExp, error: Error, opts?: { skip?: number; times?: number }): void;
  inspect<R>(sql: string, params?: SQLiteBindValue[]): R[]; // raw read: no log, no fault injection, no T-2
  seed(sql: string, params?: SQLiteBindValue[]): void; // raw write (arranging preconditions)
  reopen(): TestSQLiteDatabase; // new connection to the same file (simulates a restart)
  close(): void;
};

// ---- minimal local typing of node:sqlite (SPEC U-3) -------------------------------------
type NodeSqliteRow = Record<string, unknown>;
type NodeSqliteStatement = {
  run(...params: SQLiteBindValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: SQLiteBindValue[]): NodeSqliteRow | undefined;
  all(...params: SQLiteBindValue[]): NodeSqliteRow[];
};
type NodeSqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): NodeSqliteStatement;
  close(): void;
};
type NodeSqliteModule = { DatabaseSync: new (location: string) => NodeSqliteDatabase };

/** T-0: obtained through process.getBuiltinModule (not the Vite resolver). Missing = failure, never skip. */
function loadNodeSqlite(): NodeSqliteModule {
  const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  if (typeof getBuiltin !== "function") {
    throw new Error("process.getBuiltinModule is unavailable: node:sqlite needs Node >= 22.13");
  }
  const mod = getBuiltin.call(process, "node:sqlite") as NodeSqliteModule | undefined;
  if (!mod || typeof mod.DatabaseSync !== "function") {
    throw new Error("node:sqlite is unavailable: Node >= 22.13 is required");
  }
  return mod;
}

// ---- T-7 -------------------------------------------------------------------------------
const WRITE_KEYWORD = /^(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
const USER_VERSION_ASSIGNMENT = /^PRAGMA\s+user_version\s*=/i;

function stripLeadingNoise(sql: string): string {
  let rest = sql;
  for (;;) {
    const trimmed = rest.replace(/^\s+/, "");
    if (trimmed.startsWith("--")) {
      const newline = trimmed.indexOf("\n");
      rest = newline < 0 ? "" : trimmed.slice(newline + 1);
    } else if (trimmed.startsWith("/*")) {
      const end = trimmed.indexOf("*/");
      rest = end < 0 ? "" : trimmed.slice(end + 2);
    } else {
      return trimmed;
    }
  }
}

export function isWriteStatement(sql: string): boolean {
  const head = stripLeadingNoise(sql);
  return WRITE_KEYWORD.test(head) || USER_VERSION_ASSIGNMENT.test(head);
}

// ---- registry for cleanup ----------------------------------------------------------------
const liveConnections = new Set<{ close(): void }>();
const tempDirectories = new Set<string>();

export function cleanupTestDatabases(): void {
  for (const connection of [...liveConnections]) {
    try {
      connection.close();
    } catch {
      // already closed
    }
  }
  liveConnections.clear();
  for (const dir of tempDirectories) fs.rmSync(dir, { recursive: true, force: true });
  tempDirectories.clear();
}

// ---- driver ------------------------------------------------------------------------------
type FailureRule = { pattern: RegExp; error: Error; skip: number; times: number };
type Method = LoggedStatement["method"];
type TransactionContext = { ended: boolean };

function plainRow<R>(row: NodeSqliteRow): R {
  return { ...row } as R; // node:sqlite rows may have a null prototype
}

function assertBindable(params: readonly unknown[]): void {
  for (const value of params) {
    if (typeof value !== "string" && typeof value !== "number" && value !== null) {
      throw new TypeError(`Unsupported bind value (${typeof value}): only string | number | null are allowed`);
    }
  }
}

function openConnection(file: string): TestSQLiteDatabase {
  const { DatabaseSync } = loadNodeSqlite();
  const raw = new DatabaseSync(file);
  const log: LoggedStatement[] = [];
  const transactions = { begun: 0, committed: 0, rolledBack: 0 };
  const rules: FailureRule[] = [];
  let closed = false;
  let transactionActive = false;

  const injectFailure = (sql: string): void => {
    for (const rule of rules) {
      if (rule.times <= 0) continue;
      rule.pattern.lastIndex = 0;
      const matches = rule.pattern.test(sql);
      rule.pattern.lastIndex = 0;
      if (!matches) continue;
      if (rule.skip > 0) {
        rule.skip -= 1;
        return;
      }
      rule.times -= 1;
      throw rule.error;
    }
  };

  // T-6: an async function without timers: every call settles through microtasks only.
  const issue = async <R>(
    via: "db" | "txn",
    context: TransactionContext | null,
    method: Method,
    sql: string,
    params: SQLiteBindValue[] | undefined,
    execute: (bind: SQLiteBindValue[]) => R,
  ): Promise<R> => {
    if (closed) throw new Error("test database is closed");
    if (via === "txn") {
      if (!context || context.ended) throw new Error("transaction has already ended");
    } else if (transactionActive) {
      throw new Error("database is locked"); // T-2: db.* while a transaction runs
    }
    const bind = params ?? [];
    assertBindable(bind); // T-5
    log.push({ sql, params: [...bind], via, method });
    injectFailure(sql); // T-4: rejected without executing
    return execute(bind);
  };

  const surface = (via: "db" | "txn", context: TransactionContext | null): SQLiteTransactionLike => ({
    execAsync: (sql) =>
      issue(via, context, "exec", sql, undefined, () => {
        raw.exec(sql);
      }),
    runAsync: (sql, params) =>
      issue(via, context, "run", sql, params, (bind): SQLiteRunResult => {
        const result = raw.prepare(sql).run(...bind);
        return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) }; // T-8
      }),
    getFirstAsync: <R>(sql: string, params?: SQLiteBindValue[]) =>
      issue(via, context, "getFirst", sql, params, (bind) => {
        const row = raw.prepare(sql).get(...bind);
        return row === undefined ? null : plainRow<R>(row);
      }),
    getAllAsync: <R>(sql: string, params?: SQLiteBindValue[]) =>
      issue(via, context, "getAll", sql, params, (bind) => raw.prepare(sql).all(...bind).map((row) => plainRow<R>(row))),
  });

  const database: TestSQLiteDatabase = {
    ...surface("db", null),

    async withExclusiveTransactionAsync(task) {
      if (closed) throw new Error("test database is closed");
      // T-2: nested or concurrent exclusive transactions are rejected; the running one stays intact.
      if (transactionActive) throw new Error("database is locked");
      transactionActive = true;
      const context: TransactionContext = { ended: false };
      try {
        raw.exec("BEGIN IMMEDIATE");
        transactions.begun += 1;
        try {
          await task(surface("txn", context));
        } catch (error) {
          context.ended = true; // T-3
          raw.exec("ROLLBACK");
          transactions.rolledBack += 1;
          throw error; // the very same error object
        }
        context.ended = true; // T-3
        try {
          raw.exec("COMMIT");
        } catch (commitError) {
          raw.exec("ROLLBACK");
          transactions.rolledBack += 1;
          throw commitError;
        }
        transactions.committed += 1;
      } finally {
        context.ended = true;
        transactionActive = false;
      }
    },

    log,
    transactions,
    clearLog() {
      log.length = 0;
    },
    writes() {
      return log.filter((entry) => isWriteStatement(entry.sql));
    },
    failOn(pattern, error, opts) {
      rules.push({ pattern, error, skip: opts?.skip ?? 0, times: opts?.times ?? 1 });
    },
    inspect<R>(sql: string, params?: SQLiteBindValue[]): R[] {
      return raw.prepare(sql).all(...(params ?? [])).map((row) => plainRow<R>(row));
    },
    seed(sql, params) {
      if (!params || params.length === 0) raw.exec(sql);
      else raw.prepare(sql).run(...params);
    },
    reopen() {
      return openConnection(file);
    },
    close() {
      if (closed) return;
      closed = true;
      liveConnections.delete(database);
      raw.close();
    },
  };

  liveConnections.add(database);
  return database;
}

/** T-1: a file database in a fresh temp directory (":memory:" would not use WAL). */
export function createTestSQLiteDatabase(): TestSQLiteDatabase {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sq3b-"));
  tempDirectories.add(directory);
  return openConnection(path.join(directory, "projects.db"));
}
