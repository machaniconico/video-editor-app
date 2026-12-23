/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): ミキサーの純粋ヘルパ。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§1・§4(表示)・§5.1 のファイル audio-mixer-pan(AP-J-01〜12)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 実装前は lib/audio-mixer.ts が pan 関連の export を持たないため、各テストが公開 API の expect で失敗する(収集は落ちない)。
 * 型にもまだ無い `pan` は、型付けを避けて Record 経由で渡す(型の追加は実装側の仕事)。
 */
import { describe, expect, it } from "vitest";

import * as mixerModule from "../lib/audio-mixer";
import { isTrackAudible, isTrackMixerModified, resetAllTrackMixers, updateTrackMixer } from "../lib/audio-mixer";
import type { TimelineClip, TimelineTrack } from "../lib/editor-context";
import { sanitizeClipTiming } from "../lib/editor-context";

interface PanApi {
  TRACK_PAN_MIN: number;
  TRACK_PAN_MAX: number;
  TRACK_PAN_STEP: number;
  normalizeTrackPan: (value: unknown) => number;
  panToLabel: (pan: unknown) => string;
  panToSpokenLabel: (pan: unknown) => string;
}

function loadPan(): PanApi {
  const mod = mixerModule as unknown as Record<string, unknown>;
  for (const name of ["normalizeTrackPan", "panToLabel", "panToSpokenLabel"]) {
    expect(typeof mod[name], `lib/audio-mixer.ts は関数 ${name} を export すること`).toBe("function");
  }
  for (const name of ["TRACK_PAN_MIN", "TRACK_PAN_MAX", "TRACK_PAN_STEP"]) {
    expect(typeof mod[name], `lib/audio-mixer.ts は定数 ${name} を export すること`).toBe("number");
  }
  return mod as unknown as PanApi;
}

type PanTrack = TimelineTrack & { pan?: number };
const track = (id: string, patch: Record<string, unknown> = {}): PanTrack => ({
  id, type: "audio", label: id, clips: [], isMuted: false, isSolo: false, volume: 1, color: "#fff", ...patch,
}) as PanTrack;
const withPan = (tracks: TimelineTrack[], id: string, pan: unknown): TimelineTrack[] =>
  updateTrackMixer(tracks, id, { pan } as never);
const hasKey = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
const panOf = (t: TimelineTrack | undefined): number | undefined => (t as PanTrack | undefined)?.pan;

describe("パンの定数と正規化 (AP-J-01〜02)", () => {
  it("AP-J-01 定数: TRACK_PAN_MIN −1 / MAX 1 / STEP 0.1", () => {
    const M = loadPan();
    expect(M.TRACK_PAN_MIN).toBe(-1);
    expect(M.TRACK_PAN_MAX).toBe(1);
    expect(M.TRACK_PAN_STEP).toBe(0.1);
  });

  it("AP-J-02 normalizeTrackPan: 非数値・NaN・±Infinity は 0、範囲外は ±1、0.01 刻みに丸め、−0 は +0(Object.is)", () => {
    const { normalizeTrackPan } = loadPan();
    // 非数値と非有限は 0(片チャンネルを無音にしない)
    for (const bad of [undefined, null, Number.NaN, Infinity, -Infinity, "0.5", "", "abc", true, false, {}, [], [0.5], () => 0.5, 10n]) {
      expect(Object.is(normalizeTrackPan(bad), 0), `${String(bad)} → +0`).toBe(true);
    }
    // 有限の範囲外は意図が読めるのでクランプ
    expect(normalizeTrackPan(7)).toBe(1);
    expect(normalizeTrackPan(-7)).toBe(-1);
    expect(normalizeTrackPan(1.0000001)).toBe(1);
    expect(normalizeTrackPan(-1.0000001)).toBe(-1);
    expect(normalizeTrackPan(Number.MAX_VALUE)).toBe(1);
    expect(normalizeTrackPan(-Number.MAX_VALUE)).toBe(-1);
    // 範囲内の端点はそのまま
    expect(normalizeTrackPan(1)).toBe(1);
    expect(normalizeTrackPan(-1)).toBe(-1);
    // 0.01 刻みに丸める
    expect(normalizeTrackPan(0.257)).toBe(0.26);
    expect(normalizeTrackPan(-0.257)).toBe(-0.26);
    expect(normalizeTrackPan(0.254)).toBe(0.25);
    expect(normalizeTrackPan(0.3)).toBe(0.3);
    expect(normalizeTrackPan(-0.35)).toBe(-0.35);
    expect(normalizeTrackPan(0.1 + 0.2)).toBe(0.3);
    expect(normalizeTrackPan(0.99999)).toBe(1);
    // 0 と −0 と、丸めて 0 になる値は +0
    for (const zero of [0, -0, 0.004, -0.004, 1e-300, -1e-300, 5e-324, -5e-324]) {
      expect(Object.is(normalizeTrackPan(zero), 0), `${zero} → +0`).toBe(true);
    }
    // 0.01 刻みの全点は恒等(−1〜1 の 201 点)
    for (let k = -100; k <= 100; k++) {
      expect(normalizeTrackPan(k / 100), `k=${k}`).toBe(k === 0 ? 0 : k / 100);
    }
  });
});

describe("updateTrackMixer と pan (AP-J-03〜06)", () => {
  it("AP-J-03 updateTrackMixer: pan を対象トラックだけに適用し、他は同一参照、元配列は不変", () => {
    const a = track("a");
    const b = track("b");
    const c = track("c", { type: "bgm" });
    const tracks: TimelineTrack[] = [a, b, c];
    const snapshot = [...tracks];
    const next = withPan(tracks, "b", 0.5);
    expect(next).not.toBe(tracks);
    expect(next[0]).toBe(a);
    expect(next[2]).toBe(c);
    expect(next[1]).not.toBe(b);
    expect(panOf(next[1])).toBe(0.5);
    expect(next[1]).toMatchObject({ id: "b", volume: 1, isMuted: false, isSolo: false });
    // 元配列と元トラックは不変
    expect(tracks).toStrictEqual(snapshot);
    expect(hasKey(b, "pan")).toBe(false);
    // 値は正規化されて入る
    expect(panOf(withPan(tracks, "a", 7)[0])).toBe(1);
    expect(panOf(withPan(tracks, "a", -7)[0])).toBe(-1);
    expect(panOf(withPan(tracks, "a", 0.257)[0])).toBe(0.26);
    // pan と他の項目を同時に変えられる
    const both = updateTrackMixer(tracks, "a", { volume: 0.4, pan: -0.3, isMuted: true } as never);
    expect(both[0]).toMatchObject({ id: "a", volume: 0.4, isMuted: true });
    expect(panOf(both[0])).toBe(-0.3);
    // pan だけを変えても volume / mute / solo は保たれる
    const keep = withPan([track("k", { volume: 0.6, isMuted: true, isSolo: true })], "k", 0.2);
    expect(keep[0]).toMatchObject({ volume: 0.6, isMuted: true, isSolo: true });
    expect(panOf(keep[0])).toBe(0.2);
  });

  it("AP-J-04 updateTrackMixer: pan を 0 に戻すと pan キーが消える", () => {
    const panned = withPan([track("a")], "a", -0.4);
    expect(panOf(panned[0])).toBe(-0.4);
    for (const zero of [0, -0, 0.004, Number.NaN, "x", null]) {
      const back = withPan(panned, "a", zero);
      expect(back).not.toBe(panned);
      expect(hasKey(back[0]!, "pan"), `${String(zero)} でキー削除`).toBe(false);
      expect(back[0]).toMatchObject({ id: "a", volume: 1, isMuted: false, isSolo: false });
    }
    // 他の項目の更新でも、結果が 0 のとき pan: undefined のキーを残さない
    const mixed = updateTrackMixer(panned, "a", { volume: 0.5, pan: 0 } as never);
    expect(hasKey(mixed[0]!, "pan")).toBe(false);
    expect(mixed[0]!.volume).toBe(0.5);
    // pan 以外だけを更新するときは pan を保つ
    const volumeOnly = updateTrackMixer(panned, "a", { volume: 0.5 });
    expect(panOf(volumeOnly[0])).toBe(-0.4);
  });

  it("AP-J-05 updateTrackMixer: undefined→0・同値・未知 id は同じ配列を返す", () => {
    const neutral = [track("a"), track("b")];
    // pan 無し(undefined)に 0 を入れても変化なし。キーも作らない
    expect(withPan(neutral, "a", 0)).toBe(neutral);
    expect(withPan(neutral, "a", -0)).toBe(neutral);
    expect(withPan(neutral, "a", Number.NaN)).toBe(neutral);
    expect(withPan(neutral, "a", undefined)).toBe(neutral);
    expect(updateTrackMixer(neutral, "a", { pan: 0, volume: 1, isMuted: false } as never)).toBe(neutral);
    expect(hasKey(neutral[0]!, "pan")).toBe(false);
    // 正規化後に同じ値なら変化なし
    const panned = withPan(neutral, "a", 0.3);
    expect(withPan(panned, "a", 0.3)).toBe(panned);
    expect(withPan(panned, "a", 0.301)).toBe(panned);
    expect(withPan(panned, "a", 0.3000001)).toBe(panned);
    expect(withPan(panned, "a", 0.2999999)).toBe(panned);
    const clamped = withPan(neutral, "b", 1);
    expect(withPan(clamped, "b", 7)).toBe(clamped);
    // 未知 id
    expect(withPan(neutral, "zzz", 0.5)).toBe(neutral);
    // 値が違えば新しい配列
    expect(withPan(panned, "a", 0.31)).not.toBe(panned);
    // 空のパッチ
    expect(updateTrackMixer(panned, "a", {})).toBe(panned);
  });

  it("AP-J-06 updateTrackMixer: −1 から +0.1 を 20 回で 1、10 回目は pan キー無し、ドリフト無し", () => {
    const { TRACK_PAN_STEP } = loadPan();
    let tracks: TimelineTrack[] = withPan([track("a")], "a", -1);
    expect(panOf(tracks[0])).toBe(-1);
    for (let k = 1; k <= 20; k++) {
      tracks = withPan(tracks, "a", (panOf(tracks[0]) ?? 0) + TRACK_PAN_STEP);
      const want = (k - 10) / 10;
      if (k === 10) {
        expect(hasKey(tracks[0]!, "pan"), "10 回目は中央でキー無し").toBe(false);
      } else {
        expect(panOf(tracks[0]), `step ${k}`).toBe(want);
      }
    }
    expect(panOf(tracks[0])).toBe(1);
    // 逆向きも同じ(1 から −0.1 を 20 回で −1)
    for (let k = 1; k <= 20; k++) {
      tracks = withPan(tracks, "a", (panOf(tracks[0]) ?? 0) - TRACK_PAN_STEP);
      if (k === 10) expect(hasKey(tracks[0]!, "pan")).toBe(false);
      else expect(panOf(tracks[0]), `down ${k}`).toBe((10 - k) / 10);
    }
    expect(panOf(tracks[0])).toBe(-1);
    // 端で更に押しても同じ配列(クランプ後に同値)
    const edge = withPan(tracks, "a", (panOf(tracks[0]) ?? 0) - TRACK_PAN_STEP);
    expect(edge).toBe(tracks);
  });
});

describe("stepTrackPan", () => {
  const { stepTrackPan } = mixerModule;

  it.each([["left", -0.1], ["right", 0.1]] as const)("steps %s by 10%% on the selected track", (action, pan) => {
    const tracks = [track("a", { isLocked: true, volume: 0.6, isMuted: true }), track("b")];
    const result = stepTrackPan(tracks, "a", action);

    expect(result).toEqual({
      tracks: [{ ...tracks[0], pan }, tracks[1]],
      changed: true, pan, trackLabel: "a",
    });
    expect(result.tracks[1]).toBe(tracks[1]);
    expect(tracks[0]).not.toHaveProperty("pan");
  });

  it.each([["left", -0.95, -1], ["right", 0.95, 1]] as const)("clamps %s at the edge", (action, current, limit) => {
    const result = stepTrackPan([track("a", { pan: current })], "a", action);
    expect(result.changed).toBe(true);
    expect(result.pan).toBe(limit);
    expect(result.tracks[0]?.pan).toBe(limit);

    const unchanged = stepTrackPan(result.tracks, "a", action);
    expect(unchanged).toEqual({ tracks: result.tracks, changed: false, pan: limit, trackLabel: "a", reason: "unchanged" });
    expect(unchanged.tracks).toBe(result.tracks);
  });

  it.each([["left", 1, -1], ["right", -1, 1]] as const)("repeatedly steps %s without rounding drift", (action, start, end) => {
    let tracks = [track("a", { pan: start })];
    for (let percent = 90; percent >= -100; percent -= 10) {
      const expected = (percent === 0 ? 0 : percent * start) / 100;
      const result = stepTrackPan(tracks, "a", action);
      expect(result.changed).toBe(true);
      expect(result.pan).toBe(expected);
      expect(result.tracks[0]?.pan).toBe(expected === 0 ? undefined : expected);
      tracks = result.tracks;
    }
    expect(tracks[0]?.pan).toBe(end);
  });

  it("removes the pan property on reset and preserves identity at center", () => {
    const result = stepTrackPan([track("a", { pan: 0.3 })], "a", "reset");
    expect(result).toEqual({ tracks: [track("a")], changed: true, pan: 0, trackLabel: "a" });
    expect(result.tracks[0]).not.toHaveProperty("pan");

    const unchanged = stepTrackPan(result.tracks, "a", "reset");
    expect(unchanged).toEqual({ tracks: result.tracks, changed: false, pan: 0, trackLabel: "a", reason: "unchanged" });
    expect(unchanged.tracks).toBe(result.tracks);
  });

  it.each(["missing", null, undefined])("reports not-found for track id %j", trackId => {
    const tracks = [track("a")];
    const result = stepTrackPan(tracks, trackId, "right");
    expect(result).toEqual({ tracks, changed: false, pan: 0, reason: "not-found" });
    expect(result.tracks).toBe(tracks);
  });

  it("reports unsupported for an adjustment track", () => {
    const tracks = [track("adjustment", { type: "adjustment" })];
    const result = stepTrackPan(tracks, "adjustment", "right");
    expect(result).toEqual({ tracks, changed: false, pan: 0, trackLabel: "adjustment", reason: "unsupported" });
    expect(result.tracks).toBe(tracks);
  });
});

describe("isTrackMixerModified / resetAllTrackMixers と pan (AP-J-07〜08)", () => {
  it("AP-J-07 isTrackMixerModified: pan ≠ 0 だけで true、0 と undefined は false", () => {
    expect(isTrackMixerModified(track("a"))).toBe(false);
    expect(isTrackMixerModified(track("a", { pan: 0 }))).toBe(false);
    expect(isTrackMixerModified(track("a", { pan: -0 }))).toBe(false);
    expect(isTrackMixerModified(track("a", { pan: undefined }))).toBe(false);
    expect(isTrackMixerModified(track("a", { pan: Number.NaN }))).toBe(false);
    expect(isTrackMixerModified(track("a", { pan: 0.004 }))).toBe(false);
    for (const pan of [0.01, -0.01, 0.5, -1, 1]) expect(isTrackMixerModified(track("a", { pan })), `pan ${pan}`).toBe(true);
    // 他の項目が中立でも pan だけで modified
    expect(isTrackMixerModified(track("a", { volume: 1, isMuted: false, isSolo: false, pan: 0.2 }))).toBe(true);
    // 従来の条件は保たれる
    expect(isTrackMixerModified(track("a", { volume: 0.5 }))).toBe(true);
    expect(isTrackMixerModified(track("a", { isMuted: true }))).toBe(true);
    expect(isTrackMixerModified(track("a", { isSolo: true }))).toBe(true);
  });

  it("AP-J-08 resetAllTrackMixers: pan を消し volume / mute / solo も戻す。中立トラックは同一参照、全中立なら同じ配列", () => {
    const neutral = track("n");
    const panOnly = track("p", { pan: -0.6 });
    const all = track("m", { volume: 0.4, isMuted: true, isSolo: true, pan: 0.9, type: "bgm" });
    const video = track("v", { type: "video", volume: 0.5, pan: 0.1 });
    const tracks: TimelineTrack[] = [neutral, panOnly, all, video];
    const next = resetAllTrackMixers(tracks);
    expect(next).not.toBe(tracks);
    expect(next[0]).toBe(neutral);
    for (const index of [1, 2, 3]) {
      expect(hasKey(next[index]!, "pan"), `トラック ${index} の pan キー`).toBe(false);
      expect(next[index]).toMatchObject({ volume: 1, isMuted: false, isSolo: false });
    }
    expect(next[1]).toMatchObject({ id: "p" });
    expect(next[2]).toMatchObject({ id: "m", type: "bgm" });
    // 元は変わらない
    expect(panOf(tracks[1])).toBe(-0.6);
    expect(panOf(tracks[2])).toBe(0.9);
    expect(tracks[2]!.volume).toBe(0.4);
    // 全中立なら同じ配列
    const clean: TimelineTrack[] = [track("a"), track("b", { type: "bgm" })];
    expect(resetAllTrackMixers(clean)).toBe(clean);
    // 一度リセットした結果はもう中立
    expect(resetAllTrackMixers(next)).toBe(next);
  });
});

describe("パンの表示 (AP-J-09〜10)", () => {
  it('AP-J-09 panToLabel: 0 / undefined / NaN は "C"、−0.3 は "L30"、1 は "R100"、0.05 は "R5"', () => {
    const { panToLabel } = loadPan();
    for (const center of [0, -0, undefined, Number.NaN]) expect(panToLabel(center), String(center)).toBe("C");
    expect(panToLabel(-0.3)).toBe("L30");
    expect(panToLabel(1)).toBe("R100");
    expect(panToLabel(0.05)).toBe("R5");
    expect(panToLabel(-1)).toBe("L100");
    expect(panToLabel(0.3)).toBe("R30");
    expect(panToLabel(-0.05)).toBe("L5");
    // 0.01 刻みの全点で、浮動小数点の誤差に左右されない
    for (let k = 1; k <= 100; k++) {
      expect(panToLabel(k / 100), `R ${k}`).toBe(`R${k}`);
      expect(panToLabel(-k / 100), `L ${k}`).toBe(`L${k}`);
    }
  });

  it('AP-J-10 panToSpokenLabel: "中央" / "左30%" / "右100%"', () => {
    const { panToSpokenLabel } = loadPan();
    for (const center of [0, -0, undefined, Number.NaN]) expect(panToSpokenLabel(center), String(center)).toBe("中央");
    expect(panToSpokenLabel(-0.3)).toBe("左30%");
    expect(panToSpokenLabel(1)).toBe("右100%");
    expect(panToSpokenLabel(0.05)).toBe("右5%");
    expect(panToSpokenLabel(-1)).toBe("左100%");
    expect(panToSpokenLabel(0.5)).toBe("右50%");
    // 方向は文字で伝える(色や記号だけに頼らない)
    for (let k = 1; k <= 100; k++) {
      expect(panToSpokenLabel(k / 100), `右 ${k}`).toBe(`右${k}%`);
      expect(panToSpokenLabel(-k / 100), `左 ${k}`).toBe(`左${k}%`);
    }
  });
});

describe("聞こえ方と pan (AP-J-11)", () => {
  it("AP-J-11 isTrackAudible は pan に依存しない", () => {
    const flags = [false, true];
    for (const isMuted of flags) {
      for (const isSolo of flags) {
        for (const isHidden of flags) {
          const plainA = track("a", { isMuted, isSolo, isHidden });
          const plainB = track("b");
          const pannedA = track("a", { isMuted, isSolo, isHidden, pan: -1 });
          const pannedB = track("b", { pan: 1 });
          for (const [plain, panned] of [[plainA, pannedA], [plainB, pannedB]] as const) {
            expect(isTrackAudible(panned, [pannedA, pannedB]), `muted=${isMuted} solo=${isSolo} hidden=${isHidden} ${plain.id}`)
              .toBe(isTrackAudible(plain, [plainA, plainB]));
          }
        }
      }
    }
    // 端いっぱいに振ったトラックも、聞こえるかどうかは従来どおり
    const left = track("l", { pan: -1 });
    expect(isTrackAudible(left, [left])).toBe(true);
    const mutedRight = track("r", { pan: 1, isMuted: true });
    expect(isTrackAudible(mutedRight, [mutedRight])).toBe(false);
  });
});

describe("sanitizeClipTiming と pan (AP-J-12)", () => {
  const clip = (id: string, patch: Record<string, unknown> = {}): TimelineClip => ({
    id, sourceUri: "file:///a.mp4", name: id, duration: 10, trimStart: 0, trimEnd: 10, timelineOffset: 0, speed: 1, volume: 1, ...patch,
  }) as TimelineClip;

  it("AP-J-12 sanitizeClipTiming は next のトラックの pan を保持する", () => {
    const prev: TimelineTrack[] = [track("a", { clips: [clip("c1", { timelineOffset: 3 })], pan: 0.9 })];
    // タイミングが壊れたクリップを直す経路でも、next のトラックの pan(prev とは別の値)を保つ
    const next: TimelineTrack[] = [track("a", { clips: [clip("c1", { timelineOffset: Number.NaN })], pan: -0.4 })];
    const fixed = sanitizeClipTiming(next, prev);
    expect(fixed).not.toBe(next);
    expect(fixed[0]!.clips[0]!.timelineOffset).toBe(3);
    expect(panOf(fixed[0])).toBe(-0.4);
    expect(fixed[0]).toMatchObject({ id: "a", volume: 1, isMuted: false, isSolo: false });

    // next に pan が無ければ、prev の pan を持ち込まない
    const noPan: TimelineTrack[] = [track("a", { clips: [clip("c1", { timelineOffset: Number.NaN })] })];
    const fixedNoPan = sanitizeClipTiming(noPan, prev);
    expect(hasKey(fixedNoPan[0]!, "pan")).toBe(false);

    // clips が配列でないときに prev のクリップへ戻す経路でも pan を保つ
    const brokenClips: TimelineTrack[] = [{ ...track("a", { pan: 0.7 }), clips: undefined as unknown as TimelineClip[] }];
    const fixedClips = sanitizeClipTiming(brokenClips, prev);
    expect(panOf(fixedClips[0])).toBe(0.7);
    expect(fixedClips[0]!.clips).toHaveLength(1);

    // きれいな入力は同じ配列のまま(pan を持つトラックも)
    const clean: TimelineTrack[] = [track("a", { clips: [clip("c1")], pan: 0.25 })];
    expect(sanitizeClipTiming(clean, prev)).toBe(clean);
    expect(panOf(clean[0])).toBe(0.25);
  });
});
