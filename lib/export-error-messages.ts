import { ExportError, type ExportErrorCode } from "./export-runner";
import { PlanError } from "./render-plan/types";

type ExportErrorMessage = {
  title: string;
  message: string;
  recoveryHint?: string;
  canRetry: boolean;
};

const messages: Record<ExportErrorCode, ExportErrorMessage> = {
  E_BUSY: {
    title: "別の動画を書き出し中です",
    message: "一度に書き出せる動画は1本です。",
    recoveryHint: "進行中の書き出しが終わってから、もう一度お試しください。",
    canRetry: true,
  },
  E_CANCELLED: {
    title: "書き出しをキャンセルしました",
    message: "編集内容はそのままです。",
    recoveryHint: "必要なときに、書き出しをやり直せます。",
    canRetry: true,
  },
  E_PLAN_VERSION: {
    title: "書き出し機能の更新が必要です",
    message: "このバージョンでは、現在の編集内容を書き出せません。",
    recoveryHint: "アプリを最新版に更新してからお試しください。",
    canRetry: false,
  },
  E_PLAN_INVALID: {
    title: "編集内容を確認してください",
    message: "現在の編集内容から動画を作成できませんでした。",
    recoveryHint: "編集画面に戻り、直前に追加したクリップや編集を見直してください。",
    canRetry: false,
  },
  E_INPUT_UNREADABLE: {
    title: "素材を読み込めませんでした",
    message: "動画や音声のファイルを開けませんでした。",
    recoveryHint: "編集画面に戻り、開けない素材を端末に保存してから読み込み直してください。",
    canRetry: false,
  },
  E_OUTPUT_UNWRITABLE: {
    title: "動画ファイルを作成できませんでした",
    message: "端末に書き出し用のファイルを作成できませんでした。",
    recoveryHint: "端末の空き容量を確認してから、もう一度お試しください。",
    canRetry: true,
  },
  E_CODEC_UNSUPPORTED: {
    title: "この動画形式は使えません",
    message: "選択した圧縮方式は、この端末での書き出しに対応していません。",
    recoveryHint: "書き出し設定で、別の圧縮方式や低い解像度をお試しください。",
    canRetry: true,
  },
  E_ENCODER: {
    title: "動画を作成できませんでした",
    message: "編集中の素材を1本の動画にまとめる処理に失敗しました。",
    recoveryHint: "解像度やフレームレートを下げて、もう一度お試しください。",
    canRetry: true,
  },
  E_INTERRUPTED: {
    title: "書き出しが中断されました",
    message: "動画の書き出しが完了する前に処理が止まりました。",
    recoveryHint: "アプリを開いたまま、もう一度お試しください。",
    canRetry: true,
  },
  E_UNAVAILABLE: {
    title: "この環境では書き出せません",
    message: "書き出しには iOS または Android の開発ビルドが必要です。",
    recoveryHint: "iOS または Android の端末で開発ビルドを開いてください。",
    canRetry: false,
  },
  E_UNSUPPORTED_FEATURE: {
    title: "一部の編集を書き出せません",
    message: "この端末の書き出し機能は、プロジェクト内の一部の編集に対応していません。",
    recoveryHint: "編集画面に戻り、使っている効果や再生設定を見直してください。",
    canRetry: false,
  },
  E_PERMISSION: {
    title: "写真ライブラリへのアクセスが必要です",
    message: "動画を写真ライブラリに保存する許可がありません。",
    recoveryHint: "端末の設定で、このアプリに写真への追加を許可してください。",
    canRetry: true,
  },
  E_SAVE: {
    title: "動画を保存できませんでした",
    message: "書き出した動画を写真ライブラリに保存できませんでした。",
    recoveryHint: "端末の空き容量と写真へのアクセス許可を確認して、もう一度お試しください。",
    canRetry: true,
  },
  E_UNKNOWN: {
    title: "動画を書き出せませんでした",
    message: "書き出し中に問題が発生しました。",
    recoveryHint: "もう一度お試しください。繰り返し失敗する場合は、書き出し設定を見直してください。",
    canRetry: true,
  },
};

export function formatExportError(error: unknown): ExportErrorMessage {
  if (error instanceof PlanError && error.code === "LAYER_LIMIT") {
    return {
      title: "映像トラックが多すぎます",
      message: "映像トラックを重ねて書き出せるのは 4 本までです。使わないトラックを非表示にしてください。",
      recoveryHint: "使わない映像トラックを非表示にしてから、もう一度お試しください。",
      canRetry: false,
    };
  }
  if (error instanceof PlanError && error.code === "LUT_LIMIT") {
    return {
      title: "色の設定が多すぎます",
      message: "1 本の動画で使える色の組み合わせは 8 種類までです。",
      recoveryHint: "調整レイヤーを減らすか、同じ設定にそろえてから、もう一度お試しください。",
      canRetry: false,
    };
  }
  if (error instanceof PlanError && error.code === "DUCK_LIMIT") {
    return {
      title: "自動ダッキングの区間が多すぎます",
      message: "1 本のクリップに掛けられる自動ダッキングの回数を超えました。",
      recoveryHint: "クリップを分割するか、自動ダッキングをオフにしてから、もう一度お試しください。",
      canRetry: false,
    };
  }
  if (error instanceof PlanError && error.code === "MASK_KEYFRAME_LIMIT") {
    return {
      title: "マスクのキーフレームが多すぎます",
      message: "1 つのマスクに打てるキーフレームは 256 個までです。",
      recoveryHint: "使わないキーフレームを削除してから、もう一度お試しください。",
      canRetry: false,
    };
  }
  if (error instanceof PlanError && error.code === "MASK_POINT_LIMIT") {
    return {
      title: "マスクの頂点が多すぎます",
      message: "カスタムマスクの頂点は 1 つにつき 16 個、1 つのクリップの合計で 32 個までです。",
      recoveryHint: "頂点を減らすか、使わないカスタムマスクを削除してから、もう一度お試しください。",
      canRetry: false,
    };
  }
  if (error instanceof PlanError && error.code === "MASK_LIMIT") {
    return {
      title: "マスクが多すぎます",
      message: "1 つのクリップに掛けられるマスクは 8 個までです。",
      recoveryHint: "使わないマスクを削除してから、もう一度お試しください。",
      canRetry: false,
    };
  }
  const code = error instanceof ExportError ? error.code : "E_UNKNOWN";
  const message = Object.hasOwn(messages, code) ? messages[code] : messages.E_UNKNOWN;
  return { ...message };
}
