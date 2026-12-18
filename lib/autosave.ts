import AsyncStorage from "@react-native-async-storage/async-storage";
import {
  createLazyProjectBackend,
  LEGACY_PROJECTS_KEY,
  resolveProjectStorageBackend,
  type ProjectStorageBackend,
} from "./storage/project-storage";
import { getSQLiteOpener, SQLITE_PLATFORM_SUPPORTED } from "./storage/sqlite-driver";

export const STORAGE_KEY = LEGACY_PROJECTS_KEY;
export const AUTOSAVE_DEBOUNCE_MS = 500;

type ProjectLike = { id: string };

/** Identity of one opening of a project: re-opening (even the same id) is a new key. */
export function openKey(id: string, openRevision: number): string {
  return `${openRevision}:${id}`;
}

/**
 * Whether a change of `currentProject` should be autosaved. Ids are open keys (see openKey).
 * Opening a project (key changed, no history yet) is not an edit; a key change that
 * already has history (e.g. create + template preset batched into one render) is.
 */
export function shouldAutosave(prevId: string | null, currentId: string, pastLength: number): boolean {
  return prevId === currentId || pastLength > 0;
}

let idSeq = 0;
/** Ids seen in storage (every read) or written by any store; newProjectId never returns one. */
const knownIds = new Set<string>();
/**
 * Project id generator used for new, duplicated and repaired projects. A per-process counter
 * keeps ids unique even within the same millisecond and with equal random parts, and ids
 * known to the store are regenerated.
 */
export function newProjectId(): string {
  let id: string;
  do {
    idSeq += 1;
    id = `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}${idSeq.toString(36)}`;
  } while (knownIds.has(id));
  knownIds.add(id);
  return id;
}

function createLegacyBackend<T extends ProjectLike>(): ProjectStorageBackend<T> {
  const readList = async (): Promise<T[]> => {
    const stored = await AsyncStorage.getItem(STORAGE_KEY);
    const list: T[] = stored ? JSON.parse(stored) : [];
    for (const p of list) knownIds.add(p.id);
    return list;
  };
  const writeList = (list: T[]) => AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(list));

  return {
    kind: "async-storage",
    async upsert(project) {
      const id = project.id;
      const list = await readList();
      const idx = list.findIndex((p) => p.id === id);
      if (idx >= 0) list[idx] = project;
      else list.unshift(project);
      await writeList(list);
    },
    async remove(id) {
      const list = await readList();
      const next = list.filter((p) => p.id !== id);
      if (next.length !== list.length) await writeList(next);
    },
    async load() {
      const stored = await readList();
      const used = new Set(stored.map((p) => p.id));
      const seen = new Set<string>();
      const repaired = stored.map((p) => {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          return p;
        }
        let id = newProjectId();
        while (used.has(id)) id = newProjectId();
        used.add(id);
        const fixed = { ...p, id };
        console.warn(`Repaired duplicate project id ${p.id} -> ${fixed.id}`);
        return fixed;
      });
      if (repaired.some((p, i) => p !== stored[i])) await writeList(repaired);
      return repaired;
    },
    async loadOne(id) {
      return (await readList()).find((p) => p.id === id) ?? null;
    },
  };
}

/** Retry delays after a failed save; after the last one the edit stays pending for the next flush/edit. */
const RETRY_DELAYS_MS = [1000, 2000, 4000];

/**
 * All backend operations are queued on one promise chain. Debounced saves are keyed per project id.
 *
 * Deletion: remove(id) hides the id from load results at once and, only after the delete is
 * durably written, tombstones it and drops its pending save; later saves of a tombstoned id
 * are dropped. If the delete write fails nothing is tombstoned and pending edits are kept.
 * Only the explicit confirmed operations reject on storage failure.
 */
export function createAutosaver<T extends ProjectLike>(
  debounceMs: number = AUTOSAVE_DEBOUNCE_MS,
  backend: ProjectStorageBackend<T> = createLegacyBackend<T>(),
) {
  type Edit = { project: T; seq: number; attempt: number };
  const pending = new Map<string, Edit & { timer?: ReturnType<typeof setTimeout> }>();
  /** Highest edit seq durably written per id; older edits are never written or re-queued. */
  const writtenSeq = new Map<string, number>();
  /** Failed saves held while a delete of their id is in flight (released if the delete fails). */
  const parked = new Map<string, Edit>();
  /**
   * Latest edit per id not yet confirmed written: set on every schedule/upsert, cleared only by
   * a successful write with seq >= its seq or a committed delete of the id. load() overlays it.
   */
  const unconfirmed = new Map<string, { project: T; seq: number }>();
  let seqCounter = 0;
  const removed = new Set<string>();
  const removing = new Map<string, number>();
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (job: () => Promise<void>, confirmed = false): Promise<void> => {
    const result = chain.then(job);
    // Keep the shared queue runnable even when an individual caller needs the error.
    chain = result.catch((e) => {
      console.warn("Project storage operation failed:", e);
    });
    return confirmed ? result : chain;
  };

  const isRemoved = (id: string) => removed.has(id) || removing.has(id);

  const isStale = (e: Edit) => e.seq <= (writtenSeq.get(e.project.id) ?? 0);

  /**
   * Re-queue a failed save as pending, retried after RETRY_DELAYS_MS[attempt] (then only on
   * flush / next edit). Skipped if a newer edit was already written or is pending. While a
   * delete of the id is in flight the save is parked: dropped if the delete succeeds, re-queued
   * if it fails (the project stays stored and its latest edit is persisted).
   */
  const requeue = (e: Edit) => {
    const id = e.project.id;
    if (removed.has(id) || isStale(e) || (pending.get(id)?.seq ?? 0) > e.seq) return;
    if (removing.has(id)) {
      if ((parked.get(id)?.seq ?? 0) < e.seq) parked.set(id, e);
      return;
    }
    const prev = pending.get(id);
    if (prev) clearTimeout(prev.timer);
    const delay = RETRY_DELAYS_MS[e.attempt];
    const timer = delay === undefined ? undefined : setTimeout(() => flushOne(id), delay);
    pending.set(id, { ...e, attempt: e.attempt + 1, timer });
  };

  /** Write one edit unless its id was removed or a newer edit of it was already written. */
  const write = (e: Edit): Promise<void> =>
    enqueue(async () => {
      const id = e.project.id;
      if (removed.has(id) || isStale(e)) return;
      knownIds.add(id);
      try {
        await backend.upsert(e.project);
        writtenSeq.set(id, e.seq);
        if ((unconfirmed.get(id)?.seq ?? Infinity) <= e.seq) unconfirmed.delete(id);
        const old = pending.get(id);
        if (old && old.seq <= e.seq) {
          clearTimeout(old.timer); // superseded (e.g. an exhausted retry): release it
          pending.delete(id);
        }
      } catch (err) {
        requeue(e);
        throw err;
      }
    });

  /** Replace by id, or insert at the front. Dropped if the id was removed; retried if the write fails. */
  const upsert = (project: T): Promise<void> => {
    const seq = ++seqCounter;
    unconfirmed.set(project.id, { project, seq });
    return write({ project, seq, attempt: 0 });
  };

  /** For a fresh id only. Never overlay or retry a copy that failed to save. */
  const insertConfirmed = (project: T) => enqueue(async () => {
    const { id } = project;
    if (isRemoved(id) || unconfirmed.has(id) || await backend.loadOne(id)) {
      throw new Error("Project id already in use");
    }
    await backend.upsert(project);
    knownIds.add(id);
  }, true);

  /** Delete by id; once durably deleted, cancel its pending save and drop later saves. */
  const deleteById = (id: string, confirmed: boolean): Promise<void> => {
    removing.set(id, (removing.get(id) ?? 0) + 1);
    return enqueue(async () => {
      try {
        await backend.remove(id);
        removed.add(id);
        unconfirmed.delete(id);
        const entry = pending.get(id);
        if (entry) clearTimeout(entry.timer);
        pending.delete(id);
      } finally {
        const n = (removing.get(id) ?? 1) - 1;
        if (n > 0) removing.set(id, n);
        else removing.delete(id);
        const held = parked.get(id);
        if (n <= 0 && held) {
          parked.delete(id);
          requeue(held); // dropped if the delete succeeded (tombstoned)
        }
      }
    }, confirmed);
  };
  const remove = (id: string) => deleteById(id, false);
  const removeConfirmed = (id: string) => deleteById(id, true);

  /**
   * Read the stored list on the write queue. Duplicate ids are repaired once (first occurrence
   * kept, later ones get new ids) and the repaired list is persisted. Ids deleted or being
   * deleted are filtered out at resolution time. Unconfirmed (not yet durably written, e.g.
   * failed, retrying or in flight) edits are overlaid on the result, so callers never see a version older than
   * the latest unsaved edit. Resolves null if the read or the repair write fails (the caller
   * keeps its current list; the next load retries).
   */
  const load = async (): Promise<T[] | null> => {
    let list: T[] | null = null;
    await enqueue(async () => {
      const stored = await backend.load();
      for (const p of stored) knownIds.add(p.id);
      list = stored;
    });
    const loaded = list as T[] | null;
    if (!loaded) return null;
    const result = loaded.map((p) => unconfirmed.get(p.id)?.project ?? p);
    for (const { project } of unconfirmed.values()) if (!result.some((p) => p.id === project.id)) result.unshift(project);
    return result.filter((p) => !isRemoved(p.id));
  };

  const flushOne = (id: string) => {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    void write(entry);
  };

  /** Write all pending debounced edits now. Resolves when every queued write settles. */
  const flush = (): Promise<void> => {
    for (const id of [...pending.keys()]) flushOne(id);
    return chain;
  };

  /** Debounced per-project save. */
  const schedule = (project: T) => {
    const prev = pending.get(project.id);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => flushOne(project.id), debounceMs);
    const seq = ++seqCounter;
    unconfirmed.set(project.id, { project, seq });
    pending.set(project.id, { project, seq, attempt: 0, timer });
  };

  const hasPending = (id: string) => pending.has(id);

  return { schedule, flush, upsert, remove, insertConfirmed, removeConfirmed, load, isRemoved, hasPending };
}

/** Process-wide store used by the app. */
export const projectStore = createAutosaver<any>(
  AUTOSAVE_DEBOUNCE_MS,
  SQLITE_PLATFORM_SUPPORTED
    ? createLazyProjectBackend(() => resolveProjectStorageBackend({
        asyncStorage: AsyncStorage,
        openDatabase: getSQLiteOpener(),
        createLegacyBackend,
        generateId: newProjectId,
      }))
    : undefined,
);
