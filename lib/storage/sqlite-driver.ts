import type { SQLiteDatabaseLike } from "./project-storage";

export const SQLITE_PLATFORM_SUPPORTED = false;

export function getSQLiteOpener(): (() => Promise<SQLiteDatabaseLike>) | null {
  return null;
}
