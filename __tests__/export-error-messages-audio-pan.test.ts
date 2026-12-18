/**
 * audio.pan(トラックのステレオパン)R3 受け入れテスト(凍結対象): 書き出し画面の機能名ラベル。
 * 正本は R3 SPEC「トラックのステレオパン(audio.pan)」§2.5 と §5.1 のファイル export-error-messages-audio-pan(AP-J-44)。
 *
 * 旧ネイティブで ExportUnsupportedError(["audio.pan"]) になったとき、書き出し画面は機能名のラベルを表示する。
 * ラベルは app/export.tsx の FEATURE_LABELS にあり、ソースを読んで確かめる(既存の BL-J-50 などと同じ作り)。
 * 実装前は "audio.pan" のラベルが無いので RED。既存のラベルの文言と並びは PIN。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const exportSource = (): string => readFileSync(join(process.cwd(), "app/export.tsx"), "utf8");

describe("書き出し画面の機能名ラベル (AP-J-44)", () => {
  it('AP-J-44 機能名ラベル: "audio.pan" は「ステレオパン」で、ちょうど 1 つ、audio.fade の次・fx.blend の前に並ぶ', () => {
    const source = exportSource();
    expect(source).toMatch(/"audio\.pan":\s*"ステレオパン"/);
    expect(source.split('"audio.pan": "ステレオパン"').length - 1, "ラベルはちょうど 1 つ").toBe(1);
    expect(source.split('"audio.pan":').length - 1, "audio.pan のキーはちょうど 1 つ").toBe(1);

    // 昇順(audio.fade の次、fx.blend の前)
    const duck = source.indexOf('"audio.duck":');
    const eq = source.indexOf('"audio.eq":');
    const fade = source.indexOf('"audio.fade":');
    const pan = source.indexOf('"audio.pan":');
    const blend = source.indexOf('"fx.blend":');
    expect(duck).toBeGreaterThanOrEqual(0);
    expect(duck).toBeLessThan(eq);
    expect(eq).toBeLessThan(fade);
    expect(pan, "audio.fade の次").toBeGreaterThan(fade);
    expect(blend, "fx.blend の前").toBeGreaterThan(pan);
  });

  it("AP-J-44 既存のラベルは変わらない(PIN)", () => {
    const source = exportSource();
    expect(source).toMatch(/"audio\.duck":\s*"自動ダッキング"/);
    expect(source).toMatch(/"audio\.eq":\s*"音声イコライザー"/);
    expect(source).toMatch(/"audio\.fade":\s*"音声フェード"/);
    expect(source).toMatch(/"fx\.blend":\s*"ブレンドモード"/);
    expect(source).toMatch(/"layer\.multi":\s*"映像トラックの重ね合わせ（PiP）"/);
    expect(source).toMatch(/"fx\.chroma":\s*"クロマキー（背景透過）"/);
  });
});
