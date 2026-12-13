import { describe, expect, it, vi } from "vitest";
import { createDefaultTracks } from "../lib/editor-context";
import type { TextOverlay, TimelineClip, TimelineTrack, VideoProject } from "../lib/editor-context";
import type { ExportSettings } from "../lib/export-service";
import { buildRenderPlan, PlanError } from "../lib/render-plan";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const settings: ExportSettings = { quality: "high", fps: 30, codec: "h264" };

function project(overrides: Partial<VideoProject> = {}): VideoProject {
  return {
    id: "project",
    title: "Render plan fixture",
    videoUri: "file:///legacy.mp4",
    thumbnailUri: null,
    duration: 10,
    createdAt: "",
    updatedAt: "",
    trimStart: 0,
    trimEnd: 10,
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

function clip(id: string, overrides: Partial<TimelineClip> = {}): TimelineClip {
  return {
    id,
    sourceUri: `file:///${id}.mp4`,
    name: id,
    duration: 10,
    trimStart: 0,
    trimEnd: 10,
    timelineOffset: 0,
    speed: 1,
    volume: 1,
    ...overrides,
  };
}

function track(type: TimelineTrack["type"], clips: TimelineClip[], overrides: Partial<TimelineTrack> = {}): TimelineTrack {
  return { id: type, type, label: type, clips, isMuted: false, isSolo: false, volume: 1, color: "#fff", ...overrides };
}

function overlay(id: string, overrides: Partial<TextOverlay> = {}): TextOverlay {
  return {
    id,
    text: id,
    fontSize: 10,
    color: "#fff",
    position: "center",
    bold: false,
    italic: false,
    x: 25,
    y: 50,
    rotation: 0,
    startTime: 0,
    endTime: 10,
    ...overrides,
  };
}

describe("buildRenderPlan", () => {
  it("AC-01 出力寸法をアスペクト比に合わせて偶数にする", () => {
    const sizes = [
      ["16:9", 1920, 1080],
      ["9:16", 1080, 1920],
      ["1:1", 1080, 1080],
      ["4:5", 1080, 1350],
      ["21:9", 1920, 822],
      ["4:3", 1440, 1080],
    ] as const;
    for (const [aspectRatio, width, height] of sizes) {
      const { output } = buildRenderPlan(project({ aspectRatio }), settings);
      expect([output.width, output.height]).toEqual([width, height]);
      expect([output.width % 2, output.height % 2]).toEqual([0, 0]);
    }
    const { version, output } = buildRenderPlan(project({ aspectRatio: "9:16" }), {
      quality: "low", fps: 60, codec: "h265",
    });
    expect(version).toBe(1);
    expect(output).toMatchObject({
      width: 480, height: 854, fps: 60, videoCodec: "hevc", videoBitrate: 2_000_000,
      audioBitrate: 96_000, audioSampleRate: 48000, audioChannels: 2,
    });
  });

  it.each(["unknown", "constructor"])("AC-01b 未知の品質 %s は medium として扱う", (quality) => {
    const input = project({ aspectRatio: "9:16" });
    const plan = buildRenderPlan(input, { ...settings, quality: quality as ExportSettings["quality"] });
    expect(plan.output).toEqual(buildRenderPlan(input, { ...settings, quality: "medium" }).output);
  });

  it("AC-02 トリムと速度から連続区間と総尺を計算する", () => {
    const tracks = [track("video", [
      clip("first", { trimStart: 2, trimEnd: 6 }),
      clip("second", { trimStart: 1, trimEnd: 7, speed: 2, timelineOffset: 4 }),
    ])];
    const plan = buildRenderPlan(project({ tracks }), settings);
    expect(plan.videoLayers).toHaveLength(1);
    expect(plan.videoLayers[0].segments).toMatchObject([
      { clipId: "first", start: 0, end: 4, sourceIn: 2, sourceOut: 6, speed: 1, fit: "contain" },
      { clipId: "second", start: 4, end: 7, sourceIn: 1, sourceOut: 7, speed: 2, fit: "contain" },
    ]);
    expect(plan.output.durationSec).toBe(4 / 1 + 6 / 2);
  });

  it("AC-02b 映像と音声のトリム終端を各素材の有限な尺に収める", () => {
    const tracks = [
      track("video", [clip("main", { duration: 8, trimEnd: 20 })]),
      track("audio", [clip("short", { duration: 4, trimStart: 2, trimEnd: 9, speed: 2 })]),
    ];
    const plan = buildRenderPlan(project({ tracks }), settings);
    const videoRange = { start: 0, end: 8, sourceOut: 8 };
    expect(plan.output.durationSec).toBe(8);
    expect(plan.videoLayers[0].segments).toMatchObject([videoRange]);
    expect(plan.audioLayers).toMatchObject([
      { kind: "clip", segments: [videoRange] },
      { kind: "audio", segments: [{ start: 0, end: 1, sourceIn: 2, sourceOut: 4, speed: 2 }] },
    ]);
  });

  it("AC-03 オフセット順に並べて先頭と区間間の隙間を保持する", () => {
    const input = [
      clip("later", { timelineOffset: 7, trimEnd: 3 }),
      clip("first", { timelineOffset: 1, trimEnd: 2 }),
      clip("overlap", { timelineOffset: 8, trimEnd: 4 }),
    ];
    const plan = buildRenderPlan(project({ tracks: [track("video", input)] }), settings);
    expect(plan.videoLayers[0].segments).toMatchObject([
      { clipId: "first", start: 1, end: 3 },
      { clipId: "later", start: 7, end: 10 },
      { clipId: "overlap", start: 10, end: 12, sourceIn: 2, sourceOut: 4 },
    ]);
    expect(plan.output).toMatchObject({ durationSec: 12, background: [0, 0, 0, 1] });
    expect(input.map(({ id }) => id)).toEqual(["later", "first", "overlap"]);
  });

  it("AC-04 2倍速で映像とクリップ音声の区間を半分にする", () => {
    const tracks = [track("video", [clip("fast", { trimStart: 2, trimEnd: 8, speed: 2 })])];
    const plan = buildRenderPlan(project({ tracks }), settings);
    const range = { start: 0, end: 3, sourceIn: 2, sourceOut: 8, speed: 2 };
    expect(plan.videoLayers[0].segments).toMatchObject([range]);
    expect(plan.audioLayers).toMatchObject([{ kind: "clip", segments: [{ ...range, preservePitch: true }] }]);
  });

  it("AC-05 音量を乗算しミュート・非表示・ソロを反映する", () => {
    const tracks = [
      track("video", [clip("hidden")], { id: "hidden", isHidden: true, isSolo: true }),
      track("video", [clip("visible", { volume: 0.5 })], { id: "visible", volume: 0.8 }),
      track("audio", [clip("music", { volume: 0.5 })], { id: "music", volume: 0.6 }),
      track("audio", [clip("muted")], { id: "muted", isMuted: true }),
      track("audio", [clip("other", { volume: 4 })], { id: "other", volume: 1 }),
    ];
    const input = project({ tracks });
    const regular = buildRenderPlan(input, settings);
    expect(regular.videoLayers.map(({ id }) => id)).toEqual(["visible"]);
    expect(regular.audioLayers).toMatchObject([
      { id: "visible", kind: "clip", segments: [{ gain: 0.4 }] },
      { id: "music", kind: "audio", segments: [{ gain: 0.3 }] },
      { id: "other", kind: "audio", segments: [{ gain: 2 }] },
    ]);

    tracks[1] = { ...tracks[1], isSolo: true };
    tracks[2] = { ...tracks[2], isSolo: true };
    tracks[3] = { ...tracks[3], isSolo: true };
    expect(buildRenderPlan(input, settings).audioLayers.map(({ id }) => id)).toEqual(["visible", "music"]);
  });

  it("AC-05b 音声ソロでも映像を残して非ソロのクリップ音声だけを除く", () => {
    const tracks = [
      track("video", [clip("v")]),
      track("audio", [clip("a")], { isSolo: true }),
      track("audio", [clip("other")], { id: "other" }),
    ];
    const plan = buildRenderPlan(project({ tracks }), settings);
    expect(plan.videoLayers).toMatchObject([{ id: "video", segments: [{ clipId: "v", end: 10 }] }]);
    expect(plan.audioLayers).toMatchObject([{ id: "audio", kind: "audio", segments: [{ uri: "file:///a.mp4" }] }]);
  });

  it("AC-05c 映像トラックのミュートはクリップ音声にだけ適用する", () => {
    const tracks = [track("video", [clip("v")], { isMuted: true }), track("audio", [clip("a")])];
    const plan = buildRenderPlan(project({ tracks }), settings);
    expect(plan.videoLayers).toMatchObject([{ id: "video", segments: [{ clipId: "v" }] }]);
    expect(plan.audioLayers.map(({ id }) => id)).toEqual(["audio"]);
  });

  it.each([
    {
      name: "重複区間",
      clips: [clip("later", { timelineOffset: 5 }), clip("a2", { timelineOffset: 2 }), clip("a1", { trimEnd: 5 })],
      expected: [[[0, 5], [5, 10]], [[2, 10]]],
    },
    {
      name: "負のオフセット補正後に同値となる区間",
      clips: [clip("a1", { timelineOffset: -5, trimEnd: 3 }), clip("a2", { timelineOffset: -3, trimEnd: 3 })],
      expected: [[[0, 3]], [[0, 3]]],
    },
  ])("AC-05d $name を別の音声層に分けて各層を昇順・非重複にする", ({ clips, expected }) => {
    const tracks = [track("video", [clip("v")]), track("audio", clips)];
    const { audioLayers } = buildRenderPlan(project({ tracks }), settings);
    for (const { segments } of audioLayers) {
      for (const [index, segment] of segments.entries()) {
        expect(segment.end).toBeGreaterThan(segment.start);
        if (index > 0) {
          expect(segment.start).toBeGreaterThan(segments[index - 1].start);
          expect(segment.start).toBeGreaterThanOrEqual(segments[index - 1].end);
        }
      }
    }
    const layers = audioLayers.filter(({ kind }) => kind === "audio");
    expect(layers.map(({ id }) => id)).toEqual(["audio", "audio#1"]);
    expect(layers.map(({ segments }) => segments.map(({ start, end }) => [start, end]))).toEqual(expected);
  });

  it("AC-05e linked audio is not doubled", () => {
    const video = clip("main");
    const audio = clip("main-audio", { sourceUri: video.sourceUri, name: "メイン音声" });
    const tracks = [track("video", [video]), track("audio", [audio])];
    const plan = buildRenderPlan(project({ videoUri: video.sourceUri, tracks }), settings);

    expect(plan.audioLayers).toMatchObject([
      { kind: "clip", segments: [{ uri: video.sourceUri, start: 0, end: 10, gain: 1 }] },
    ]);
  });

  it.each([
    { videoMuted: false, videoSolo: false, audioMuted: false, audioSolo: false, gain: 0.3 },
    { videoMuted: true, videoSolo: false, audioMuted: false, audioSolo: false, gain: 0.3 },
    { videoMuted: false, videoSolo: false, audioMuted: true, audioSolo: false, gain: null },
    { videoMuted: false, videoSolo: true, audioMuted: false, audioSolo: false, gain: null },
    { videoMuted: false, videoSolo: false, audioMuted: false, audioSolo: true, gain: 0.3 },
    { videoMuted: false, videoSolo: false, audioMuted: true, audioSolo: true, gain: null },
  ])("AC-05f リンクされた音声にプレビューの音量・ミュート・ソロを適用する %j", ({
    videoMuted, videoSolo, audioMuted, audioSolo, gain,
  }) => {
    const video = clip("main", { volume: 0.2 });
    const audio = clip("main-audio", { sourceUri: video.sourceUri, volume: 0.5 });
    const tracks = [
      track("video", [video], { volume: 0.4, isMuted: videoMuted, isSolo: videoSolo }),
      track("audio", [audio], { volume: 0.6, isMuted: audioMuted, isSolo: audioSolo }),
    ];
    const plan = buildRenderPlan(project({ tracks }), settings);

    expect(plan.videoLayers[0].segments).toHaveLength(1);
    expect(plan.audioLayers).toMatchObject(gain === null ? [] : [{ kind: "clip", segments: [{ gain }] }]);
  });

  it.each([
    { isMuted: true, isHidden: false },
    { isMuted: false, isHidden: true },
  ])("AC-05f inactive solo tracks do not suppress linked audio %j", (flags) => {
    const [video, audio] = createDefaultTracks("file:///m.mp4", 10);
    const inactiveSolo = track("bgm", [clip("music")], { ...flags, isSolo: true });
    const plan = buildRenderPlan(project({ tracks: [video, audio, inactiveSolo] }), settings);

    expect(plan.audioLayers).toMatchObject([{ id: video.id, kind: "clip", segments: [{ gain: 1 }] }]);
  });

  it("AC-05f a hidden main audio track silences linked audio", () => {
    const [video, audio] = createDefaultTracks("file:///m.mp4", 10);
    audio.isHidden = true;
    const plan = buildRenderPlan(project({ tracks: [video, audio] }), settings);

    expect(plan.audioLayers).toEqual([]);
  });

  it("AC-05g only matching URIs on the main audio track are linked regardless of range", () => {
    const video = clip("main");
    const audio = clip("main-audio", { sourceUri: video.sourceUri });
    const tracks = [
      track("video", [video]),
      track("audio", [
        { ...audio, trimEnd: 5 },
        { ...audio, timelineOffset: 1 },
        { ...audio, speed: 2 },
        { ...audio, duration: 15, trimEnd: 15 },
        clip("independent"),
      ]),
      track("audio", [audio], { id: "added-audio" }),
      track("bgm", [audio]),
    ];
    const plan = buildRenderPlan(project({ tracks }), settings);

    expect(plan.audioLayers).toMatchObject([
      { id: "video", kind: "clip", segments: [{ uri: video.sourceUri, start: 0, end: 10, gain: 1 }] },
      { id: "audio", kind: "audio", segments: [{ uri: "file:///independent.mp4" }] },
      { id: "added-audio", kind: "audio", segments: [{ uri: video.sourceUri }] },
      { id: "bgm", kind: "bgm", segments: [{ uri: video.sourceUri }] },
    ]);
  });

  it.each([
    { edit: "trim", changes: { trimEnd: 5 }, sourceOut: 5, speed: 1 },
    { edit: "2x speed", changes: { speed: 2 }, sourceOut: 10, speed: 2 },
  ])("AC-05g linked audio follows a video-only $edit edit", ({ changes, sourceOut, speed }) => {
    const uri = "file:///m.mp4";
    const [video, audio] = createDefaultTracks(uri, 10);
    video.clips[0] = { ...video.clips[0], ...changes };
    const plan = buildRenderPlan(project({ tracks: [video, audio] }), settings);

    expect(plan.audioLayers).toMatchObject([{
      id: video.id,
      kind: "clip",
      segments: [{ uri, start: 0, end: 5, sourceIn: 0, sourceOut, speed, gain: 1 }],
    }]);
  });

  it("AC-05g linked audio follows both halves of a split video after moving the second half", () => {
    const uri = "file:///m.mp4";
    const [video, audio] = createDefaultTracks(uri, 10);
    const [original] = video.clips;
    video.clips = [
      { ...original, trimEnd: 5 },
      { ...original, id: "second-half", trimStart: 5, timelineOffset: 6 },
    ];
    const plan = buildRenderPlan(project({ tracks: [video, audio] }), settings);

    expect(plan.audioLayers).toMatchObject([{
      id: video.id,
      kind: "clip",
      segments: [
        { uri, start: 0, end: 5, sourceIn: 0, sourceOut: 5, speed: 1, gain: 1 },
        { uri, start: 6, end: 11, sourceIn: 5, sourceOut: 10, speed: 1, gain: 1 },
      ],
    }]);
  });

  it("AC-05g a fully covered video clip's linked audio is omitted", () => {
    const uri = "file:///m.mp4";
    const [video, audio] = createDefaultTracks(uri, 10);
    const [original] = video.clips;
    video.clips = [clip("cover"), { ...original, trimEnd: 5, timelineOffset: 1 }];
    const plan = buildRenderPlan(project({ tracks: [video, audio] }), settings);

    expect(plan.videoLayers[0].segments).toMatchObject([{ clipId: "cover" }]);
    expect(plan.audioLayers).toMatchObject([{
      id: video.id,
      kind: "clip",
      segments: [{ uri: "file:///cover.mp4", start: 0, end: 10, gain: 1 }],
    }]);
  });

  it("AC-06 BGMを映像の総尺で切り詰めミュートを除外する", () => {
    const tracks = [
      track("video", [clip("main", { trimEnd: 6 })]),
      track("bgm", [clip("bgm", { duration: 20, trimStart: 3, trimEnd: 19, speed: 2, timelineOffset: 2 })]),
      track("bgm", [clip("muted")], { id: "muted", isMuted: true }),
      track("bgm", [clip("outside", { timelineOffset: 7 })], { id: "outside" }),
    ];
    const plan = buildRenderPlan(project({ tracks }), settings);
    expect(plan.audioLayers.filter(({ kind }) => kind === "bgm")).toEqual([{
      id: "bgm",
      kind: "bgm",
      segments: [{
        uri: "file:///bgm.mp4", start: 2, end: 6, sourceIn: 3, sourceOut: 11, speed: 2, gain: 1, preservePitch: true,
      }],
    }]);
    expect(plan.output.durationSec).toBe(6);
  });

  it("AC-06b 空のBGMトラックを旧BGMフィールドで補完する", () => {
    const bgmTrack = {
      id: "legacy-bgm", uri: "file:///legacy-bgm.mp3", title: "BGM", category: "music", duration: 12, volume: 0.5,
    };
    const video = track("video", [clip("v")]);
    const empty = track("bgm", []);
    const plan = buildRenderPlan(project({ bgmTrack, tracks: [video, empty] }), settings);
    expect(plan.audioLayers.filter(({ kind }) => kind === "bgm")).toMatchObject([
      { id: bgmTrack.id, segments: [{ uri: bgmTrack.uri, start: 0, end: 10, sourceOut: 10, gain: 0.5 }] },
    ]);

    const muted = track("bgm", [clip("muted")], { id: "muted", isMuted: true });
    expect(buildRenderPlan(project({ bgmTrack, tracks: [video, empty, muted] }), settings)
      .audioLayers.filter(({ kind }) => kind === "bgm")).toEqual([]);
  });

  it("AC-07 映像クリップがなければ旧フィールドから1区間を作る", () => {
    for (const tracks of [[], [track("video", [])], [track("audio", [clip("audio")])]]) {
      const plan = buildRenderPlan(project({ tracks, trimStart: 2, trimEnd: 8, speed: 2 }), settings);
      expect(plan.videoLayers).toMatchObject([{ segments: [{
        uri: "file:///legacy.mp4", start: 0, end: 3, sourceIn: 2, sourceOut: 8, speed: 2,
      }] }]);
      expect(plan.output.durationSec).toBe(3);
    }
  });

  it("AC-08 開始・終了の片側を補完し表示窓を出力尺に収める", () => {
    const { startTime, ...endOnly } = overlay("end-only", { endTime: 4 });
    const { endTime, ...startOnly } = overlay("start-only", { startTime: 3 });
    const textOverlays = [
      startOnly as TextOverlay,
      endOnly as TextOverlay,
      overlay("reverse", { startTime: 5, endTime: 4 }),
      overlay("zero", { startTime: 5, endTime: 5 }),
      overlay("early", { startTime: -4, endTime: -1 }),
      overlay("late", { startTime: 10, endTime: 12 }),
      overlay("clipped", { startTime: -1, endTime: 12 }),
    ];
    const plan = buildRenderPlan(project({ textOverlays }), settings);
    expect(plan.texts).toMatchObject([
      { id: "start-only", start: 3, end: 10 },
      { id: "end-only", start: 0, end: 4 },
      { id: "clipped", start: 0, end: 10 },
    ]);
  });

  it("AC-09 トリム開始に関係なくテキスト時刻を出力基準で保持する", () => {
    const plan = buildRenderPlan(project({
      duration: 15, trimStart: 3, trimEnd: 13,
      textOverlays: [overlay("caption", { startTime: 5, endTime: 7 })],
    }), settings);
    expect(plan.videoLayers[0].segments[0].sourceIn).toBe(3);
    expect(plan.texts).toMatchObject([{ id: "caption", start: 5, end: 7 }]);
  });

  it("AC-10 旧テキストの位置・全尺表示と新配列の優先を適用する", () => {
    for (const [position, y] of [["top", 108], ["center", 486], ["bottom", 864]] as const) {
      const textOverlay = { text: "旧テキスト", fontSize: 24, color: "white", position, bold: false, italic: false };
      const input = { ...project(), textOverlay };
      expect(buildRenderPlan(input, settings).texts).toMatchObject([
        { id: "legacy-text", text: "旧テキスト", y, start: 0, end: 10 },
      ]);
      expect(buildRenderPlan({ ...input, textOverlay: { ...textOverlay, text: "  " } }, settings).texts).toEqual([]);
      expect(buildRenderPlan({ ...input, textOverlays: [overlay("new")] }, settings).texts).toMatchObject([{ id: "new" }]);
      expect(buildRenderPlan({
        ...input, textOverlays: [overlay("blank", { text: "  " })],
      }, settings).texts).toEqual([]);
    }
  });

  it("AC-11 非有限値を正規化してJSON往復で同じプランになる", () => {
    const tracks = [track("video", [
      clip("normalized", { trimStart: NaN, trimEnd: Infinity, speed: -Infinity, volume: NaN, timelineOffset: Infinity }),
      clip("invalid", { duration: Infinity, trimEnd: Infinity, timelineOffset: 10 }),
    ], { volume: Infinity })];
    const textOverlays = [overlay("normalized", {
      fontSize: NaN, x: Infinity, y: -Infinity, startTime: NaN, endTime: Infinity,
      rotation: NaN, letterSpacing: -0, lineHeight: NaN,
      shadow: { color: "#000", offsetX: -Infinity, offsetY: NaN, blur: Infinity },
      background: { color: "#000", opacity: NaN, paddingH: Infinity, paddingV: NaN, borderRadius: -Infinity },
    })];
    const plan = buildRenderPlan(project({ tracks, textOverlays }), { ...settings, previewWidth: Infinity });
    expect(plan.videoLayers[0].segments).toMatchObject([{ start: 0, end: 10, sourceIn: 0, sourceOut: 10, speed: 1 }]);
    expect(plan.audioLayers[0].segments[0].gain).toBe(1);
    expect(plan.texts).toMatchObject([{
      start: 0, end: 10, fontSizePx: 128, x: 960, y: 540, rotationDeg: 0, letterSpacingPx: 0, lineHeight: 1,
      shadow: { dx: 0, dy: 0, blurPx: 0 },
      background: { color: [0, 0, 0, 1], padH: 0, padV: 0, radiusPx: 0 },
    }]);
    expect(JSON.parse(JSON.stringify(plan))).toStrictEqual(plan);
  });

  it("AC-12 色をRGBAに変換して背景の透明度を乗算する", () => {
    const colors = [
      "#aBc", "#1234", "#12345678", "rgba(255, 128, 0, .25)", "rgb(255 0 128 / 50%)", " ORANGE ",
      "invalid", "constructor", "rgb(2..0 0 1)", "rgb(255 0 / 0 50%)",
    ];
    const textOverlays = colors.map((color, index) => overlay(String(index), { color }));
    textOverlays[0].background = { color: "#0008", opacity: 0.5, paddingH: 1, paddingV: 1, borderRadius: 1 };
    const plan = buildRenderPlan(project({ textOverlays }), settings);
    expect(plan.texts.map(({ color }) => color)).toEqual([
      [170 / 255, 187 / 255, 204 / 255, 1],
      [17 / 255, 34 / 255, 51 / 255, 68 / 255],
      [18 / 255, 52 / 255, 86 / 255, 120 / 255],
      [1, 128 / 255, 0, 0.25],
      [1, 0, 128 / 255, 0.5],
      [1, 165 / 255, 0, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
      [1, 1, 1, 1],
    ]);
    expect(plan.texts[0].background?.color).toEqual([0, 0, 0, (136 / 255) * 0.5]);
  });

  it('AC-13 CJK・絵文字・引用符・記号を無変換で保持する', () => {
    const text = '  日本語 中文 한글 👩‍💻 " % : \\ \n  ';
    const plan = buildRenderPlan(project({ textOverlays: [overlay("literal", { text })] }), settings);
    expect(plan.texts[0].text).toBe(text);
  });

  it("AC-14 プレビュー幅から文字と装飾のpx値を丸める", () => {
    const input = project({
      aspectRatio: "9:16",
      textOverlays: [overlay("scaled", {
        fontSize: 19, rotation: -35, fontFamily: "Example", bold: true, italic: true,
        alignment: "right", letterSpacing: 2, lineHeight: 1.5,
        outline: { color: "#000", width: 2 },
        shadow: { color: "#000", offsetX: -2, offsetY: 3, blur: 4 },
        background: { color: "#000", opacity: 1, paddingH: 5, paddingV: 6, borderRadius: 7 },
      })],
    });
    const [text] = buildRenderPlan(input, { ...settings, previewWidth: 390 }).texts;
    expect(text).toMatchObject({
      x: 270, y: 960, fontSizePx: Math.round(19 * 1080 / 390),
      rotationDeg: -35, fontFamily: "Example", bold: true, italic: true, align: "right",
      letterSpacingPx: 6, lineHeight: 1.5,
      outline: { widthPx: 6 },
      shadow: { dx: -6, dy: 8, blurPx: 11 },
      background: { padH: 14, padV: 17, radiusPx: 19 },
    });
    expect(buildRenderPlan(input, settings).texts[0].fontSizePx).toBe(Math.round(19 * 1080 / 360));
    expect(buildRenderPlan(input, { ...settings, previewWidth: 50_000 }).texts[0].fontSizePx).toBe(1);
  });

  it("AC-14b 換算後の文字サイズが0以下でも1pxで表示を保持する", () => {
    const textOverlays = [
      overlay("tiny", { fontSize: 0.01 }),
      overlay("zero", { fontSize: 0 }),
      overlay("negative", { fontSize: -1 }),
    ];
    const plan = buildRenderPlan(project({ textOverlays }), settings);
    expect(plan.texts.map(({ id, fontSizePx }) => [id, fontSizePx])).toEqual([
      ["tiny", 1], ["zero", 1], ["negative", 1],
    ]);
  });

  it("AC-15 映像がなければEMPTY_TIMELINEを返す", () => {
    expect(() => buildRenderPlan(project({ videoUri: "" }), settings)).toThrow(PlanError);
    expect(() => buildRenderPlan(project({ videoUri: "" }), settings)).toThrow(
      expect.objectContaining({ code: "EMPTY_TIMELINE" }),
    );
    const tracks = [track("video", [clip("hidden")], { isHidden: true })];
    expect(() => buildRenderPlan(project({ tracks }), settings)).toThrow("EMPTY_TIMELINE");
  });
});
