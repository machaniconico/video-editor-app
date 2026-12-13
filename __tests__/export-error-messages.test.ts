import { describe, expect, it } from "vitest";
import { formatExportError } from "../lib/export-error-messages";
import {
  ExportError,
  ExportUnavailableError,
  ExportUnsupportedError,
  type ExportErrorCode,
} from "../lib/export-runner";

const cases = {
  E_BUSY: { title: "別の動画を書き出し中です", hint: "終わってから", canRetry: true },
  E_CANCELLED: { title: "書き出しをキャンセルしました", hint: "やり直せます", canRetry: true },
  E_PLAN_VERSION: { title: "書き出し機能の更新が必要です", hint: "最新版", canRetry: false },
  E_PLAN_INVALID: { title: "編集内容を確認してください", hint: "編集を見直して", canRetry: false },
  E_INPUT_UNREADABLE: { title: "素材を読み込めませんでした", hint: "読み込み直して", canRetry: false },
  E_OUTPUT_UNWRITABLE: { title: "動画ファイルを作成できませんでした", hint: "空き容量", canRetry: true },
  E_CODEC_UNSUPPORTED: { title: "この動画形式は使えません", hint: "別の圧縮方式", canRetry: true },
  E_ENCODER: { title: "動画を作成できませんでした", hint: "フレームレートを下げて", canRetry: true },
  E_INTERRUPTED: { title: "書き出しが中断されました", hint: "アプリを開いたまま", canRetry: true },
  E_UNAVAILABLE: { title: "この環境では書き出せません", hint: "開発ビルドを開いて", canRetry: false },
  E_UNSUPPORTED_FEATURE: { title: "一部の編集を書き出せません", hint: "効果や再生設定", canRetry: false },
  E_PERMISSION: { title: "写真ライブラリへのアクセスが必要です", hint: "写真への追加を許可", canRetry: true },
  E_SAVE: { title: "動画を保存できませんでした", hint: "空き容量と写真へのアクセス許可", canRetry: true },
  E_UNKNOWN: { title: "動画を書き出せませんでした", hint: "設定を見直して", canRetry: true },
} satisfies Record<ExportErrorCode, { title: string; hint: string; canRetry: boolean }>;

const internalDetail = "E_NATIVE_PRIVATE at /private/internal/clip.mp4";

function expectLocalized(error: unknown) {
  const result = formatExportError(error);
  expect(result.message).toMatch(/[ぁ-んァ-ン一-龯]/);
  expect(JSON.stringify(result)).not.toMatch(/E_[A-Z_]+|\/private\//);
  return result;
}

describe("formatExportError", () => {
  it.each(Object.keys(cases) as ExportErrorCode[])("localizes %s and ignores native details", (code) => {
    const expected = cases[code];
    const result = expectLocalized(new ExportError(code, internalDetail));
    expect(result.title).toBe(expected.title);
    expect(result.recoveryHint).toContain(expected.hint);
    expect(result.canRetry).toBe(expected.canRetry);
  });

  it("retains the development-build message for ExportUnavailableError", () => {
    const result = expectLocalized(new ExportUnavailableError());
    expect(result.message).toBe("書き出しには iOS または Android の開発ビルドが必要です。");
    expect(result.canRetry).toBe(false);
  });

  it("localizes ExportUnsupportedError without leaking internal feature identifiers", () => {
    const result = expectLocalized(new ExportUnsupportedError(["time.reverse", "E_PRIVATE_FEATURE"], "limit"));
    expect(result.title).toBe(cases.E_UNSUPPORTED_FEATURE.title);
    expect(JSON.stringify(result)).not.toContain("time.reverse");
  });

  const unknownValues = [
    ["generic Error", new Error(internalDetail)],
    ["string", internalDetail],
    ["object with a code", { code: "E_BUSY", message: internalDetail }],
    ["null", null],
    ["undefined", undefined],
    ["number", 42],
    ["unrecognized runtime code", new ExportError("E_FUTURE_CODE" as ExportErrorCode, internalDetail)],
  ] as const;

  it.each(unknownValues)("uses a safe fallback for %s", (_label, value) => {
    expect(expectLocalized(value)).toEqual(formatExportError(new ExportError("E_UNKNOWN")));
  });
});
