import { describe, expect, it } from "vitest";

import {
  createDefaultTracks,
  editorReducer,
  type TextOverlay,
  type VideoProject,
} from "../lib/editor-context";
import { deriveEditorState, isSameValue, mirrorProjectUpdates, stagedEditsOverwrittenBy } from "../lib/editor-sync";
import { applySnsTemplate, SNS_STYLE_TEMPLATES } from "../lib/sns-templates";

const template = SNS_STYLE_TEMPLATES[0];

const caption: TextOverlay = {
  id: "caption-1",
  text: "こんにちは",
  fontSize: 20,
  color: "#000000",
  position: "bottom",
  bold: false,
  italic: false,
  x: 50,
  y: 80,
  rotation: 0,
  startTime: 0,
  endTime: 2,
  isCaption: true,
};

function makeProject(): VideoProject {
  const tracks = createDefaultTracks("file:///a.mp4", 10);
  tracks[0].clips.push({ ...tracks[0].clips[0], id: "second", timelineOffset: 10 });
  return {
    id: "p1",
    title: "t",
    videoUri: "file:///a.mp4",
    thumbnailUri: null,
    duration: 20,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    trimStart: 0,
    trimEnd: 10,
    filter: null,
    textOverlay: null,
    textOverlays: [caption],
    bgmTrack: null,
    speed: 1,
    frameLayout: "single",
    frameSlots: [],
    tracks,
    aspectRatio: "16:9",
  };
}

const initialState = (project: VideoProject) =>
  editorReducer(
    {
      projects: [project],
      currentProject: null,
      isLoading: false,
      activePanel: "none",
      past: [],
      future: [],
      historyRevision: 0,
      openRevision: 0,
      projectsRevision: 0,
      lastSyncAt: null,
    },
    { type: "SET_CURRENT_PROJECT", payload: project },
  );

describe("one-tap template apply", () => {
  it("is reverted by a single undo and restored by a single redo", () => {
    const project = makeProject();
    const updates = applySnsTemplate(project, template, { includeTitleCard: true });
    const applied = editorReducer(initialState(project), { type: "UPDATE_CURRENT_PROJECT", payload: updates });
    expect(applied.past).toHaveLength(1);
    expect(applied.currentProject?.aspectRatio).toBe(template.aspectRatio);

    const undone = editorReducer(applied, { type: "UNDO" });
    expect(undone.currentProject).toBe(project);
    expect(undone.past).toHaveLength(0);

    const redone = editorReducer(undone, { type: "REDO" });
    expect(redone.currentProject).toBe(applied.currentProject);
  });

  it("mirrors the same local state that reopening the applied project would derive", () => {
    const project = makeProject();
    const updates = applySnsTemplate(project, template, { includeTitleCard: true });
    const mirrored = mirrorProjectUpdates(deriveEditorState(project), updates);
    expect(isSameValue(mirrored, deriveEditorState({ ...project, ...updates }))).toBe(true);
  });

  it("drops a staged custom LUT when the template sets the look", () => {
    const local = {
      ...deriveEditorState(makeProject()),
      selectedFilter: "custom-lut",
      selectedCustomLutData: "AAAA",
      customLutName: "mine",
    };
    const next = mirrorProjectUpdates(local, { filter: template.filter });
    expect(next.selectedFilter).toBe(template.filter?.id);
    expect(next).not.toHaveProperty("selectedCustomLutData");
    expect(next).not.toHaveProperty("customLutName");
  });

  it("keeps staged values for fields the updates do not carry", () => {
    const local = { ...deriveEditorState(makeProject()), selectedBgm: "pop1", textInput: "下書き" };
    const next = mirrorProjectUpdates(local, { aspectRatio: "1:1" });
    expect(next).toEqual(local);
  });

  it("sees a second apply of the same template as no change", () => {
    const project = makeProject();
    const once = { ...project, ...applySnsTemplate(project, template, { includeTitleCard: true }) };
    const again = applySnsTemplate(once, template, { includeTitleCard: true });
    for (const [key, value] of Object.entries(again)) {
      expect(isSameValue(value, once[key as keyof VideoProject])).toBe(true);
    }
  });

  it("compares plain data deeply, ignoring key order and undefined keys", () => {
    expect(isSameValue({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1, c: undefined })).toBe(true);
    expect(isSameValue([1], [1, undefined])).toBe(false);
    expect(isSameValue([], {})).toBe(false);
    expect(isSameValue({ a: null }, { a: 0 })).toBe(false);
  });
});

describe("blocker6: staged panel edits on re-apply", () => {
  const filterName = (id: string) => id;
  const applied = () => {
    const project = makeProject();
    return { ...project, ...applySnsTemplate(project, template) };
  };

  it("is a no-op only when both the project and the staged panels already match", () => {
    const project = applied();
    const local = deriveEditorState(project);
    expect(stagedEditsOverwrittenBy(local, project, applySnsTemplate(project, template), filterName)).toBeNull();
  });

  it("commits staged look / loudness edits as their own undo step before re-applying", () => {
    const project = applied();
    const local = {
      ...deriveEditorState(project),
      selectedFilter: "lut-mine",
      selectedCustomLutData: "AAAA",
      customLutName: "mine",
      colorAdj: { ...deriveEditorState(project).colorAdj, saturation: -40 },
      loudnessTarget: "broadcast" as const,
    };
    const updates = applySnsTemplate(project, template);
    // The project alone already matches the template.
    for (const [key, value] of Object.entries(updates)) {
      expect(isSameValue(value, project[key as keyof VideoProject])).toBe(true);
    }
    const commit = stagedEditsOverwrittenBy(local, project, updates, filterName);
    expect(commit).not.toBeNull();
    expect(commit?.filter).toEqual({ id: "lut-mine", name: "mine", intensity: local.filterIntensity, customLutData: "AAAA" });
    expect(commit?.colorAdjustments?.saturation).toBe(-40);
    expect(commit?.loudnessSettings?.target).toBe("broadcast");

    const committed = editorReducer(initialState(project), { type: "UPDATE_CURRENT_PROJECT", payload: commit! });
    const reapplied = editorReducer(committed, { type: "UPDATE_CURRENT_PROJECT", payload: updates });
    expect(reapplied.past).toHaveLength(2);
    expect(deriveEditorState(reapplied.currentProject!).selectedFilter).toBe(template.filter?.id);
    const undone = editorReducer(reapplied, { type: "UNDO" });
    const restored = deriveEditorState(undone.currentProject!);
    expect(restored.selectedCustomLutData).toBe("AAAA");
    expect(restored.colorAdj.saturation).toBe(-40);
    expect(restored.loudnessTarget).toBe("broadcast");
  });

  it("does not commit staged fields the template leaves alone", () => {
    const project = applied();
    const local = { ...deriveEditorState(project), loudnessTarget: "broadcast" as const };
    const updates = applySnsTemplate(project, template, { applyLoudness: false });
    expect(stagedEditsOverwrittenBy(local, project, updates, filterName)).toBeNull();
  });
});
