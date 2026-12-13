import type { VideoProject } from "./editor-context";
import { cleanInterchangeText, interchangeFps, interchangeMarkers, interchangeTracks } from "./interchange-timeline";

function lineText(value: string): string {
  return cleanInterchangeText(value.replace(/[\t\r\n\u0085\u2028\u2029]+/gu, " ")).trim();
}

function timecode(frames: number, fps: number): string {
  // CMX timecode wraps at 24 hours, which would silently place events at the wrong time.
  if (frames >= 24 * 3600 * fps) throw new RangeError("EDL は 24 時間以上のタイムラインに対応していません。");
  const seconds = Math.floor(frames / fps);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frames % fps]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

const locatorColors: Record<string, string> = {
  "#FF3B30": "RED",
  "#FF9500": "YELLOW",
  "#FFD60A": "YELLOW",
  "#34C759": "GREEN",
  "#007AFF": "BLUE",
  "#AF52DE": "MAGENTA",
  "#FF2D55": "RED",
};

export function generateEdl(project: VideoProject, options?: { fps?: number; title?: string }): string {
  const fps = interchangeFps(options?.fps);
  const tc = (frames: number) => timecode(frames, fps);
  const lines = [`TITLE: ${lineText(options?.title ?? project.title) || "Untitled"}`, "FCM: NON-DROP FRAME", ""];
  const tracks = interchangeTracks(project, fps);
  const primary = tracks.find((track) => track.type === "video");
  // Audible video clips carry their sound on audio channel 1 ("B" = V + A), so audio tracks start at A2.
  const firstAudio = primary?.clips.some((clip) => clip.audio) ? 2 : 1;
  const audio = tracks.filter((track) => track.type !== "video").slice(0, 5 - firstAudio);
  const selected = [...(primary ? [primary] : []), ...audio];
  const events = selected.flatMap((track) => {
    const audioIndex = audio.indexOf(track) + firstAudio;
    return track.clips.flatMap((clip, index) => {
      const channel = track === primary ? (clip.audio ? "B" : "V") : audioIndex === 1 ? "A" : `A${audioIndex}`;
      const previous = track.clips[index - 1];
      const main = { clip, previous, channel, video: track === primary };
      // A dissolve between clips with different audibility runs on V only, so the audible clip's sound gets its own A cut.
      return track === primary && previous && clip.transition > 0 && clip.audio && !previous.audio
        ? [main, { clip, previous: undefined, channel: "A", video: false }]
        : [main];
    });
  }).sort((a, b) => a.clip.offset - b.clip.offset);
  if (events.length > 999) throw new RangeError("EDL のイベント数が上限（999件）を超えています。クリップ数を減らしてください。");

  // A reel must identify the same media throughout the EDL, even when names collide.
  const reels = new Map<string, string>();
  const usedReels = new Set(["BL", "BLACK", "AX"]);
  for (const { clip } of events) {
    if (reels.has(clip.uri)) continue;
    const stem = lineText(clip.name).replace(/\.[^.]+$/, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    let reel = stem.slice(0, 8);
    for (let suffix = reels.size + 1; !reel || usedReels.has(reel); suffix++) {
      reel = `${(stem || "REEL").slice(0, 8 - String(suffix).length)}${suffix}`;
    }
    reels.set(clip.uri, reel);
    usedReels.add(reel);
  }

  events.forEach(({ clip, previous, channel, video }, index) => {
    const event = String(index + 1).padStart(3, "0");
    const row = (reel: string, edit: string, sourceIn: number, sourceOut: number, recordOut: number, rowChannel = channel) =>
      `${event}  ${reel.padEnd(8)} ${rowChannel.padEnd(5)} ${edit.padEnd(5)} ${tc(sourceIn)} ${tc(sourceOut)} ${tc(clip.offset)} ${tc(recordOut)}`;
    const reel = reels.get(clip.uri)!;
    const frames = clip.transition;
    const sourceStart = clip.reversed ? clip.sourceOut - 1 : clip.sourceIn;
    // CMX event rows keep the record span; M2 supplies the actual playback rate.
    const sourceEnd = sourceStart + clip.length;
    // Sped-up or reversed clips can reach past 24 hours on the source axis even when the
    // record-span source timecodes stay below it, and the dissolve's outgoing frame is separate.
    const limit = 24 * 3600 * fps;
    const outgoingFrame = video && previous && frames > 0
      ? (previous.reversed ? Math.max(0, previous.sourceIn - 1) : previous.sourceOut)
      : 0;
    // The outgoing clip keeps advancing at its playback rate through the dissolve, so its end can cross the limit too.
    const outgoingEnd = video && previous && frames > 0 && !previous.reversed
      ? previous.sourceOut + Math.ceil(frames * Math.max(previous.speed, (previous.sourceOut - previous.sourceIn) / previous.length))
      : 0;
    if ([clip.sourceIn, clip.sourceOut, sourceStart, sourceEnd, clip.offset, clip.offset + clip.length, outgoingFrame, outgoingEnd]
      .some((value) => value >= limit)) {
      throw new RangeError("EDL は 24 時間以上のタイムラインに対応していません。");
    }
    const motion = clip.speed !== 1 || clip.reversed
      ? `M2   ${reel.padEnd(8)} ${(fps * clip.speed * (clip.reversed ? -1 : 1)).toFixed(3)} ${tc(sourceStart)}`
      : null;
    if (video && previous && frames > 0) {
      // The outgoing clip keeps playing through the dissolve: a reversed clip continues one frame
      // before its first source frame (already played), a forward clip continues at its exclusive end.
      const outgoing = previous.reversed ? Math.max(0, previous.sourceIn - 1) : previous.sourceOut;
      const previousReel = reels.get(previous.uri)!;
      // Both sides of the dissolve must agree on audibility; otherwise "B" would unmute the silent clip (or "V" drop audio).
      const dissolveChannel = previous.audio === clip.audio ? channel : "V";
      lines.push(row(previousReel, "C", outgoing, outgoing, clip.offset, dissolveChannel));
      if (previous.speed !== 1 || previous.reversed) {
        const rate = fps * previous.speed * (previous.reversed ? -1 : 1);
        lines.push(`M2   ${previousReel.padEnd(8)} ${rate.toFixed(3)} ${tc(outgoing)}`);
      }
      lines.push(row(reel, `D ${String(frames).padStart(3, "0")}`, sourceStart, sourceEnd, clip.offset + clip.length, dissolveChannel));
      if (motion) lines.push(motion);
      lines.push(`* FROM CLIP NAME: ${lineText(previous.name)}`);
      lines.push(`* TO CLIP NAME: ${lineText(clip.name)}`);
    } else {
      lines.push(row(reel, "C", sourceStart, sourceEnd, clip.offset + clip.length));
      if (motion) lines.push(motion);
      lines.push(`* FROM CLIP NAME: ${lineText(clip.name)}`);
    }
    lines.push(`* SOURCE FILE: ${lineText(clip.uri)}`, "");
  });

  for (const marker of interchangeMarkers(project, fps)) {
    const color = locatorColors[marker.color?.toUpperCase()] ?? "WHITE";
    lines.push(`* LOC: ${tc(marker.frame)} ${color} ${lineText(marker.label)}`.trimEnd());
  }
  return lines.join("\r\n").trimEnd() + "\r\n";
}
