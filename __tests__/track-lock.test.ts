import { describe, expect, it } from "vitest";
import { editorReducer, type TimelineTrack, type VideoProject } from "../lib/editor-context";
import {
  countLockedTracks, filterEditableTracks, isTrackLocked, partitionUnlockedClipIds, toggleTrackLock, unlockAllTracks,
} from "../lib/track-lock";
import { splitClipAtPlayhead } from "../lib/timeline-seek";
import { applySlide, beginSlide } from "../lib/timeline-slide";
import { applySlip, captureSlip, getSlipBlockReason } from "../lib/timeline-slip";
import { copyClipAttributes, pasteAttributesToTracks } from "../lib/clip-attributes";
import {
  applyTrackSelection, batchDeleteClips, batchDuplicateClips, batchSetClipSpeed,
  batchSetClipVolume, batchShiftClips,
} from "../lib/multi-select";
import { parseProjectBackup, serializeProjectBackup } from "../lib/project-backup";

function row(id: string, clipId: string): TimelineTrack {
  return {
    id, label: id, type: "video", color: "#fff", volume: 1, isMuted: false, isSolo: false,
    clips: [{ id: clipId, name: clipId, sourceUri: "file:///main.mp4", duration: 10,
      trimStart: 1, trimEnd: 5, speed: 1, timelineOffset: 2, volume: 1 }],
  };
}

const tracks = [{ ...row("v1", "a"), isLocked: true }, row("v2", "b")];
const selected = new Set(["a", "b", "missing"]);

describe("track lock", () => {
  it("toggles only the target, retains clip references and removes the property on unlock", () => {
    const next = toggleTrackLock(tracks, "v2");
    expect(next[0]).toBe(tracks[0]);
    expect(next[1]).not.toBe(tracks[1]);
    expect(next[1].clips).toBe(tracks[1].clips);
    expect(isTrackLocked(next[1])).toBe(true);
    expect(isTrackLocked(tracks[1])).toBe(false);
    expect(toggleTrackLock(next, "v2")).toStrictEqual(tracks);
    expect(toggleTrackLock(tracks, "missing")).toBe(tracks);
    expect(filterEditableTracks(tracks)).toEqual([tracks[1]]);
    expect(partitionUnlockedClipIds(tracks, selected)).toEqual({ locked: new Set(["a"]), unlocked: new Set(["b"]) });
  });

  it("counts and unlocks only locked tracks, preserving clips and audio flags", () => {
    const rows = [...tracks, { ...row("v3", "c"), isLocked: true, isMuted: true, isSolo: true }];
    expect(countLockedTracks(rows)).toBe(2);
    const result = unlockAllTracks(rows);
    expect(result.unlockedCount).toBe(2);
    expect(countLockedTracks(result.tracks)).toBe(0);
    expect(result.tracks[1]).toBe(rows[1]);
    for (const i of [0, 2]) {
      expect(rows[i].isLocked).toBe(true);
      expect(result.tracks[i]).toStrictEqual({ ...rows[i], isLocked: false });
      expect(result.tracks[i].clips).toBe(rows[i].clips);
    }
  });

  it("preserves the input array when there are no locks", () => {
    for (const rows of [[], [tracks[1], { ...tracks[0], isLocked: false }]]) {
      expect(countLockedTracks(rows)).toBe(0);
      const result = unlockAllTracks(rows);
      expect(result.unlockedCount).toBe(0);
      expect(result.tracks).toBe(rows);
    }
  });

  it("restores all locks in one undo step", () => {
    const rows = toggleTrackLock(tracks, "v2");
    const project = { id: "p", tracks: rows } as VideoProject;
    const start: Parameters<typeof editorReducer>[0] = {
      projects: [project], currentProject: project, past: [], future: [],
      isLoading: false, activePanel: "none", historyRevision: 0, openRevision: 1, projectsRevision: 0, lastSyncAt: null,
    };
    const edited = editorReducer(start, { type: "UPDATE_TRACKS", updater: prev => unlockAllTracks(prev).tracks });
    expect(edited.past).toHaveLength(1);
    expect(edited.currentProject?.tracks.map(isTrackLocked)).toEqual([false, false]);
    expect(editorReducer(edited, { type: "UNDO" }).currentProject?.tracks).toBe(rows);
  });

  it("never splits a protected clip, even at a valid source time", () => {
    expect(splitClipAtPlayhead(tracks, "v1", "a", 4)).toBe(tracks);
    const next = splitClipAtPlayhead(tracks, "v2", "b", 4);
    expect(next[0]).toBe(tracks[0]);
    expect(next[1].clips).toHaveLength(2);
  });

  it("skips locked rows for ripple delete and duplicate", () => {
    const removed = batchDeleteClips(tracks, selected, { ripple: true });
    expect(removed.deletedCount).toBe(1);
    expect(removed.tracks[0]).toBe(tracks[0]);
    expect(removed.tracks[1].clips).toEqual([]);
    const copied = batchDuplicateClips(tracks, selected);
    expect(copied.duplicatedCount).toBe(1);
    expect(copied.tracks[0]).toBe(tracks[0]);
    expect(copied.tracks[1].clips[1]).toMatchObject({ timelineOffset: 6, name: "b" });
    const repeated = batchDuplicateClips(copied.tracks, selected);
    expect(new Set(repeated.tracks[1].clips.map(c => c.id)).size).toBe(3);
    expect(tracks[1].clips).toHaveLength(1);
  });

  it("applies speed, volume and move only to unlocked clips", () => {
    const speed = batchSetClipSpeed(tracks, selected, 2);
    const volume = batchSetClipVolume(tracks, selected, 0);
    const move = batchShiftClips(tracks, selected, 1);
    expect([speed.updatedCount, volume.updatedCount, move.movedCount]).toEqual([1, 1, 1]);
    for (const result of [speed, volume, move]) expect(result.tracks[0]).toBe(tracks[0]);
    expect(speed.tracks[1].clips[0].speed).toBe(2);
    expect(volume.tracks[1].clips[0].volume).toBe(0);
    expect(move.tracks[1].clips[0].timelineOffset).toBe(3);
    expect(tracks[1].clips[0]).toMatchObject({ speed: 1, volume: 1, timelineOffset: 2 });
  });

  it("preserves array identity for protected-only selections", () => {
    const ids = new Set(["a"]);
    expect(batchDeleteClips(tracks, ids).tracks).toBe(tracks);
    expect(batchDuplicateClips(tracks, ids).tracks).toBe(tracks);
    expect(batchSetClipSpeed(tracks, ids, 2).tracks).toBe(tracks);
    expect(batchSetClipVolume(tracks, ids, 0).tracks).toBe(tracks);
    expect(batchShiftClips(tracks, ids, 1).tracks).toBe(tracks);
  });

  it("scopes attribute paste by track even with repeated clip IDs", () => {
    const rows = [tracks[0], row("v2", "a")];
    const copied = copyClipAttributes({ ...rows[0].clips[0], volume: 0 });
    const result = pasteAttributesToTracks(rows, selected, copied, ["audio"]);
    expect(result.updatedCount).toBe(1);
    expect(result.tracks[0]).toBe(rows[0]);
    expect(result.tracks[1].clips[0].volume).toBe(0);
    const scoped = applyTrackSelection(rows, new Map([["v1", selected]]), () => {
      throw new Error("Locked track reached the edit callback");
    });
    expect(scoped.tracks).toBe(rows);
  });

  it("blocks slip and slide at start and rechecks at commit", () => {
    const open = toggleTrackLock(tracks, "v1");
    const slide = beginSlide(open, "v1", "a");
    const snapshot = captureSlip(open, "v1", "a");
    if (!slide.ok || !snapshot) throw new Error("Invalid gesture fixture");
    expect(beginSlide(tracks, "v1", "a")).toEqual({ ok: false, reason: "locked" });
    expect(getSlipBlockReason(tracks, "v1", "a")).toBe("locked");
    expect(applySlide(tracks, { session: slide.session, timelineOffset: 3 })).toBe(tracks);
    expect(applySlip(tracks, { snapshot, sourceDelta: 1 })).toBe(tracks);
  });

  it("round-trips true, leaves legacy tracks alone and drops invalid or unlocked flags", () => {
    const project = { id: "p", title: "Test", videoUri: "file:///main.mp4", duration: 10, tracks } as VideoProject;
    const json = serializeProjectBackup(project);
    const backup = JSON.parse(json);
    expect(backup.project.tracks[1]).not.toHaveProperty("isLocked");
    for (const flag of [undefined, false, "true", 1, null]) {
      backup.project.tracks[1].isLocked = flag;
      const result = parseProjectBackup(JSON.stringify(backup));
      if (!result.ok) throw new Error("Backup rejected");
      expect(result.project.tracks[0].isLocked).toBe(true);
      expect(result.project.tracks[1]).not.toHaveProperty("isLocked");
      expect(JSON.parse(serializeProjectBackup(backup.project)).project.tracks[1]).not.toHaveProperty("isLocked");
    }
  });
});
