import { PROJECT_DB_NAME, type SQLiteDatabaseLike } from "./project-storage";

export const SQLITE_PLATFORM_SUPPORTED = true;

let connection: Promise<SQLiteDatabaseLike> | undefined;

export function getSQLiteOpener(): (() => Promise<SQLiteDatabaseLike>) | null {
  try {
    // Metro treats this guarded dependency as optional.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require("expo-sqlite") as {
      openDatabaseAsync?: (name: string) => Promise<SQLiteDatabaseLike>;
    };
    const openDatabase = sqlite.openDatabaseAsync;
    if (typeof openDatabase !== "function") return null;

    return () => {
      connection ??= Promise.resolve()
        .then(() => openDatabase.call(sqlite, PROJECT_DB_NAME))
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
