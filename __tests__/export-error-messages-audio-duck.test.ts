/**
 * audio.duck(Track 1B-2)R3 受け入れテスト(凍結対象): 自動ダッキングの上限エラーの文言。
 * 正本は SPEC `.omc/plans/render-plan-v2-audio-duck-spec.md` §6.3・§11.1 のファイル F(AD-J-47)。
 *
 * "DUCK_LIMIT" は実装前の PlanError コンストラクタ型に無いので `as never` で渡す(型の追加は実装側の仕事)。
 * LAYER_LIMIT / LUT_LIMIT の確認は文言の PIN で、実装前から通ってよい。
 */
import { describe, expect, it } from "vitest";
import { formatExportError } from "../lib/export-error-messages";
import { PlanError } from "../lib/render-plan";

const DUCK_LIMIT_MESSAGE = {
  title: "自動ダッキングの区間が多すぎます",
  message: "1 本のクリップに掛けられる自動ダッキングの回数を超えました。",
  recoveryHint: "クリップを分割するか、自動ダッキングをオフにしてから、もう一度お試しください。",
  canRetry: false,
};

const LAYER_LIMIT_MESSAGE = {
  title: "映像トラックが多すぎます",
  message: "映像トラックを重ねて書き出せるのは 4 本までです。使わないトラックを非表示にしてください。",
  recoveryHint: "使わない映像トラックを非表示にしてから、もう一度お試しください。",
  canRetry: false,
};

const LUT_LIMIT_MESSAGE = {
  title: "色の設定が多すぎます",
  message: "1 本の動画で使える色の組み合わせは 8 種類までです。",
  recoveryHint: "調整レイヤーを減らすか、同じ設定にそろえてから、もう一度お試しください。",
  canRetry: false,
};

describe("formatExportError と DUCK_LIMIT (AD-J-47)", () => {
  it("AD-J-47 PlanError(DUCK_LIMIT) は専用の文言になり、再試行は不可。missing は持たない", () => {
    const error = new PlanError("DUCK_LIMIT" as never);
    expect(error.code).toBe("DUCK_LIMIT");
    expect(error.missing, "DUCK_LIMIT は reverse 要求を持たない").toBeUndefined();
    expect(error).toBeInstanceOf(Error);

    expect(formatExportError(error)).toStrictEqual(DUCK_LIMIT_MESSAGE);
    // 呼ぶたびに新しいオブジェクトで、共有状態を持たない
    expect(formatExportError(error)).not.toBe(formatExportError(error));
  });

  it("AD-J-47 既存の LAYER_LIMIT / LUT_LIMIT の文言は変わらず、DUCK_LIMIT の文言と混ざらない", () => {
    expect(formatExportError(new PlanError("LAYER_LIMIT"))).toStrictEqual(LAYER_LIMIT_MESSAGE);
    expect(formatExportError(new PlanError("LUT_LIMIT"))).toStrictEqual(LUT_LIMIT_MESSAGE);
    expect(formatExportError(new PlanError("LAYER_LIMIT")).title).not.toBe(DUCK_LIMIT_MESSAGE.title);
    expect(formatExportError(new PlanError("LUT_LIMIT")).title).not.toBe(DUCK_LIMIT_MESSAGE.title);
  });
});
