/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): プロジェクトのバックアップ(JSON)の往復とサニタイズ。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§1 の project-backup 行と §5.1 のファイル project-backup-pan(AP-J-13〜16)。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 不正値のうち JSON.stringify で表せないもの(1e999、−0)は、封筒の文字列に生の語句を差し込んで作る。
 * AP-J-14 の「旧バックアップ」は pan を一切持たないので、実装前から通る(PIN)。
 */
import { describe, expect, it } from "vitest";
import type { VideoProject } from "../lib/editor-context";
import { PROJECT_BACKUP_SCHEMA, PROJECT_BACKUP_VERSION, parseProjectBackup, serializeProjectBackup } from "../lib/project-backup";

type Obj = Record<string, unknown>;

const clip = (id: string, o: Obj = {}): Obj => ({
  id, sourceUri: "file:///a.mp4", name: id, duration: 10, trimStart: 0, trimEnd: 10, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const track = (id: string, type: string, o: Obj = {}): Obj => ({
  id, type, label: id, clips: [clip(`${id}-c`)], isMuted: false, isSolo: false, volume: 1, color: "#000", ...o,
});
const projectOf = (tracks: Obj[]): Obj => ({
  id: "proj_a", title: "パン", videoUri: "file:///videos/main.mp4", thumbnailUri: null, duration: 12.5,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z", trimStart: 0, trimEnd: 12.5, filter: null,
  textOverlay: null, textOverlays: [], bgmTrack: null, speed: 1, frameLayout: "single", frameSlots: [], tracks,
});

const TOKEN = "@@PAN@@";
/** 封筒の JSON 文字列。raw があれば、"@@PAN@@" の文字列リテラルを raw の語句に置き換える */
function envelope(project: Obj, raw?: string): string {
  const text = JSON.stringify({ schema: PROJECT_BACKUP_SCHEMA, version: PROJECT_BACKUP_VERSION, exportedAt: "2026-02-01T00:00:00.000Z", project });
  if (raw === undefined) return text;
  expect(text, "差し込み先").toContain(`"${TOKEN}"`);
  return text.replace(`"${TOKEN}"`, raw);
}
const hasKey = (value: unknown, key: string) =>
  typeof value === "object" && value !== null && Object.prototype.hasOwnProperty.call(value, key);

function parsed(text: string) {
  const result = parseProjectBackup(text);
  expect(result.ok, "パースに成功すること").toBe(true);
  if (!result.ok) throw new Error("unreachable");
  return result;
}
const tracksOf = (result: ReturnType<typeof parsed>): Obj[] => (result.project.tracks ?? []) as unknown as Obj[];

describe("プロジェクトバックアップと pan (AP-J-13〜16)", () => {
  it("AP-J-13 往復: pan −0.35 が serialize → parse で保たれ、PROJECT_BACKUP_VERSION は 1", () => {
    expect(PROJECT_BACKUP_VERSION).toBe(1);
    const project = projectOf([track("a1", "audio", { pan: -0.35 }), track("b1", "bgm", { pan: 1 }), track("v1", "video")]) as unknown as VideoProject;
    const json = serializeProjectBackup(project, "2026-02-01T00:00:00.000Z");
    expect(JSON.parse(json).version).toBe(1);
    expect(JSON.parse(json).project.tracks[0].pan).toBe(-0.35);

    const result = parsed(json);
    expect(result.warnings).toStrictEqual([]);
    const tracks = tracksOf(result);
    expect(tracks).toHaveLength(3);
    expect(tracks[0]!.pan).toBe(-0.35);
    expect(tracks[1]!.pan).toBe(1);
    expect(hasKey(tracks[2], "pan"), "pan の無いトラックにキーを作らない").toBe(false);
    // 他の項目は従来どおり
    expect(tracks[0]).toMatchObject({ id: "a1", type: "audio", volume: 1, isMuted: false, isSolo: false });

    // もう一度往復しても変わらない
    const again = parsed(serializeProjectBackup(result.project, "2026-02-01T00:00:00.000Z"));
    expect(tracksOf(again).map((t) => t.pan)).toStrictEqual([-0.35, 1, undefined]);
  });

  it("AP-J-14 pan の無い旧バックアップは pan キー無しで復元され、警告は増えない", () => {
    const old = envelope(projectOf([track("a1", "audio"), track("b1", "bgm", { volume: 0.5 }), track("v1", "video")]));
    expect(old).not.toContain("pan");
    const result = parsed(old);
    expect(result.warnings).toStrictEqual([]);
    for (const t of tracksOf(result)) expect(hasKey(t, "pan"), `${String(t.id)} に pan キーを作らない`).toBe(false);
    expect(tracksOf(result)[1]).toMatchObject({ id: "b1", volume: 0.5 });
    expect(JSON.stringify(result.project)).not.toContain("pan");
  });

  it("AP-J-15 不正 pan: \"0.5\" / null / true / {} / 1e999 / 0 / −0 はキー削除、7 は 1、−7 は −1、0.257 は 0.26、警告なし", () => {
    const base = projectOf([track("a1", "audio", { pan: TOKEN })]);
    const cases: [string, string | undefined, number | undefined][] = [
      ['"0.5" の文字列', '"0.5"', undefined],
      ["null", "null", undefined],
      ["true", "true", undefined],
      ["false", "false", undefined],
      ["{}", "{}", undefined],
      ["[]", "[]", undefined],
      ["[0.5]", "[0.5]", undefined],
      ["1e999", "1e999", undefined],
      ["-1e999", "-1e999", undefined],
      ["0", "0", undefined],
      ["-0", "-0", undefined],
      ["0.004(丸めて 0)", "0.004", undefined],
      ["7", "7", 1],
      ["-7", "-7", -1],
      ["1e300", "1e300", 1],
      ["0.257", "0.257", 0.26],
      ["-0.257", "-0.257", -0.26],
      ["0.5(正常)", "0.5", 0.5],
      ["-1(端)", "-1", -1],
    ];
    for (const [label, raw, want] of cases) {
      const result = parsed(envelope(base, raw));
      expect(result.warnings, `${label}: 警告なし`).toStrictEqual([]);
      const t = tracksOf(result)[0]!;
      if (want === undefined) {
        expect(hasKey(t, "pan"), `${label}: キー削除`).toBe(false);
      } else {
        expect(t.pan, label).toBe(want);
        expect(Object.is(t.pan, -0), `${label}: −0 でない`).toBe(false);
      }
      // 他の項目は保たれ、トラックは落ちない
      expect(tracksOf(result)).toHaveLength(1);
      expect(t).toMatchObject({ id: "a1", type: "audio", volume: 1 });
      expect((t.clips as unknown[]).length).toBe(1);
    }
    // 数値でない値(文字列)を、数値に読み替えて採用しない
    expect(hasKey(tracksOf(parsed(envelope(base, '"1"')))[0], "pan")).toBe(false);
    // pan を持たない他のトラックはそのまま
    const other = projectOf([track("a1", "audio", { pan: TOKEN }), track("b1", "bgm")]);
    const mixed = parsed(envelope(other, "0.5"));
    expect(tracksOf(mixed).map((t) => t.pan)).toStrictEqual([0.5, undefined]);
  });

  it("AP-J-16 compound.tracks 内のトラックにも同じサニタイズが掛かる", () => {
    const inner = (pan: unknown): Obj => track("ia", "audio", { pan });
    const compoundClip = (tracks: Obj[]): Obj => clip("cc", { compound: { clips: [], tracks } });
    const text = (tracks: Obj[], raw?: string) => envelope(projectOf([track("a1", "audio", { clips: [compoundClip(tracks)] })]), raw);
    const compoundTracksOf = (result: ReturnType<typeof parsed>): Obj[] => {
      const outer = tracksOf(result)[0]!;
      const cc = (outer.clips as Obj[])[0]!;
      return (cc.compound as { tracks: Obj[] }).tracks;
    };

    // 正常値は保たれ、警告なし
    const ok = parsed(text([inner(-0.35), inner(1)]));
    expect(ok.warnings).toStrictEqual([]);
    expect(compoundTracksOf(ok).map((t) => t.pan)).toStrictEqual([-0.35, 1]);

    // 範囲外はクランプ、丸め
    const ranged = parsed(text([inner(7), inner(-7), inner(0.257)]));
    expect(compoundTracksOf(ranged).map((t) => t.pan)).toStrictEqual([1, -1, 0.26]);
    expect(ranged.warnings).toStrictEqual([]);

    // 不正値と 0 はキー削除
    for (const raw of ['"0.5"', "null", "true", "{}", "1e999", "0", "-0"]) {
      const result = parsed(text([inner(TOKEN)], raw));
      expect(result.warnings, `${raw}: 警告なし`).toStrictEqual([]);
      const t = compoundTracksOf(result)[0]!;
      expect(hasKey(t, "pan"), `${raw}: キー削除`).toBe(false);
      expect(t).toMatchObject({ id: "ia", type: "audio" });
    }

    // 外側のトラックの pan も同時に処理される
    const both = envelope(
      projectOf([track("a1", "audio", { pan: 0.257, clips: [compoundClip([inner(-7)])] })]),
    );
    const bothResult = parsed(both);
    expect(tracksOf(bothResult)[0]!.pan).toBe(0.26);
    expect(compoundTracksOf(bothResult)[0]!.pan).toBe(-1);
  });
});
