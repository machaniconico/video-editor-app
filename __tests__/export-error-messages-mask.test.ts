/**
 * fx.mask R3 受け入れテスト(凍結対象): マスク上限エラーの文言と、リアルタイムプレビューの理由の対応。
 * 正本は SPEC `.omc/plans/render-plan-v2-mask-spec.md` §5.3・§10.2(MK-J-70・71)。
 *
 * "MASK_LIMIT" は実装前の PlanError コンストラクタ型に無いので `as never` で渡す(型の追加は実装側の仕事)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatExportError } from "../lib/export-error-messages";
import { PlanError } from "../lib/render-plan";

describe("MASK_LIMIT (MK-J-70・71)", () => {
  it("MK-J-70 formatExportError(PlanError(MASK_LIMIT)) は専用の文言で、再試行は不可", () => {
    const error = new PlanError("MASK_LIMIT" as never);
    expect(error.code).toBe("MASK_LIMIT");
    expect(error.missing).toBeUndefined();
    expect(formatExportError(error)).toStrictEqual({
      title: "マスクが多すぎます",
      message: "1 つのクリップに掛けられるマスクは 8 個までです。",
      recoveryHint: "使わないマスクを削除してから、もう一度お試しください。",
      canRetry: false,
    });
  });

  it('MK-J-71 lib/preview/realtime-preview.ts の PLAN_ERROR_REASONS に MASK_LIMIT: "build-error" がある', () => {
    const source = readFileSync(join(process.cwd(), "lib/preview/realtime-preview.ts"), "utf8");
    expect(source).toMatch(/MASK_LIMIT:\s*"build-error"/);
  });
});
