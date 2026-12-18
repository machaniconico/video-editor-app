import AsyncStorage from "@react-native-async-storage/async-storage";
import { newProjectId } from "./autosave";
import type { VideoProject } from "./editor-context";

export type ProjectSortKey = "updatedDesc" | "createdDesc" | "titleAsc" | "durationDesc";

type ProjectFilters = {
  query?: string;
  sortBy?: ProjectSortKey;
  pinnedOnly?: boolean;
  pinnedIds?: ReadonlySet<string>;
};

const normalize = (value: string) => value.normalize("NFKC").trim().toLowerCase();

export function filterAndSortProjects(
  projects: readonly VideoProject[],
  { query = "", sortBy = "updatedDesc", pinnedOnly, pinnedIds }: ProjectFilters = {},
): VideoProject[] {
  const search = normalize(query);
  const pinned = (p: VideoProject) => pinnedIds?.has(p.id) ?? false;
  const value = (p: VideoProject) => {
    if (sortBy === "durationDesc") return p.duration;
    return Date.parse(sortBy === "createdDesc" ? p.createdAt : p.updatedAt);
  };
  return projects.filter((p) =>
    (!pinnedOnly || pinned(p)) && (!search || normalize(p.title).includes(search))
  ).sort((a, b) => {
    if (pinned(a) !== pinned(b)) return pinned(a) ? -1 : 1;
    if (sortBy === "titleAsc") return a.title.localeCompare(b.title, "ja");
    const left = value(a);
    const right = value(b);
    if (!Number.isFinite(left)) return Number.isFinite(right) ? 1 : 0;
    return Number.isFinite(right) ? right - left : -1;
  });
}

const PIN_KEY = "video_editor_pinned_projects_v1";
const validId = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0;

export async function loadPinnedProjectIds(): Promise<Set<string>> {
  const raw = await AsyncStorage.getItem(PIN_KEY);
  if (!raw) return new Set();
  try {
    const ids: unknown = JSON.parse(raw);
    return new Set(Array.isArray(ids) ? ids.filter(validId) : []);
  } catch {
    return new Set();
  }
}

export async function savePinnedProjectIds(ids: ReadonlySet<string>): Promise<void> {
  await AsyncStorage.setItem(PIN_KEY, JSON.stringify([...ids].filter(validId)));
}

export function togglePinnedProjectId(ids: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(ids);
  if (next.has(id)) next.delete(id);
  else if (validId(id)) next.add(id);
  return next;
}

export function prunePinnedProjectIds(ids: ReadonlySet<string>, projects: readonly VideoProject[]): Set<string> {
  const existingIds = new Set(projects.map((p) => p.id));
  return new Set([...ids].filter((id) => existingIds.has(id)));
}

// VideoProject is plain data. Hermes may lack structuredClone.
function clone<T>(value: T): T {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
  }
  return value;
}

export function buildDuplicatedProject(
  source: VideoProject, existingIds: ReadonlySet<string>, nowIso: string,
): VideoProject {
  let id = newProjectId();
  while (id === source.id || existingIds.has(id)) id = newProjectId();
  const suffix = / \(コピー\)(?: (\d+))?$/;
  const title = suffix.test(source.title)
    ? source.title.replace(suffix, (_, n) => ` (コピー) ${Number(n ?? 1) + 1}`)
    : `${source.title} (コピー)`;
  return { ...clone(source), id, title, createdAt: nowIso, updatedAt: nowIso };
}
