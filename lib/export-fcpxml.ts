import type { VideoProject } from "./editor-context";
import {
  cleanInterchangeText,
  interchangeFps,
  interchangeMarkers,
  interchangeTracks,
  type InterchangeClip,
} from "./interchange-timeline";
import { resolveOutputSize } from "./render-plan/size";

const xmlEntities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

function escapeXml(value: string): string {
  return cleanInterchangeText(value).replace(/[&<>"']/g, (character) => xmlEntities[character]);
}

function dimension(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

const dissolveName = "Cross Dissolve";
const dissolveUid = "FxPlug:4731E73A-8DAC-4113-9A30-AE85B1761265";

interface StoryItem {
  offset: number;
  length: number;
  clip?: InterchangeClip;
  connected: string[];
  markers: string[];
}

export function generateFcpxml(project: VideoProject, options?: { fps?: number; width?: number; height?: number }): string {
  const fps = interchangeFps(options?.fps);
  const defaults = resolveOutputSize(project.aspectRatio, "high");
  const width = dimension(options?.width, defaults.width);
  const height = dimension(options?.height, defaults.height);
  const time = (frames: number) => frames === 0 ? "0s" : `${frames}/${fps}s`;
  const title = escapeXml(project.title).trim() || "Untitled";
  const tracks = interchangeTracks(project, fps);
  const primary = tracks.find((track) => track.type === "video");
  const markers = interchangeMarkers(project, fps);

  const assets = new Map<string, { id: string; name: string; duration: number; video: boolean; audio: boolean }>();
  let duration = 0;
  for (const track of tracks) {
    for (const clip of track.clips) {
      const asset = assets.get(clip.uri) ?? {
        id: `r${assets.size + 2}`, name: clip.name, duration: 0, video: false, audio: false,
      };
      asset.duration = Math.max(asset.duration, clip.sourceLength);
      asset.video ||= track.type === "video";
      asset.audio ||= clip.audio;
      assets.set(clip.uri, asset);
      duration = Math.max(duration, clip.offset + clip.length);
    }
  }
  const lastMarker = markers[markers.length - 1];
  if (lastMarker) duration = Math.max(duration, lastMarker.frame + 1);

  const story: StoryItem[] = [];
  let cursor = 0;
  for (const clip of primary?.clips ?? []) {
    if (clip.offset > cursor) {
      story.push({ offset: cursor, length: clip.offset - cursor, connected: [], markers: [] });
    }
    story.push({ offset: clip.offset, length: clip.length, clip, connected: [], markers: [] });
    cursor = clip.offset + clip.length;
  }
  if (duration > cursor) {
    story.push({ offset: cursor, length: duration - cursor, connected: [], markers: [] });
  }

  function clipXml(clip: InterchangeClip, offset: number, children: string[], lane?: number): string {
    const isAudio = lane !== undefined && lane < 0;
    const srcEnable = isAudio ? ' srcEnable="audio"' : clip.audio ? "" : ' srcEnable="video"';
    const laneAttrs = `${lane === undefined ? "" : ` lane="${lane}"`}${srcEnable}`;
    const start = clip.sourceIn;
    const attrs = `ref="${assets.get(clip.uri)!.id}" name="${escapeXml(clip.name)}" offset="${time(offset)}" start="${time(start)}" duration="${time(clip.length)}"${laneAttrs}`;
    const content: string[] = [];
    if (clip.speed !== 1 || clip.reversed) {
      const [first, last] = clip.reversed ? [clip.sourceOut, clip.sourceIn] : [clip.sourceIn, clip.sourceOut];
      content.push(
        "<timeMap>",
        `<timept time="${time(start)}" value="${time(first)}" interp="linear"/>`,
        `<timept time="${time(start + clip.length)}" value="${time(last)}" interp="linear"/>`,
        "</timeMap>",
      );
    }
    // DTD order: timeMap, then adjust-volume, then anchored items and markers.
    if (clip.audio && clip.volume > 0 && Math.abs(clip.volume - 1) > 1e-4) {
      content.push(`<adjust-volume amount="${(20 * Math.log10(clip.volume)).toFixed(2)}dB"/>`);
    }
    content.push(...children);
    return content.length ? `<asset-clip ${attrs}>\n${content.join("\n")}\n</asset-clip>` : `<asset-clip ${attrs}/>`;
  }

  function anchorItems<T extends { frame: number }>(items: T[], add: (host: StoryItem, item: T, local: number) => void) {
    let hostIndex = 0;
    for (const item of items) {
      while (item.frame >= story[hostIndex].offset + story[hostIndex].length) hostIndex++;
      const host = story[hostIndex];
      // Anchored items use the parent clip's local time coordinates.
      add(host, item, item.frame - host.offset + (host.clip?.sourceIn ?? 0));
    }
  }

  let audioLane = 0;
  let videoLane = 0;
  const connected = tracks.filter((track) => track !== primary).flatMap((track) => {
    const lane = track.type === "video" ? ++videoLane : --audioLane;
    return track.clips.map((clip) => ({ clip, lane, frame: clip.offset }));
  }).sort((a, b) => a.frame - b.frame);
  anchorItems(connected, (host, { clip, lane }, local) => host.connected.push(clipXml(clip, local, [], lane)));
  anchorItems(markers, (host, marker, local) => {
    host.markers.push(`<marker start="${time(local)}" duration="${time(1)}" value="${escapeXml(marker.label)}"/>`);
  });

  const resources = [`<format id="r1" frameDuration="${time(1)}" width="${width}" height="${height}"/>`];
  if ([...assets.values()].some((asset) => !asset.video)) {
    resources.push('<format id="audio-format" name="FFFrameRateUndefined"/>');
  }
  for (const [uri, asset] of assets) {
    const video = asset.video ? ' hasVideo="1" format="r1"' : ' format="audio-format"';
    const audio = asset.audio ? ' hasAudio="1" audioSources="1"' : "";
    resources.push(
      `<asset id="${asset.id}" name="${escapeXml(asset.name)}" start="0s" duration="${time(asset.duration)}"${video}${audio}>`,
      `<media-rep kind="original-media" src="${escapeXml(uri)}"/>`,
      "</asset>",
    );
  }
  const spine: string[] = [];
  if (primary?.clips.some((clip) => clip.transition > 0)) {
    resources.push(`<effect id="dissolve" name="${dissolveName}" uid="${dissolveUid}"/>`);
  }
  for (const item of story) {
    const children = [...item.connected, ...item.markers];
    if (item.clip) {
      const clip = item.clip;
      if (clip.transition > 0) {
        spine.push(
          `<transition name="${dissolveName}" offset="${time(clip.offset)}" duration="${time(clip.transition)}">`,
          '<filter-video ref="dissolve"/>',
          "</transition>",
        );
      }
      spine.push(clipXml(clip, clip.offset, children));
    } else {
      spine.push(`<gap name="Gap" offset="${time(item.offset)}" start="0s" duration="${time(item.length)}">`, ...children, "</gap>");
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<!DOCTYPE fcpxml>",
    '<fcpxml version="1.10">',
    "<resources>", ...resources, "</resources>",
    "<library>", `<event name="${title}">`, `<project name="${title}">`,
    `<sequence format="r1" duration="${time(duration)}" tcStart="0s" tcFormat="NDF">`,
    "<spine>", ...spine, "</spine>",
    "</sequence>", "</project>", "</event>", "</library>", "</fcpxml>", "",
  ].join("\n");
}
