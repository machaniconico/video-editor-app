import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import { generateFcpxml } from "../lib/export-fcpxml";
import { clip, project, track } from "./fixtures/interchange";

function parse(xml: string) {
  const issues: string[] = [];
  const doc = new DOMParser({ errorHandler: (level, message) => issues.push(`${level}: ${message}`) })
    .parseFromString(xml, "application/xml");
  expect(issues).toEqual([]);
  return doc;
}

describe("generateFcpxml", () => {
  it("builds a resource table, a gapped spine, and connected audio and video in parent-local time", () => {
    const front = clip("東京.mov", { trimStart: 3, trimEnd: 5, timelineOffset: 1 });
    const back = clip("同じ素材.mov", { sourceUri: front.sourceUri, timelineOffset: 4, duration: 25 });
    const doc = parse(generateFcpxml(project({
      tracks: [
        track("video", [back, front]),
        track("audio", [clip("語り.wav", { timelineOffset: 2 })]),
        track("video", [clip("ロゴ.mov", { timelineOffset: 0.5 })]),
        track("bgm", [clip("音楽.wav", { timelineOffset: 6 })]),
        track("video", [clip("Hidden.mov")], { isHidden: true }),
        track("audio", [clip("Muted.wav")], { isMuted: true }),
      ],
      markers: [
        { id: "m1", time: 2.5, color: "", label: "確認" },
        { id: "m2", time: 3.5, color: "", label: "空白" },
      ],
    }), { width: 1080, height: 1920 }));
    expect(doc.doctype?.name).toBe("fcpxml");
    expect(doc.documentElement?.getAttribute("version")).toBe("1.10");
    const format = doc.getElementsByTagName("format")[0];
    expect([format.getAttribute("width"), format.getAttribute("height"), format.getAttribute("frameDuration")])
      .toEqual(["1080", "1920", "1/30s"]);
    const assets = Array.from(doc.getElementsByTagName("asset"));
    expect(assets.map((asset) => asset.getAttribute("name"))).toEqual(["東京.mov", "語り.wav", "ロゴ.mov", "音楽.wav"]);
    expect(assets[0].getAttribute("duration")).toBe("750/30s");
    expect(doc.getElementsByTagName("media-rep")[0].getAttribute("src")).toBe(front.sourceUri);

    const sequence = doc.getElementsByTagName("sequence")[0];
    expect(sequence.getAttribute("duration")).toBe("240/30s");
    const spine = sequence.getElementsByTagName("spine")[0];
    const items = Array.from(spine.childNodes).filter((node): node is Element => node.nodeType === 1);
    expect(items.map((item) => [item.tagName, item.getAttribute("offset"), item.getAttribute("duration")])).toEqual([
      ["gap", "0s", "30/30s"],
      ["asset-clip", "30/30s", "60/30s"],
      ["gap", "90/30s", "30/30s"],
      ["asset-clip", "120/30s", "60/30s"],
      ["gap", "180/30s", "60/30s"],
    ]);
    expect(items[1].getAttribute("ref")).toBe(items[3].getAttribute("ref"));
    const overlay = items[0].getElementsByTagName("asset-clip")[0];
    expect([overlay.getAttribute("lane"), overlay.getAttribute("offset")]).toEqual(["1", "15/30s"]);
    const audio = items[1].getElementsByTagName("asset-clip")[0];
    expect([audio.getAttribute("lane"), audio.getAttribute("offset"), audio.getAttribute("srcEnable")])
      .toEqual(["-1", "120/30s", "audio"]);
    expect(items[4].getElementsByTagName("asset-clip")[0].getAttribute("lane")).toBe("-2");
    const markers = Array.from(doc.getElementsByTagName("marker"));
    expect(markers.map((marker) => [marker.getAttribute("start"), marker.getAttribute("value")]))
      .toEqual([["135/30s", "確認"], ["15/30s", "空白"]]);
  });

  it("emits a registered dissolve and frame-exact forward and reverse time maps", () => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A"),
      clip("B", { timelineOffset: 2, trimStart: 1, trimEnd: 5, speed: 2, transition: { type: "fade", duration: 0.5 } }),
      clip("C", { timelineOffset: 4, trimStart: 2, trimEnd: 4, isReversed: true }),
    ])] }), { fps: 60 }));
    const transition = doc.getElementsByTagName("transition")[0];
    const incoming = doc.getElementsByTagName("asset-clip")[1];
    expect(transition.getAttribute("offset")).toBe("120/60s");
    expect(transition.getAttribute("offset")).toBe(incoming.getAttribute("offset"));
    expect(transition.getAttribute("duration")).toBe("30/60s");
    expect(transition.getElementsByTagName("filter-video")[0].getAttribute("ref"))
      .toBe(doc.getElementsByTagName("effect")[0].getAttribute("id"));
    expect(Array.from(doc.getElementsByTagName("timept")).map((point) =>
      [point.getAttribute("time"), point.getAttribute("value")])).toEqual([
      ["60/60s", "60/60s"], ["180/60s", "300/60s"],
      ["120/60s", "240/60s"], ["240/60s", "120/60s"],
    ]);
  });

  it("dissolves out of a reversed clip that ends at the asset end using the handle before its source in", () => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A", { duration: 7, trimStart: 5, trimEnd: 7, isReversed: true }),
      clip("B", { timelineOffset: 2, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 }));
    const transitions = Array.from(doc.getElementsByTagName("transition"));
    expect(transitions.map((transition) => [transition.getAttribute("offset"), transition.getAttribute("duration")]))
      .toEqual([["60/30s", "30/30s"]]);
  });

  it("uses the full slow-motion handle of the outgoing clip", () => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A", { duration: 2.5, speed: 0.5 }),
      clip("B", { timelineOffset: 4, transition: { type: "fade", duration: 1 } }),
    ])] }), { fps: 30 }));
    const transitions = Array.from(doc.getElementsByTagName("transition"));
    expect(transitions.map((transition) => [transition.getAttribute("offset"), transition.getAttribute("duration")]))
      .toEqual([["120/30s", "30/30s"]]);
  });

  it("keeps the main video clip's embedded audio with a separate audio lane and disables it on overlays", () => {
    const withAudio = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("V")]),
      track("video", [clip("Overlay")]),
      track("audio", [clip("Voice.wav")]),
    ] })));
    expect(Array.from(withAudio.getElementsByTagName("asset-clip")).map((element) =>
      [element.getAttribute("name"), element.getAttribute("lane"), element.getAttribute("srcEnable")])).toEqual([
      ["V", "", ""],
      ["Overlay", "1", "video"],
      ["Voice.wav", "-1", "audio"],
    ]);
    const videoOnly = parse(generateFcpxml(project({ tracks: [track("video", [clip("V")])] })));
    expect(videoOnly.getElementsByTagName("asset-clip")[0].hasAttribute("srcEnable")).toBe(false);
  });

  it("keeps dialogue in a video clip that plays over a separate BGM track", () => {
    const doc = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("dialogue.mp4")]),
      track("bgm", [clip("music.wav")]),
    ] })));
    const clips = Array.from(doc.getElementsByTagName("asset-clip"));
    expect(clips.map((element) => [element.getAttribute("name"), element.getAttribute("srcEnable")]))
      .toEqual([["dialogue.mp4", ""], ["music.wav", "audio"]]);
    const assets = Array.from(doc.getElementsByTagName("asset"));
    expect(assets.map((asset) => [asset.getAttribute("name"), asset.getAttribute("hasVideo"), asset.getAttribute("hasAudio")]))
      .toEqual([["dialogue.mp4", "1", "1"], ["music.wav", "", "1"]]);
  });

  it("plays the default mirrored audio track with the trimmed video clip instead of the stale full-length copy", () => {
    const main = clip("main.mp4", { duration: 10, trimStart: 2, trimEnd: 4 });
    const mirror = clip("メイン音声", { sourceUri: main.sourceUri, duration: 10, trimEnd: 10 });
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [main]), track("audio", [mirror])] })));
    expect(doc.getElementsByTagName("sequence")[0].getAttribute("duration")).toBe("60/30s");
    const clips = Array.from(doc.getElementsByTagName("asset-clip"));
    expect(clips.map((element) => [element.getAttribute("name"), element.getAttribute("start"), element.getAttribute("srcEnable")]))
      .toEqual([["main.mp4", "60/30s", ""]]);
    expect(doc.getElementsByTagName("asset")[0].getAttribute("hasAudio")).toBe("1");

    const muted = parse(generateFcpxml(project({ tracks: [track("video", [main]), track("audio", [mirror], { isMuted: true })] })));
    expect(Array.from(muted.getElementsByTagName("asset-clip")).map((element) => element.getAttribute("srcEnable")))
      .toEqual(["video"]);
    const silent = parse(generateFcpxml(project({ tracks: [track("video", [main]), track("audio", [{ ...mirror, volume: 0 }])] })));
    expect(Array.from(silent.getElementsByTagName("asset-clip")).map((element) => element.getAttribute("srcEnable")))
      .toEqual(["video"]);
  });

  it("drops non-soloed audio tracks when only a video track is soloed", () => {
    const doc = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("V.mp4")], { isSolo: true }),
      track("bgm", [clip("BGM.wav")]),
    ] })));
    expect(Array.from(doc.getElementsByTagName("asset")).map((asset) => asset.getAttribute("name"))).toEqual(["V.mp4"]);
    expect(doc.getElementsByTagName("asset-clip")[0].hasAttribute("srcEnable")).toBe(false);
  });

  it("excludes silent audio clips and disables the embedded audio of silent video clips", () => {
    const doc = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("Quiet.mp4", { volume: 0 }), clip("Loud.mp4", { timelineOffset: 2 })]),
      track("audio", [clip("Zero.wav", { volume: 0 }), clip("Kept.wav", { timelineOffset: 1 })]),
      track("bgm", [clip("ZeroTrack.wav")], { volume: 0 }),
    ] })));
    expect(Array.from(doc.getElementsByTagName("asset-clip")).map((element) =>
      [element.getAttribute("name"), element.getAttribute("srcEnable")])).toEqual([
      ["Quiet.mp4", "video"],
      ["Kept.wav", "audio"],
      ["Loud.mp4", ""],
    ]);
    const silentTrack = parse(generateFcpxml(project({ tracks: [track("video", [clip("V.mp4")], { volume: 0 })] })));
    expect(silentTrack.getElementsByTagName("asset-clip")[0].getAttribute("srcEnable")).toBe("video");
  });

  it("includes the legacy project BGM and valid voice-overs within the video duration", () => {
    const doc = parse(generateFcpxml(project({
      bgmTrack: { id: "bgm", title: "Song", category: "", uri: "file:///song.m4a", duration: 60, volume: 0.5 },
      voiceOvers: [
        { uri: "file:///vo.m4a", startTime: 1, duration: 1, volume: 1 },
        { uri: "", startTime: 0, duration: 1, volume: 1 },
        { uri: "file:///mute.m4a", startTime: 0, duration: 1, volume: 0 },
      ],
    })));
    expect(doc.getElementsByTagName("sequence")[0].getAttribute("duration")).toBe("90/30s");
    expect(Array.from(doc.getElementsByTagName("asset-clip")).map((element) => [
      element.getAttribute("name"), element.getAttribute("lane"), element.getAttribute("offset"),
      element.getAttribute("duration"), element.getAttribute("srcEnable"),
    ])).toEqual([
      ["編集テスト", "", "0s", "90/30s", ""],
      ["Song", "-1", "30/30s", "90/30s", "audio"],
      ["vo.m4a", "-2", "60/30s", "30/30s", "audio"],
    ]);
  });

  it("keeps the legacy primary video when tracks[] has only audio tracks", () => {
    const doc = parse(generateFcpxml(project({ tracks: [track("audio", [clip("Music.wav")])] })));
    expect(doc.getElementsByTagName("media-rep")[0].getAttribute("src")).toBe("file:///legacy.mp4");
    expect(Array.from(doc.getElementsByTagName("asset-clip")).map((element) => [
      element.getAttribute("name"), element.getAttribute("lane"), element.getAttribute("start"),
      element.getAttribute("duration"), element.getAttribute("srcEnable"),
    ])).toEqual([
      ["編集テスト", "", "30/30s", "90/30s", ""],
      ["Music.wav", "-1", "0s", "60/30s", "audio"],
    ]);
  });

  it("writes non-unity clip gain as adjust-volume inside an open asset-clip", () => {
    const xml = generateFcpxml(project({
      bgmTrack: { id: "bgm", title: "Song", category: "", uri: "file:///song.m4a", duration: 60, volume: 0.1 },
    }));
    expect(xml).toMatch(/<asset-clip [^>]*name="Song"[^>]*[^/]>\n<adjust-volume amount="-20\.00dB"\/>\n<\/asset-clip>/);
    const doc = parse(xml);
    const volumes = Array.from(doc.getElementsByTagName("adjust-volume"));
    expect(volumes.map((element) => [(element.parentNode as Element).getAttribute("name"), element.getAttribute("amount")]))
      .toEqual([["Song", "-20.00dB"]]);
  });

  it("keeps every overlapping audio clip on its own lane and touching clips on a shared lane", () => {
    const doc = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("V", { trimEnd: 6 })]),
      track("audio", [
        clip("One.wav", { trimEnd: 3 }),
        clip("Two.wav", { timelineOffset: 1 }),
        clip("Three.wav", { timelineOffset: 3 }),
      ]),
      track("bgm", [clip("Music.wav", { timelineOffset: 0.5 })]),
    ] }), { fps: 30 }));
    const audio = Array.from(doc.getElementsByTagName("asset-clip")).filter((element) => element.getAttribute("srcEnable") === "audio");
    expect(audio.map((element) => [element.getAttribute("name"), element.getAttribute("lane"), element.getAttribute("offset")]))
      .toEqual([
        ["One.wav", "-1", "0s"],
        ["Music.wav", "-3", "15/30s"],
        ["Two.wav", "-2", "30/30s"],
        ["Three.wav", "-1", "90/30s"],
      ]);
  });

  it("exports only soloed audible audio tracks when any audio track is soloed", () => {
    const doc = parse(generateFcpxml(project({ tracks: [
      track("video", [clip("V")]),
      track("audio", [clip("Plain.wav")]),
      track("bgm", [clip("Solo.wav")], { isSolo: true }),
      track("audio", [clip("MutedSolo.wav")], { isSolo: true, isMuted: true }),
    ] })));
    expect(Array.from(doc.getElementsByTagName("asset")).map((asset) => asset.getAttribute("name"))).toEqual(["V", "Solo.wav"]);
  });

  it("omits unsupported slide transitions and their effect resources", () => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A"),
      clip("B", { timelineOffset: 2, transition: { type: "slide-left", duration: 5 } }),
    ])] })));
    expect(doc.getElementsByTagName("asset-clip")).toHaveLength(2);
    expect(doc.getElementsByTagName("transition")).toHaveLength(0);
    expect(doc.getElementsByTagName("effect")).toHaveLength(0);
  });

  it.each([
    { limit: "minimum duration", requested: 0.01, sourceLength: 10, frames: 3 },
    { limit: "maximum duration", requested: 5, sourceLength: 10, frames: 60 },
    { limit: "tail handle rounded down", requested: 5, sourceLength: 2.35, frames: 10 },
    { limit: "tail handle below the minimum", requested: 5, sourceLength: 2.09, frames: 0 },
    { limit: "no tail handle", requested: 5, sourceLength: 2, frames: 0 },
  ])("respects the $limit when dissolving at the cut", ({ requested, sourceLength, frames }) => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A", { duration: sourceLength }),
      clip("B", { timelineOffset: 2, trimEnd: 4, transition: { type: "fade", duration: requested } }),
    ])] })));
    const transitions = Array.from(doc.getElementsByTagName("transition"));
    expect(transitions.map((transition) => [transition.getAttribute("offset"), transition.getAttribute("duration")]))
      .toEqual(frames ? [["60/30s", `${frames}/30s`]] : []);
  });

  it.each([
    { limit: "outgoing clip duration", offset: 0.5, trimEnd: 0.5, incomingEnd: 2, speed: 1, sourceLength: 10, frames: 15 },
    { limit: "incoming clip duration", offset: 2, trimEnd: 2, incomingEnd: 0.2, speed: 1, sourceLength: 10, frames: 6 },
    { limit: "retimed tail handle", offset: 2, trimEnd: 4, incomingEnd: 2, speed: 2, sourceLength: 4.5, frames: 7 },
  ])("caps the fade by the $limit", ({ offset, trimEnd, incomingEnd, speed, sourceLength, frames }) => {
    const doc = parse(generateFcpxml(project({ tracks: [track("video", [
      clip("A", { trimEnd, speed, duration: sourceLength }),
      clip("B", { timelineOffset: offset, trimEnd: incomingEnd, transition: { type: "fade", duration: 5 } }),
    ])] })));
    const transition = doc.getElementsByTagName("transition")[0];
    expect(transition.getAttribute("duration")).toBe(`${frames}/30s`);
  });

  it.each([[24, 6], [30, 8], [60, 15]])("quantizes legacy trim and markers to the %i fps grid", (fps, quarter) => {
    const doc = parse(generateFcpxml(project({
      trimStart: 0.25, trimEnd: 2.25, markers: [{ id: "m", time: 1 / fps, label: "一コマ", color: "" }],
    }), { fps }));
    const legacy = doc.getElementsByTagName("asset-clip")[0];
    expect([legacy.getAttribute("start"), legacy.getAttribute("duration")]).toEqual([`${quarter}/${fps}s`, `${2 * fps}/${fps}s`]);
    expect(doc.getElementsByTagName("marker")[0].getAttribute("start")).toBe(`${quarter + 1}/${fps}s`);
  });

  it("round-trips special characters and Unicode after removing invalid XML characters", () => {
    const title = "映像🚀\r\n\u0007\uD800\uFFFE &<>\"'";
    const uri = "file:///素材\u0000&<>\"'.mov";
    const xml = generateFcpxml(project({
      title,
      tracks: [track("video", [clip(title, { sourceUri: uri })])],
      markers: [{ id: "m", time: 0, label: title, color: "" }],
    }));
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>')).toBe(true);
    expect(xml).toContain("映像🚀 &amp;&lt;&gt;&quot;&apos;");
    expect(xml).not.toMatch(/[\r\u0000\u0007\uD800\uFFFE]/u);
    const doc = parse(xml);
    expect(doc.getElementsByTagName("project")[0].getAttribute("name")).toBe("映像🚀 &<>\"'");
    expect(doc.getElementsByTagName("asset-clip")[0].getAttribute("name")).toBe("映像🚀 &<>\"'");
    expect(doc.getElementsByTagName("media-rep")[0].getAttribute("src")).toBe("file:///素材&<>\"'.mov");
    expect(doc.getElementsByTagName("marker")[0].getAttribute("value")).toBe("映像🚀 &<>\"'");
  });

  it("supports a marker-only timeline and discards invalid clips and marker times", () => {
    const doc = parse(generateFcpxml(project({
      tracks: [track("video", [
        clip("NaN", { trimEnd: NaN }),
        clip("Zero", { trimEnd: 0 }),
        clip("Negative", { trimStart: -1, trimEnd: -2 }),
      ])],
      markers: [
        { id: "valid", time: 1, label: "メモ", color: "" },
        { id: "invalid", time: -1, label: "", color: "" },
      ],
    }), { fps: Infinity, width: NaN, height: -100 }));
    expect(doc.getElementsByTagName("asset")).toHaveLength(0);
    expect(doc.getElementsByTagName("gap")[0].getAttribute("duration")).toBe("31/30s");
    expect(doc.getElementsByTagName("marker")).toHaveLength(1);
    const empty = parse(generateFcpxml(project({ videoUri: "" })));
    expect(empty.getElementsByTagName("sequence")[0].getAttribute("duration")).toBe("0s");
    expect(empty.getElementsByTagName("asset-clip")).toHaveLength(0);
  });

  it("keeps a normal-speed subframe trim within the available media", () => {
    const doc = parse(generateFcpxml(project({
      duration: 0.08, trimStart: 0.02, trimEnd: 0.08,
    })));
    const asset = doc.getElementsByTagName("asset")[0];
    const legacy = doc.getElementsByTagName("asset-clip")[0];
    expect(asset.getAttribute("duration")).toBe("2/30s");
    expect([legacy.getAttribute("start"), legacy.getAttribute("duration")]).toEqual(["1/30s", "1/30s"]);
  });
});
