import { describe, it, expect } from "vitest";
import { editorReducer, type VideoProject } from "../lib/editor-context";
import { extractWorkAreaRange } from "../lib/work-area-edit";

// Test the editor context types and logic
describe("Editor Context", () => {
  it("commits a work area extract and range clear in one undo step", () => {
    const workArea = { inPoint: 0, outPoint: 4, loop: true };
    const project: VideoProject = {
      id: "project", title: "Project", videoUri: "file:///video.mp4", thumbnailUri: null,
      duration: 30, createdAt: "", updatedAt: "", trimStart: 0, trimEnd: 20, speed: 1,
      filter: null, textOverlay: null, textOverlays: [], bgmTrack: null, frameLayout: "single", frameSlots: [],
      workArea,
      tracks: [{
        id: "video", type: "video", label: "Video", volume: 1, isMuted: false, isSolo: false, color: "#fff",
        clips: [{
          id: "clip", name: "Clip", sourceUri: "file:///video.mp4", duration: 30,
          volume: 1, timelineOffset: 0, trimStart: 0, trimEnd: 20, speed: 1,
        }],
      }],
    };
    const start: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [],
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    };
    const before = editorReducer(start, { type: "SYNC_CURRENT_PROJECT", payload: { title: "Renamed" }, at: 1000 });
    const { tracks } = extractWorkAreaRange(project.tracks, workArea);
    const edited = editorReducer(before, { type: "SYNC_CURRENT_PROJECT", payload: { tracks, workArea: undefined } });
    expect(edited.past).toHaveLength(before.past.length + 1);
    expect(edited.currentProject).toMatchObject({ trimStart: 4, trimEnd: 20, speed: 1 });
    expect(edited.currentProject?.tracks).toBe(tracks);
    expect(edited.currentProject?.workArea).toBeUndefined();

    const undone = editorReducer(edited, { type: "UNDO" });
    expect(undone.currentProject).toBe(before.currentProject);
    expect(undone.currentProject?.tracks).toBe(project.tracks);
    expect(undone.currentProject?.workArea).toBe(workArea);
  });

  it("should create a valid VideoProject structure", () => {
    const now = new Date().toISOString();
    const project = {
      id: "proj_123_abc",
      title: "プロジェクト 1",
      videoUri: "file:///test/video.mp4",
      thumbnailUri: null,
      duration: 30,
      createdAt: now,
      updatedAt: now,
      trimStart: 0,
      trimEnd: 30,
      filter: null,
      textOverlay: null,
      bgmTrack: null,
      speed: 1.0,
    };

    expect(project.id).toBeTruthy();
    expect(project.title).toBe("プロジェクト 1");
    expect(project.duration).toBe(30);
    expect(project.trimStart).toBe(0);
    expect(project.trimEnd).toBe(30);
    expect(project.speed).toBe(1.0);
    expect(project.filter).toBeNull();
    expect(project.textOverlay).toBeNull();
    expect(project.bgmTrack).toBeNull();
  });

  it("should create a valid filter object", () => {
    const filter = {
      id: "sepia",
      name: "セピア",
      intensity: 80,
    };

    expect(filter.id).toBe("sepia");
    expect(filter.name).toBe("セピア");
    expect(filter.intensity).toBeGreaterThanOrEqual(0);
    expect(filter.intensity).toBeLessThanOrEqual(100);
  });

  it("should create a valid text overlay object", () => {
    const textOverlay = {
      text: "Hello World",
      fontSize: 24,
      color: "#FFFFFF",
      position: "bottom" as const,
      bold: false,
      italic: false,
    };

    expect(textOverlay.text).toBe("Hello World");
    expect(textOverlay.fontSize).toBe(24);
    expect(textOverlay.color).toBe("#FFFFFF");
    expect(["top", "center", "bottom"]).toContain(textOverlay.position);
  });

  it("should create a valid BGM track object", () => {
    const bgmTrack = {
      id: "pop1",
      title: "Happy Vibes",
      category: "ポップ",
      uri: "",
      duration: 120,
      volume: 0.7,
    };

    expect(bgmTrack.id).toBe("pop1");
    expect(bgmTrack.title).toBe("Happy Vibes");
    expect(bgmTrack.volume).toBeGreaterThanOrEqual(0);
    expect(bgmTrack.volume).toBeLessThanOrEqual(1);
  });

  it("should validate trim range is within duration", () => {
    const duration = 60;
    const trimStart = 5;
    const trimEnd = 45;

    expect(trimStart).toBeGreaterThanOrEqual(0);
    expect(trimEnd).toBeLessThanOrEqual(duration);
    expect(trimEnd).toBeGreaterThan(trimStart);
  });

  it("should validate speed range", () => {
    const validSpeeds = [0.25, 0.5, 1.0, 1.5, 2.0, 3.0];
    
    validSpeeds.forEach((speed) => {
      expect(speed).toBeGreaterThanOrEqual(0.25);
      expect(speed).toBeLessThanOrEqual(3.0);
    });
  });

  it("should format time correctly", () => {
    const formatTime = (seconds: number): string => {
      const m = Math.floor(seconds / 60);
      const s = Math.floor(seconds % 60);
      const ms = Math.floor((seconds % 1) * 10);
      return `${m}:${String(s).padStart(2, "0")}.${ms}`;
    };

    expect(formatTime(0)).toBe("0:00.0");
    expect(formatTime(30)).toBe("0:30.0");
    expect(formatTime(65.5)).toBe("1:05.5");
    expect(formatTime(120)).toBe("2:00.0");
  });

  it("should generate unique project IDs", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const id = `proj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      ids.add(id);
    }
    // All IDs should be unique
    expect(ids.size).toBe(100);
  });
});
