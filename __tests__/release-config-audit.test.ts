import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, URL } from "node:url";
import { getConfig } from "expo/config";
import { describe, expect, it } from "vitest";
import configureApp from "../app.config";
import { decodePngToRgba } from "../lib/png-decode";

const projectRoot = new URL("../", import.meta.url);
const {
  exp: config,
  rootConfig,
  staticConfigPath,
} = getConfig(fileURLToPath(projectRoot));
const permissions = {
  NSPhotoLibraryUsageDescription:
    "動画・写真素材を読み込んで編集するために写真ライブラリへアクセスします。",
  NSPhotoLibraryAddUsageDescription:
    "書き出した動画をカメラロールへ保存するために写真ライブラリへの追加許可が必要です。",
  NSMicrophoneUsageDescription:
    "タイムラインへのナレーション録音のためにマイクを使用します。",
};

describe("release configuration", () => {
  it("uses a valid opaque 1024 × 1024 RGB app icon", () => {
    expect(config.icon).toBe("./assets/images/icon.png");
    const png = readFileSync(new URL("assets/images/icon.png", projectRoot));

    expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect(png.subarray(24, 26)).toEqual(Buffer.from([8, 2]));
    expect(decodePngToRgba(png)).toMatchObject({ width: 1024, height: 1024 });

    for (let offset = 8; offset < png.length; ) {
      const chunkType = png.toString("ascii", offset + 4, offset + 8);
      expect(chunkType).not.toBe("tRNS");
      offset += 12 + png.readUInt32BE(offset);
    }
  });

  it("declares encryption status and positive native build numbers", () => {
    expect(config.ios?.infoPlist?.ITSAppUsesNonExemptEncryption).toBe(false);
    expect(config.ios?.buildNumber).toMatch(/^[1-9]\d*$/);
    expect(Number.isInteger(config.android?.versionCode)).toBe(true);
    expect(config.android?.versionCode).toBeGreaterThanOrEqual(1);
    expect(rootConfig.expo?.ios?.buildNumber).toBe(config.ios?.buildNumber);
    expect(rootConfig.expo?.android?.versionCode).toBe(
      config.android?.versionCode,
    );
  });

  it("keeps EAS-incremented build numbers from the static Expo config", () => {
    expect(staticConfigPath).toBe(
      fileURLToPath(new URL("app.json", projectRoot)),
    );
    const nextIosBuildNumber = "42";
    const nextAndroidVersionCode = 43;
    const nextConfig = configureApp({
      projectRoot: fileURLToPath(projectRoot),
      staticConfigPath,
      packageJsonPath: fileURLToPath(new URL("package.json", projectRoot)),
      config: {
        ...rootConfig.expo,
        ios: { ...rootConfig.expo.ios, buildNumber: nextIosBuildNumber },
        android: {
          ...rootConfig.expo.android,
          versionCode: nextAndroidVersionCode,
        },
      },
    });

    expect(nextConfig.ios?.buildNumber).toBe(nextIosBuildNumber);
    expect(nextConfig.android?.versionCode).toBe(nextAndroidVersionCode);
  });

  it("keeps Expo plugin permissions in sync and disables image picker camera access", () => {
    expect(config.ios?.infoPlist).toMatchObject(permissions);
    expect(config.plugins).toEqual(
      expect.arrayContaining([
        [
          "expo-image-picker",
          expect.objectContaining({
            cameraPermission: false,
            photosPermission: permissions.NSPhotoLibraryUsageDescription,
            microphonePermission: permissions.NSMicrophoneUsageDescription,
          }),
        ],
        [
          "expo-media-library",
          expect.objectContaining({
            photosPermission: permissions.NSPhotoLibraryUsageDescription,
            savePhotosPermission: permissions.NSPhotoLibraryAddUsageDescription,
          }),
        ],
        [
          "expo-audio",
          expect.objectContaining({
            microphonePermission: permissions.NSMicrophoneUsageDescription,
          }),
        ],
      ]),
    );
  });

  it("keeps the native permission descriptions in sync when the iOS project exists", () => {
    const infoPlistPath = new URL("ios/VideoEditPro/Info.plist", projectRoot);
    // Expo-generated iOS sources are optional in a checkout.
    if (!existsSync(infoPlistPath)) return;

    const require = createRequire(import.meta.url);
    const expoRequire = createRequire(require.resolve("expo/config-plugins"));
    const pluginsRequire = createRequire(
      expoRequire.resolve("@expo/config-plugins"),
    );
    const { parse } = pluginsRequire("@expo/plist").default;
    const nativeInfoPlist = parse(readFileSync(infoPlistPath, "utf8"));

    for (const key of Object.keys(permissions)) {
      expect(nativeInfoPlist[key], key).toBe(config.ios?.infoPlist?.[key]);
    }
    expect(nativeInfoPlist.NSCameraUsageDescription).toBeUndefined();
  });

  it.each([
    ["UserDefaults", "CA92.1"],
    ["FileTimestamp", "C617.1"],
    ["DiskSpace", "E174.1"],
    ["SystemBootTime", "35F9.1"],
  ])("declares the %s privacy manifest reason", (category, reason) => {
    const entries = config.ios?.privacyManifests?.NSPrivacyAccessedAPITypes;
    const categoryEntry = entries?.find(
      (entry) =>
        entry.NSPrivacyAccessedAPIType ===
        `NSPrivacyAccessedAPICategory${category}`,
    );
    expect(categoryEntry?.NSPrivacyAccessedAPITypeReasons).toContain(reason);
  });

  it("defines the EAS development, preview, and production build settings", () => {
    const eas = JSON.parse(
      readFileSync(new URL("eas.json", projectRoot), "utf8"),
    );

    expect(eas).toMatchObject({
      cli: {
        version: expect.stringMatching(/^>=\s*13\.0\.0$/),
        appVersionSource: "local",
      },
      build: {
        development: { distribution: "internal", developmentClient: true },
        preview: { distribution: "internal", android: { buildType: "apk" } },
        production: {
          distribution: "store",
          autoIncrement: true,
          android: { buildType: "app-bundle" },
        },
      },
    });
  });
});
