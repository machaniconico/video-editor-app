import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineClip, VideoProject } from "../lib/editor-context";
import {
  buildDuplicatedProject,
  filterAndSortProjects,
  loadPinnedProjectIds,
  prunePinnedProjectIds,
  savePinnedProjectIds,
  togglePinnedProjectId,
  type ProjectSortKey,
} from "../lib/projects-hub";

const { getItem, setItem, newProjectId } = vi.hoisted(() => ({
  getItem: vi.fn<(key: string) => Promise<string | null>>(),
  setItem: vi.fn<(key: string, value: string) => Promise<void>>(),
  newProjectId: vi.fn<() => string>(),
}));

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem, setItem } }));
vi.mock("../lib/autosave", () => ({ newProjectId }));

const PIN_KEY = "video_editor_pinned_projects_v1";
const now = "2026-12-19T00:00:00.000Z";
const stamp = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;

function makeProject(id: string, overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id,
    title: id,
    videoUri: "file:///videos/main.mp4",
    thumbnailUri: "file:///videos/main.jpg",
    duration: 12.5,
    createdAt: stamp(1),
    updatedAt: stamp(2),
    trimStart: 0,
    trimEnd: 12.5,
    filter: null,
    textOverlay: null,
    textOverlays: [],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks: [],
    ...overrides,
  };
}

const projectIds = (projects: readonly VideoProject[]) => projects.map(({ id }) => id);

beforeEach(() => {
  getItem.mockReset().mockResolvedValue(null);
  setItem.mockReset().mockResolvedValue(undefined);
  newProjectId.mockReset().mockReturnValue("new-id");
});

describe("project search and sort", () => {
  it("searches titles by normalized, trimmed, case-insensitive substring", () => {
    const first = makeProject("first", { title: "旅行　ＶＬＯＧ Cafe\u0301" });
    const second = makeProject("second", { title: "家族 vlog" });
    const other = makeProject("other", { videoUri: "file:///vlog.mp4" });
    const projects = [first, second, other];

    expect(filterAndSortProjects(projects, { query: "　vLoG CAFÉ  " })).toEqual([first]);
    expect(filterAndSortProjects(projects, { query: " ＶｌｏＧ " })).toEqual([first, second]);
    expect(filterAndSortProjects(projects, { query: "　 " })).toEqual(projects);
    expect(filterAndSortProjects(projects, { query: "no match" })).toEqual([]);
  });

  const sortCases: { sortBy: ProjectSortKey | undefined; expected: string[] }[] = [
    { sortBy: undefined, expected: ["beta", "alpha", "alpha-tie"] },
    { sortBy: "updatedDesc", expected: ["beta", "alpha", "alpha-tie"] },
    { sortBy: "createdDesc", expected: ["alpha-tie", "alpha", "beta"] },
    { sortBy: "titleAsc", expected: ["alpha", "alpha-tie", "beta"] },
    { sortBy: "durationDesc", expected: ["alpha", "beta", "alpha-tie"] },
  ];

  it.each(sortCases)("sorts by $sortBy while retaining input and project objects", ({ sortBy, expected }) => {
    const beta = Object.freeze(makeProject("beta", { title: "Beta", updatedAt: stamp(4), duration: 10 }));
    const alpha = Object.freeze(makeProject("alpha", { title: "Alpha", createdAt: stamp(2), duration: 20 }));
    const tie = Object.freeze(makeProject("alpha-tie", { title: "Alpha", createdAt: stamp(3), duration: 5 }));
    const projects = Object.freeze([beta, alpha, tie]);

    const result = filterAndSortProjects(projects, { sortBy });

    expect(projectIds(result)).toEqual(expected);
    expect(projectIds(projects)).toEqual(["beta", "alpha", "alpha-tie"]);
    for (const project of result) {
      expect(project).toBe(projects.find(({ id }) => id === project.id));
    }
  });

  const numericSortKeys: ProjectSortKey[] = ["updatedDesc", "createdDesc", "durationDesc"];

  it.each(numericSortKeys)("sorts invalid %s values last and keeps ties ordered within each pin group", (sortBy) => {
    const projects = [
      makeProject("p-invalid-1", { createdAt: "invalid", updatedAt: "invalid", duration: Infinity }),
      makeProject("regular-1"),
      makeProject("p-valid-1"),
      makeProject("p-invalid-2", { createdAt: "", updatedAt: "", duration: NaN }),
      makeProject("regular-invalid", { createdAt: "invalid", updatedAt: "invalid", duration: -Infinity }),
      makeProject("p-valid-2"),
      makeProject("regular-2"),
    ];
    const pinnedIds = new Set(["p-valid-2", "p-invalid-2", "p-valid-1", "p-invalid-1"]);

    expect(projectIds(filterAndSortProjects(projects, { sortBy, pinnedIds }))).toEqual([
      "p-valid-1", "p-valid-2", "p-invalid-1", "p-invalid-2", "regular-1", "regular-2", "regular-invalid",
    ]);
  });

  it("combines pinned-only filtering with title search and sort", () => {
    const projects = [
      makeProject("p-short", { title: "旅行 A", duration: 1 }),
      makeProject("u-long", { title: "旅行 B", duration: 99 }),
      makeProject("p-long", { title: "旅行 C", duration: 2 }),
      makeProject("p-other", { title: "料理", duration: 8 }),
    ];
    const pinnedIds = new Set(["p-short", "p-long", "p-other", "stale"]);

    expect(projectIds(filterAndSortProjects(projects, {
      query: "旅行", sortBy: "durationDesc", pinnedIds, pinnedOnly: true,
    }))).toEqual(["p-long", "p-short"]);
    expect(filterAndSortProjects(projects, { pinnedOnly: true, pinnedIds: new Set() })).toEqual([]);
  });
});

describe("project pins", () => {
  it("toggles and prunes pins without modifying input pins or projects", () => {
    const pinned = new Set(["a", "stale"]);
    const projects = Object.freeze([makeProject("a"), makeProject("b")]);
    const added = togglePinnedProjectId(pinned, "b");
    const removed = togglePinnedProjectId(added, "a");
    const pruned = prunePinnedProjectIds(added, projects);

    expect(added).toEqual(new Set(["a", "stale", "b"]));
    expect(removed).toEqual(new Set(["stale", "b"]));
    expect(pruned).toEqual(new Set(["a", "b"]));
    expect(pinned).toEqual(new Set(["a", "stale"]));
    expect(projectIds(projects)).toEqual(["a", "b"]);
    expect(added).not.toBe(pinned);
    expect(removed).not.toBe(added);
    expect(pruned).not.toBe(added);
    expect(prunePinnedProjectIds(pruned, projects)).not.toBe(pruned);
  });

  it.each([null, "{broken json", "null", '"a"', '{"id":"a"}'])("ignores invalid stored pin payload %s", async (raw) => {
    getItem.mockResolvedValue(raw);

    await expect(loadPinnedProjectIds()).resolves.toEqual(new Set());
    expect(getItem).toHaveBeenCalledWith(PIN_KEY);
    expect(setItem).not.toHaveBeenCalled();
  });

  it("round-trips only nonblank string IDs as a JSON array", async () => {
    getItem.mockResolvedValue('["a",7,"b","a","",null,{},[]," "]');
    const loaded = await loadPinnedProjectIds();
    expect(loaded).toEqual(new Set(["a", "b"]));

    await savePinnedProjectIds(loaded);

    expect(setItem).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledWith(PIN_KEY, '["a","b"]');
  });

  it("reports storage errors to the caller and supports a later retry", async () => {
    const readError = new Error("storage unavailable");
    const writeError = new Error("disk full");
    getItem.mockRejectedValueOnce(readError);
    setItem.mockRejectedValueOnce(writeError);

    await expect(loadPinnedProjectIds()).rejects.toBe(readError);
    await expect(savePinnedProjectIds(new Set(["a"]))).rejects.toBe(writeError);
    await expect(savePinnedProjectIds(new Set(["a"]))).resolves.toBeUndefined();
    expect(setItem).toHaveBeenLastCalledWith(PIN_KEY, '["a"]');
  });
});

describe("project duplication", () => {
  it("gives the copy a fresh ID and timestamps and clones nested data without changing media URIs", () => {
    const clip: TimelineClip = {
      id: "clip", sourceUri: "file:///videos/alternate.mp4", name: "Alternate", duration: 12,
      trimStart: 1, trimEnd: 8, timelineOffset: 2, speed: 0.5, volume: 0.8,
      crop: { top: 5, right: 0, bottom: 0, left: 0 },
    };
    const source = makeProject("source", {
      title: "旅行 Vlog",
      frameLayout: "pip",
      frameSlots: [{ id: "slot", videoUri: clip.sourceUri, thumbnailUri: null, duration: 12 }],
      voiceOvers: [{ uri: "file:///sounds/voice.wav", startTime: 1, duration: 2, volume: 0.5 }],
      tracks: [{
        id: "track", type: "video", label: "Main", clips: [clip],
        isMuted: false, isSolo: false, volume: 1, color: "#abcdef",
      }],
    });
    const existingIds = new Set(["occupied"]);
    newProjectId.mockReturnValueOnce(source.id).mockReturnValueOnce("occupied");

    const copy = buildDuplicatedProject(source, existingIds, now);

    expect(copy).toEqual({ ...source, id: "new-id", title: "旅行 Vlog (コピー)", createdAt: now, updatedAt: now });
    expect(newProjectId).toHaveBeenCalledTimes(3);
    expect(existingIds).toEqual(new Set(["occupied"]));
    expect(copy.tracks).not.toBe(source.tracks);
    expect(copy.tracks[0]).not.toBe(source.tracks[0]);
    expect(copy.tracks[0].clips[0].crop).not.toBe(clip.crop);
    expect(copy.frameSlots[0]).not.toBe(source.frameSlots[0]);
    expect(copy.voiceOvers?.[0]).not.toBe(source.voiceOvers?.[0]);
    expect(source).toMatchObject({ id: "source", title: "旅行 Vlog", createdAt: stamp(1), updatedAt: stamp(2) });
  });

  it("increments the Japanese copy suffix when duplicating an existing copy", () => {
    const original = makeProject("source", { title: "旅行 Vlog" });
    const first = buildDuplicatedProject(original, new Set(), now);
    newProjectId.mockReturnValueOnce("second-id");
    const second = buildDuplicatedProject(first, new Set([original.id]), now);
    newProjectId.mockReturnValueOnce("third-id");
    const third = buildDuplicatedProject(second, new Set([original.id, first.id]), now);

    expect([first.title, second.title, third.title]).toEqual([
      "旅行 Vlog (コピー)", "旅行 Vlog (コピー) 2", "旅行 Vlog (コピー) 3",
    ]);
  });
});
