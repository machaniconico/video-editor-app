# VideoEdit Pro v1.0.0 ― EAS Build / Submit 手順書

対象リポジトリは `/Users/macha/video-editor-app` です。この手順では、内部配布ビルドで動作を確認してからストア提出用バイナリを作成します。

## 1. 提出対象と事前確認

| 項目 | リポジトリ上の設定 |
| --- | --- |
| アプリ名 / Expo slug | `VideoEdit Pro` / `video-editor-app` |
| 公開バージョン | `1.0.0` |
| iOS Bundle ID / Androidパッケージ | `space.manus.video.editor.app.t20260214001357` |
| 設定上のビルド番号 | iOS `buildNumber: "1"` / Android `versionCode: 1`。提出時は成果物の実値を確認。 |
| EAS CLI / バージョン管理 | `>= 13.0.0` / `appVersionSource: "local"` |
| `preview` | `distribution: "internal"`。iOS実機用ビルド、Android APK。 |
| `production` | `distribution: "store"`、`autoIncrement: true`。iOS IPA、Android AAB。 |
| EAS Submit | 現状の `eas.json` に `submit` プロファイルは未定義。対話モードで確認する。 |

- [ ] Expoアカウントとプロジェクトの権限、Apple DeveloperチームとApp Store Connectの権限、Google Play Consoleの権限を確認する。iOS用の配布証明書・プロビジョニングと、Android用のアップロード鍵を対象アプリに合わせる。
- [ ] 両ストアに対象IDのアプリを用意する。既存レコードがある場合はそれを選ぶ。Appleの配布用SDK・Xcode要件とGoogle PlayのターゲットAPI要件を確認し、EASイメージと実際のターゲット設定を照合する。[Appleの提出要件](https://developer.apple.com/app-store/submitting/)・[Google PlayのターゲットAPI要件](https://support.google.com/googleplay/android-developer/answer/11926878?hl=ja)
- [ ] [App Store掲載情報](./app-store-ja.md)と[Google Play掲載情報](./google-play-ja.md)を用意する。[プライバシーポリシー](./privacy-policy-ja.md)の日付・提供者・連絡先を確定し、ログインなしで閲覧できる公開WebページのURLを両ストアに入力する。アプリ内から公開ポリシーを開ける導線も提出候補で確認する。[Appleの審査ガイドライン](https://developer.apple.com/app-store/review/guidelines/)・[Google Playの審査準備](https://support.google.com/googleplay/android-developer/answer/9859455?hl=ja)
- [ ] ストアに使う画像は提出候補で撮影し、メタデータ、申告、実機機能を照合する。WAVの音声単体書き出しとキーボードショートカットはWeb版の機能。モバイル版で確認する連携機能はFCPXML・EDLと、字幕パネルのSRT／WebVTT入出力。

### 事前確認チェックリスト

リポジトリルートで依存関係をロックファイルどおりに用意し、次の順に実行します。失敗した項目があればビルドを保留し、修正後に再確認します。

```sh
CI=1 npx expo-doctor
pnpm check
pnpm lint --max-warnings 0
pnpm test
```

- [ ] Expo Doctorで依存関係と設定の診断結果を確認した。
- [ ] 型検査（`tsc --noEmit`）が成功した。
- [ ] Lintのエラーと警告がともに0件だった。
- [ ] テスト（`vitest run`）が成功し、対象リビジョン、実行日時、各コマンドの終了コードと結果を記録した。

## 2. EASにログインしてプロジェクトをリンク

```sh
npx eas-cli login
npx eas-cli init
```

`eas init` では対象のExpoアカウントまたは組織の既存プロジェクトを選びます。新規の場合は対象の組織の下に作成します。このリポジトリは動的な `app.config.ts` を使用しているため、自動で書き込めなければ CLI が案内する実プロジェクトのUUIDを返却設定の `extra.eas.projectId` に追加します。既存の `extra` や `extra.eas` があればその値を保持します。設定反映後は Expo ダッシュボードと `npx eas-cli project:info` を照合します。[EAS CLIリファレンス](https://docs.expo.dev/eas/cli/)

現状の `app.json` と `app.config.ts` にはプロジェクトIDの明示指定がありません。動的設定を手動で更新する場合、設定担当者は次の例の山括弧部分を実際のUUIDに置き換え、`configureApp` が返すオブジェクトの `...config` より後に配置します。すでにリンク済みなら再設定は不要です。

```ts
extra: {
  ...config.extra,
  eas: {
    ...config.extra?.eas,
    projectId: "<ExpoのプロジェクトUUID>",
  },
},
```

## 3. 内部配布ビルドで実機確認

```sh
npx eas-cli build --profile preview --platform all
```

iOSはAppleチームの内部配布用プロビジョニングに対象実機を含めます。必要に応じて `npx eas-cli device:create` で実機を登録してからビルドします。AndroidはEASで生成されたAPKをテスト端末にインストールします。[EAS内部配布](https://docs.expo.dev/build/internal-distribution/)

- [ ] 動画・画像素材の読み込み、権限を許可・拒否した場合の表示、ナレーション録音、動画の写真ライブラリへの保存を両OSで確認する。カメラの許可が要求されないことも確認する。
- [ ] マルチトラック、キーフレーム、クロマキー・ぼかし・モザイク・ブレンド、33点グリッドのLUT・スコープ、ステレオパン・3バンドEQ・フェード・オートダッキング・無音カット・ビート同期を試す。
- [ ] ステレオパン（`audio.pan`）を左右に振った短いクリップを用意し、ステレオヘッドホンでプレビューと書き出し後の左右の聞こえ方を比較する。
- [ ] プロキシ（480p／720p）の生成とプレビュー、元素材からの書き出し、逆再生・フリーズ、マーカーとYouTube用チャプター、SRT／WebVTT入出力、FCPXML／EDL書き出し、JSONバックアップ・復元を確認する。
- [ ] カスタムプリセット、最大4K UHD、H.264／H.265を対応実機で試す。端末が対応しない設定での案内と、通常の書き出しに戻れることを確認する。
- [ ] 通常の編集フローをログインなし・オフラインで確認し、オンライン時の通信と同梱SDKの挙動も照合する。テンプレート由来のOAuthルートが配布ビルドで稼働するかを確認し、申告とポリシーの前提が崩れる場合は提出を保留する。

## 4. 提出用バイナリを作成して検査

```sh
npx eas-cli build --profile production --platform all
```

ローカル管理かつ `production.autoIncrement: true` のため、`app.json` の初期値 `1` が成果物にそのまま入るとは限りません。動的設定とネイティブファイルのどちらが採番元になるかをビルドログと差分で確認します。EASビルドID、生成日時、成果物に入ったバージョンとビルド番号を両OSで記録します。提出済み番号の重複を避け、次のビルドが古い値に戻らないよう採番元を確認します。初回の提出番号を厳密に両OSとも `1` にする場合は、現行の自動加算と両立することを確認し、必要に応じて担当者が採番設定を調整して再ビルドします。[EASのバージョン管理](https://docs.expo.dev/build-reference/app-versions/)

### ネイティブ設定と権限の照合

手元の `.gitignore` はルートの `ios/`・`android/` を除外し、現状 `.easignore` はありません。EASへ送るアーカイブにネイティブディレクトリが入らない場合は、EASでPrebuildが実行されます。アーカイブに含まれる場合は、そのネイティブ設定がビルドに使われます。手元の両ディレクトリを見ただけで提出物の内容を確定せず、アップロード対象と生成物を確認します。[EASの除外ルール](https://docs.expo.dev/build-reference/easignore/)・[Expo設定とネイティブ同期](https://docs.expo.dev/versions/latest/config/package-json/)

| iOSの確認項目 | 手元の設定と検査内容 |
| --- | --- |
| 写真ライブラリ・マイク | `NSPhotoLibraryUsageDescription`、`NSPhotoLibraryAddUsageDescription`、`NSMicrophoneUsageDescription` の日本語文言を `app.config.ts` と最終IPAの `Info.plist` で照合する。用途は素材の読み込み、書き出した動画の追加、ナレーション録音。 |
| カメラ | `app.config.ts` では `cameraPermission: false`。手元の `ios/VideoEditPro/Info.plist` には `NSCameraUsageDescription` が残っている。最終IPAでキーの有無と、カメラの許可を求める経路がないことを照合し、不要な宣言が入る場合は提出前に設定を確認する。 |
| トラッキング、収集 | `app.config.ts` の `ios.privacyManifests` は理由付きAPIを設定。手元の `ios/VideoEditPro/PrivacyInfo.xcprivacy` は `NSPrivacyTracking: false`、`NSPrivacyCollectedDataTypes: []`。クリーン生成時もExpo SDKのプラグインはこれらの値を既定で補う。最終IPAに同梱されたアプリおよびSDKのマニフェストを確認する。 |
| 輸出コンプライアンス | `ITSAppUsesNonExemptEncryption: false` がExpo設定と手元の `Info.plist` にある。提出候補の実装とApp Store Connectの質問に照らして回答を確定する。 |

### iOS 17以降のPrivacy Manifest

| Required Reason API | `app.config.ts` の理由 | 手元の `PrivacyInfo.xcprivacy` の理由 |
| --- | --- | --- |
| `NSPrivacyAccessedAPICategoryFileTimestamp` | `C617.1` | `C617.1`, `0A2A.1`, `3B52.1` |
| `NSPrivacyAccessedAPICategorySystemBootTime` | `35F9.1` | `35F9.1` |
| `NSPrivacyAccessedAPICategoryDiskSpace` | `E174.1` | `E174.1`, `85F4.1` |
| `NSPrivacyAccessedAPICategoryUserDefaults` | `CA92.1` | `CA92.1` |

手元のXcodeプロジェクトでは `PrivacyInfo.xcprivacy` がアプリターゲットのリソースに登録されています。IPA内への同梱と利用理由の妥当性は提出候補で確認します。追加理由のうち `0A2A.1` はAppleが第三者SDK向けに限定しているため、アプリ本体の理由として残る場合は用途と宣言先を確認して是正します。その他の理由も実際のAPI利用・同梱SDKに照らして確認します。iOSの最小対応バージョンはIPAの `MinimumOSVersion` を参照します。[AppleのRequired Reason API](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons)・[ExpoのPrivacy Manifest](https://docs.expo.dev/guides/apple-privacy/)

AndroidはAABのアプリID、対象API、署名、マージ済みマニフェストを確認します。主な確認対象はメディア読み込みと保存、`RECORD_AUDIO`、`POST_NOTIFICATIONS`、広範な写真・動画アクセスの有無です。手元の `android/app/build.gradle` では `release` にデバッグ署名設定が記載されているため、EAS出力がPlay Consoleに登録する正しいアップロード鍵で署名されていることを検証します。[Google Playの申告ガイド](./google-play-ja.md)

## 5. 各ストアへアップロードして審査に提出

```sh
npx eas-cli submit --platform ios
npx eas-cli submit --platform android
```

上記は `npx eas-cli submit` の送信先をOS別に指定したものです。実行前に以下の認証情報を準備し、対話画面では手順4で記録した `production` のビルドIDを選びます。Androidを手動アップロードする場合はAndroid用のコマンドを省きます。認証鍵はリポジトリや作業記録に保存しません。

1. **iOS**　対象のAppleチームとApp Store Connectのアプリレコードを選択します。必要な認証情報を設定し、処理完了後にTestFlightで提出候補を確認します。App Store Connectでバージョン `1.0.0` にビルドを紐付け、掲載情報・スクリーンショット・App Privacy・年齢制限指定・審査メモ・公開方法を確定してApp Reviewへ提出します。
2. **Android**　対象アプリのPlay Consoleに権限を持つGoogleサービスアカウントの鍵をEASに設定します。初回は既定の内部テストへのアップロード、またはPlay Consoleから同じAABを手動で内部テストへアップロードできます。自動送信と手動アップロードはどちらかを使います。Play ConsoleでAAB・トラック・リリース状態を確認し、掲載情報・データセーフティ・コンテンツレーティング・権限申告を完了します。対象アカウントではクローズドテストと製品版アクセスの承認を済ませ、製品版リリースを審査に提出します。
3. **提出後**　EASの送信ログとストア側の受領を照合します。ストアごとに受領したビルド番号、審査状況、公開設定を記録します。審査承認後に、設定した公開方式に沿って配信します。

[Expo Submitの概要](https://docs.expo.dev/deploy/submit-to-app-stores/)・[Androidの初回アップロード](https://docs.expo.dev/submit/android/)・[Google Playの新規個人アカウントのテスト要件](https://support.google.com/googleplay/android-developer/answer/14151465?hl=ja)

## 6. 提出記録

| 記録項目 | iOS | Android |
| --- | --- | --- |
| 対象リビジョン・検査結果の保存先 | | |
| previewビルドID・実機・OS・確認結果 | | |
| productionビルドID・署名・実際のバージョンと番号 | | |
| 権限・通信・プライバシー申告の確認者と確認日 | | |
| 提出日時・受領番号・審査状況・公開方法 | | |

送信が途中で止まった場合は、再送前にストアの処理状況とEASの送信履歴を確認します。受領済みなら処理結果を待ちます。権限、通信、署名、掲載内容に不一致がある場合は審査提出を保留し、原因と対応を記録します。バイナリを変更した場合は、新しいビルド番号で実機確認と成果物の検査をやり直します。
