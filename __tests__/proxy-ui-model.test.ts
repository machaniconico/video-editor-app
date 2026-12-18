/**
 * プロキシ自動トランスコード(proxy-transcode v1) R3 S7 独立受け入れテスト: UI モデル(lib/proxy-ui-model.ts)。
 * SPEC /tmp/px-spec.md §4・§5 のみから作成(実装は見ていない)。凍結対象: SPEC 改訂以外で編集しない。
 * 文言は SPEC §4.1 の表の逐語(全角括弧「（」「）」、三点リーダー「…」、句点「。」)。
 */
import { describe, expect, it, vi } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import type { ProxyConfig, ProxyEntry, ProxyState } from "../lib/proxy-media";
import {
  findMissingProxySourceUris,
  nextPreviewProxies,
  proxyBatchStatusText,
  proxyGenerateButtonState,
  shouldAutoGenerate,
} from "../lib/proxy-ui-model";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: {} }));

const CACHE = "file:///cache/";
const NOW = "2026-12-18T00:00:00.000Z";
const A = "file:///media/a.mp4";
const B = "file:///media/b.mp4";
const C = "file:///media/c.mp4";
const E = "content://media/external/video/media/5";
const MUSIC = "file:///media/music.mp3";

function fnv1a64Hex(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}
const refName = (source: string, maxResolution: number, quality: string) =>
  `proxy_${fnv1a64Hex(source)}_${maxResolution}${quality === "fast" ? "f" : "b"}.mp4`;
const cfg = (over: Partial<ProxyConfig> = {}): ProxyConfig => ({ enabled: true, maxResolution: 720, quality: "balanced", ...over });

function entryFor(source: string, config: ProxyConfig = cfg(), over: Partial<ProxyEntry> = {}): ProxyEntry {
  return {
    sourceUri: source,
    proxyUri: CACHE + refName(source, config.maxResolution, config.quality),
    createdAt: NOW,
    width: 1280,
    height: 720,
    sizeBytes: 1000,
    ...over,
  };
}
const entriesOf = (...list: ProxyEntry[]): Record<string, ProxyEntry> => Object.fromEntries(list.map((entry) => [entry.sourceUri, entry]));

function project(over: Record<string, unknown>): VideoProject {
  return {
    id: "p",
    title: "p",
    videoUri: "",
    thumbnailUri: null,
    duration: 10,
    tracks: [],
    frameSlots: [],
    voiceOvers: [],
    bgmTrack: null,
    ...over,
  } as unknown as VideoProject;
}
const clip = (sourceUri: string) => ({ id: sourceUri, sourceUri, name: "c", duration: 5, trimStart: 0, trimEnd: 5, timelineOffset: 0, speed: 1, volume: 1 });

// 初出順: A(メイン) → B(トラック) → C(フレームスロット) → E(2 つ目のプロジェクト)
const project1 = project({
  videoUri: A,
  tracks: [
    { id: "v", type: "video", label: "V", clips: [clip(B), clip(A)] },
    { id: "a", type: "audio", label: "A", clips: [clip(MUSIC)] },
  ],
  bgmTrack: { uri: "file:///media/bgm.mp3" },
  voiceOvers: [{ uri: "file:///media/voice.m4a", startTime: 0, duration: 1, volume: 1 }],
  frameSlots: [{ videoUri: C }],
});
const project2 = project({
  id: "p2",
  videoUri: "https://example.com/remote.mp4",
  tracks: [{ id: "v2", type: "video", label: "V2", clips: [clip("ph://asset/1"), clip(E), clip(B), clip("blob:abc"), clip("file:///media/../x.mp4")] }],
});

describe("proxy-ui-model: findMissingProxySourceUris", () => {
  it("PU-01 findMissingProxySourceUris は設定一致エントリの無い video 参照を初出順で返す", () => {
    expect(findMissingProxySourceUris([project1, project2], {}, cfg())).toEqual([A, B, C, E]);
    // 設定一致エントリがある素材は除く
    expect(findMissingProxySourceUris([project1, project2], entriesOf(entryFor(A)), cfg())).toEqual([B, C, E]);
    expect(findMissingProxySourceUris([project1, project2], entriesOf(entryFor(B), entryFor(E)), cfg())).toEqual([A, C]);
    expect(findMissingProxySourceUris([project1, project2], entriesOf(entryFor(A), entryFor(B), entryFor(C), entryFor(E)), cfg())).toEqual([]);
    // 空入力
    expect(findMissingProxySourceUris([], {}, cfg())).toEqual([]);
    expect(findMissingProxySourceUris([project({})], {}, cfg())).toEqual([]);
    // プロジェクトの順序がそのまま初出順になる
    expect(findMissingProxySourceUris([project2, project1], {}, cfg())).toEqual([E, B, A, C]);
    // 同じプロジェクトを重ねても重複しない
    expect(findMissingProxySourceUris([project1, project1], {}, cfg())).toEqual([A, B, C]);
  });

  it("PU-02 音声素材・孤立エントリ・変換不可スキームは対象外である", () => {
    const result = findMissingProxySourceUris([project1, project2], entriesOf(entryFor("file:///media/orphan.mp4")), cfg());
    // 音声(トラック audio / BGM / ナレーション)は対象外
    expect(result).not.toContain(MUSIC);
    expect(result).not.toContain("file:///media/bgm.mp3");
    expect(result).not.toContain("file:///media/voice.m4a");
    // 変換不可スキーム(https / blob / ph)と不正 URI は対象外
    expect(result).not.toContain("https://example.com/remote.mp4");
    expect(result).not.toContain("ph://asset/1");
    expect(result).not.toContain("blob:abc");
    expect(result).not.toContain("file:///media/../x.mp4");
    // どのプロジェクトにも参照されていない(孤立)エントリは結果に現れない
    expect(result).not.toContain("file:///media/orphan.mp4");
    expect(result).toEqual([A, B, C, E]);
    // 音声だけのプロジェクトは何も返さない
    const audioOnly = project({ videoUri: "", tracks: [{ id: "a", type: "audio", label: "A", clips: [clip(MUSIC)] }], bgmTrack: { uri: "file:///media/bgm.mp3" } });
    expect(findMissingProxySourceUris([audioOnly], {}, cfg())).toEqual([]);
    // 入力は変更されない
    const before = JSON.stringify([project1, project2]);
    findMissingProxySourceUris([project1, project2], {}, cfg());
    expect(JSON.stringify([project1, project2])).toBe(before);
  });

  it("PU-03 設定を 720 から 480 に変えると既存 720 プロキシの素材が未作成になる", () => {
    const at720 = entriesOf(entryFor(A, cfg()), entryFor(B, cfg()), entryFor(C, cfg()), entryFor(E, cfg()));
    expect(findMissingProxySourceUris([project1, project2], at720, cfg({ maxResolution: 720 }))).toEqual([]);
    expect(findMissingProxySourceUris([project1, project2], at720, cfg({ maxResolution: 480 }))).toEqual([A, B, C, E]);
    // 品質を変えても同様
    expect(findMissingProxySourceUris([project1, project2], at720, cfg({ quality: "fast" }))).toEqual([A, B, C, E]);
    // 一部だけ現行設定なら、その素材だけが除かれる
    const mixed = entriesOf(entryFor(A, cfg({ maxResolution: 480 })), entryFor(B, cfg()));
    expect(findMissingProxySourceUris([project1, project2], mixed, cfg({ maxResolution: 480 }))).toEqual([B, C, E]);
    // 命名規則外(旧形式)のエントリは設定一致とみなさない
    const legacy = entriesOf(entryFor(A, cfg(), { proxyUri: `${CACHE}proxy_a.mp4` }));
    expect(findMissingProxySourceUris([project1, project2], legacy, cfg())).toEqual([A, B, C, E]);
  });
});

describe("proxy-ui-model: proxyBatchStatusText", () => {
  const progress = (over: Record<string, unknown> = {}) => ({
    total: 5,
    completed: 2,
    failed: 0,
    currentSourceUri: A as string | null,
    currentFraction: 0.35,
    overallFraction: 0.47,
    ...over,
  });
  const result = (over: Record<string, unknown> = {}) => ({
    outcome: "completed",
    created: 3,
    reused: 0,
    skipped: 0,
    failed: 0,
    outcomes: [],
    ...over,
  });
  type TextInput = Parameters<typeof proxyBatchStatusText>[0];
  const text = (value: Record<string, unknown>) => proxyBatchStatusText(value as unknown as TextInput);

  it("PU-04 進行中の文言は「プロキシを生成中… 2/5 件（47%）」になる", () => {
    expect(text(progress())).toBe("プロキシを生成中… 2/5 件（47%）");
    // percent = floor(overallFraction × 100)
    expect(text(progress({ overallFraction: 0.4799 }))).toBe("プロキシを生成中… 2/5 件（47%）");
    expect(text(progress({ overallFraction: 0.4 }))).toBe("プロキシを生成中… 2/5 件（40%）");
    expect(text(progress({ overallFraction: 0.475 }))).toBe("プロキシを生成中… 2/5 件（47%）");
    expect(text(progress({ completed: 0, overallFraction: 0 }))).toBe("プロキシを生成中… 0/5 件（0%）");
    expect(text(progress({ completed: 0, overallFraction: 0.005 }))).toBe("プロキシを生成中… 0/5 件（0%）");
    expect(text(progress({ completed: 4, overallFraction: 0.999 }))).toBe("プロキシを生成中… 4/5 件（99%）");
    expect(text(progress({ completed: 5, overallFraction: 1 }))).toBe("プロキシを生成中… 5/5 件（100%）");
    expect(text(progress({ total: 12, completed: 11, overallFraction: 0.95 }))).toBe("プロキシを生成中… 11/12 件（95%）");
    // 現在の素材がなくても進行中の文言
    expect(text(progress({ currentSourceUri: null, currentFraction: 0 }))).toBe("プロキシを生成中… 2/5 件（47%）");
  });

  it("PU-05 完了・失敗あり・生成不要・キャンセル・中断・保存不可・非対応の文言が一致する", () => {
    // 完了(失敗 0、生成 1 件以上)
    expect(text(result({ created: 3 }))).toBe("プロキシを 3 件生成しました。");
    expect(text(result({ created: 1, reused: 4, skipped: 2 }))).toBe("プロキシを 1 件生成しました。");
    // 完了(失敗あり)
    expect(text(result({ created: 2, failed: 1 }))).toBe("プロキシを 2 件生成しました。失敗 1 件。");
    expect(text(result({ created: 0, failed: 3 }))).toBe("プロキシを 0 件生成しました。失敗 3 件。");
    // 完了(生成 0、失敗 0)
    expect(text(result({ created: 0, failed: 0 }))).toBe("生成が必要なプロキシはありません。");
    expect(text(result({ created: 0, reused: 6, failed: 0 }))).toBe("生成が必要なプロキシはありません。");
    // キャンセル・中断
    expect(text(result({ outcome: "cancelled", created: 2 }))).toBe("プロキシの生成をキャンセルしました（2 件生成済み）。");
    expect(text(result({ outcome: "cancelled", created: 0 }))).toBe("プロキシの生成をキャンセルしました（0 件生成済み）。");
    expect(text(result({ outcome: "interrupted", created: 4 }))).toBe("プロキシの生成が中断されました（4 件生成済み）。");
    expect(text(result({ outcome: "interrupted", created: 0 }))).toBe("プロキシの生成が中断されました（0 件生成済み）。");
    // 保存不可・非対応
    expect(text(result({ outcome: "output-unwritable", created: 1 }))).toBe("プロキシを保存できませんでした。空き容量を確認してください。");
    expect(text(result({ outcome: "unsupported", created: 0 }))).toBe("この環境ではプロキシを生成できません。");
    // 失敗があってもキャンセル・中断の文言は created だけを使う
    expect(text(result({ outcome: "cancelled", created: 1, failed: 2 }))).toBe("プロキシの生成をキャンセルしました（1 件生成済み）。");
  });
});

describe("proxy-ui-model: proxyGenerateButtonState", () => {
  const base = { enabled: true, supported: true, missingCount: 3, generating: false, busy: false };
  const label = (n: number) => `未作成のプロキシを生成（${n} 件）`;

  it("PU-06 OFF・未作成 0・非対応・生成中・busy でボタンが無効になり、ラベルに件数が入る", () => {
    const ready = proxyGenerateButtonState(base);
    expect(ready.label).toBe(label(3));
    expect(ready.disabled).toBe(false);
    expect(proxyGenerateButtonState({ ...base, missingCount: 12 }).label).toBe(label(12));
    expect(proxyGenerateButtonState({ ...base, missingCount: 1 })).toMatchObject({ label: label(1), disabled: false });

    const off = proxyGenerateButtonState({ ...base, enabled: false });
    expect(off.disabled).toBe(true);
    expect(off.label).toBe(label(3));
    expect(off.note).toBe("プロキシ編集をオンにすると生成できます。");

    const none = proxyGenerateButtonState({ ...base, missingCount: 0 });
    expect(none.disabled).toBe(true);
    expect(none.label).toBe(label(0));

    const unsupported = proxyGenerateButtonState({ ...base, supported: false });
    expect(unsupported.disabled).toBe(true);
    expect(unsupported.label).toBe(label(3));
    expect(unsupported.note).toBe("この環境ではプロキシを生成できません。");

    const generating = proxyGenerateButtonState({ ...base, generating: true });
    expect(generating.disabled).toBe(true);
    expect(generating.label).toBe(label(3));

    const busy = proxyGenerateButtonState({ ...base, busy: true });
    expect(busy.disabled).toBe(true);
    expect(busy.label).toBe(label(3));

    // 複数の理由が重なっても無効のまま
    expect(proxyGenerateButtonState({ enabled: false, supported: false, missingCount: 0, generating: true, busy: true }).disabled).toBe(true);
    // 有効になるのは全条件が揃ったときだけ
    for (const key of ["enabled", "supported"] as const) {
      expect(proxyGenerateButtonState({ ...base, [key]: false }).disabled, key).toBe(true);
    }
    for (const key of ["generating", "busy"] as const) {
      expect(proxyGenerateButtonState({ ...base, [key]: true }).disabled, key).toBe(true);
    }
  });
});

describe("proxy-ui-model: nextPreviewProxies / shouldAutoGenerate", () => {
  const state = (over: Partial<ProxyState> = {}): ProxyState => ({
    config: cfg(),
    entries: entriesOf(entryFor(A), entryFor(B)),
    ...over,
  });

  it("PU-07 nextPreviewProxies は再生中に適用済みの参照を返す", () => {
    const applied = state();
    const latest = state({ entries: entriesOf(entryFor(A), entryFor(B), entryFor(C)) });
    expect(nextPreviewProxies(applied, latest, true)).toBe(applied);
    expect(nextPreviewProxies(applied, null, true)).toBe(applied);
    expect(nextPreviewProxies(applied, state({ config: cfg({ maxResolution: 480 }) }), true)).toBe(applied);
    expect(nextPreviewProxies(null, latest, true)).toBeNull();
    expect(nextPreviewProxies(null, null, true)).toBeNull();
    // 入力は変更されない
    expect(Object.keys(applied.entries)).toEqual([A, B]);
  });

  it("PU-08 nextPreviewProxies は一時停止中に最新を適用する", () => {
    const applied = state();
    const withNew = state({ entries: entriesOf(entryFor(A), entryFor(B), entryFor(C)) });
    const next = nextPreviewProxies(applied, withNew, false);
    expect(next).not.toBe(applied);
    expect(next).toEqual(withNew);
    // 初回(適用済みなし)も最新を適用
    expect(nextPreviewProxies(null, withNew, false)).toEqual(withNew);
    // 設定の変更・エントリの内容変更も適用される
    const changedConfig = state({ config: cfg({ enabled: false }) });
    expect(nextPreviewProxies(applied, changedConfig, false)).toEqual(changedConfig);
    const changedEntry = state({ entries: entriesOf(entryFor(A, cfg(), { sizeBytes: 999 }), entryFor(B)) });
    expect(nextPreviewProxies(applied, changedEntry, false)).toEqual(changedEntry);
    // エントリが消えた場合も適用される
    const removed = state({ entries: entriesOf(entryFor(A)) });
    expect(nextPreviewProxies(applied, removed, false)).toEqual(removed);
  });

  it("PU-09 nextPreviewProxies は内容が同じなら適用済みの参照を返す", () => {
    const applied = state();
    // 別オブジェクトだが内容が同じ
    const same = state({ entries: { ...applied.entries } });
    expect(same).not.toBe(applied);
    expect(nextPreviewProxies(applied, same, false)).toBe(applied);
    // 深いコピー
    const cloned = JSON.parse(JSON.stringify(applied)) as ProxyState;
    expect(nextPreviewProxies(applied, cloned, false)).toBe(applied);
    // キーの並びが違っても内容が同じ
    const reordered = state({ entries: { [B]: entryFor(B), [A]: entryFor(A) } });
    expect(nextPreviewProxies(applied, reordered, false)).toBe(applied);
    // 同一参照
    expect(nextPreviewProxies(applied, applied, false)).toBe(applied);
    // 両方 null
    expect(nextPreviewProxies(null, null, false)).toBeNull();
    // 再生中も適用済みの参照
    expect(nextPreviewProxies(applied, same, true)).toBe(applied);
  });

  it("PU-10 shouldAutoGenerate は focused・appActive・enabled・supported が全て真のときだけ true になる", () => {
    for (let mask = 0; mask < 16; mask += 1) {
      const input = { focused: (mask & 1) !== 0, appActive: (mask & 2) !== 0, enabled: (mask & 4) !== 0, supported: (mask & 8) !== 0 };
      expect(shouldAutoGenerate(input), JSON.stringify(input)).toBe(mask === 15);
    }
    expect(shouldAutoGenerate({ focused: true, appActive: true, enabled: true, supported: true })).toBe(true);
  });
});
