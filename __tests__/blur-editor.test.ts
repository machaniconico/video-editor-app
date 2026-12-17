/**
 * fx.blur のエディタ用純関数と UI 配線の R3 受け入れテスト(凍結対象): BL-U-01〜09。
 * 正本は R3 / S6 の SPEC `fx.blur` §5・§8.2。
 * 実装より先に作成した。変更せず、食い違いは仕様修正として差し戻すこと。
 *
 * 未実装の lib/blur-fx は実行時 import で読み、各テストが expect で失敗する(収集は落ちない)。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { ClipMask, TimelineClip } from "../lib/editor-context";
import { splitTimelineClip } from "../lib/timeline-seek";

// ---------------------------------------------------------------------------
// SPEC §5.1・§5.3 の型(型の witness)
// ---------------------------------------------------------------------------

interface ClipBlur { mode: "gaussian" | "mosaic"; intensity: number; target: "clip" | "mask" }
type BlurClip = TimelineClip & { blur?: ClipBlur };
type Status = "off" | "clip" | "region" | "region-no-mask";
interface BlurFxModule {
  BLUR_INTENSITY_MIN: number;
  BLUR_INTENSITY_MAX: number;
  BLUR_INTENSITY_STEP: number;
  DEFAULT_CLIP_BLUR: ClipBlur;
  BLUR_MODE_LABELS: Record<string, string>;
  BLUR_TARGET_LABELS: Record<string, string>;
  sanitizeClipBlur(raw: unknown): ClipBlur | undefined;
  patchClipBlur(current: ClipBlur | undefined, patch: Partial<ClipBlur> | null): ClipBlur | undefined;
  stepBlurIntensity(intensity: number, direction: 1 | -1): number;
  hasBlurRegionMasks(masks: readonly ClipMask[] | undefined): boolean;
  blurStatus(clip: BlurClip): Status;
  cutMasksOf(clip: BlurClip): ClipMask[] | undefined;
}

const FUNCTIONS = ["sanitizeClipBlur", "patchClipBlur", "stepBlurIntensity", "hasBlurRegionMasks", "blurStatus", "cutMasksOf"] as const;

const MODULE_PATH = "../lib/blur-fx";
async function load(): Promise<BlurFxModule> {
  let mod: Partial<BlurFxModule> = {};
  try {
    mod = (await import(/* @vite-ignore */ MODULE_PATH)) as Partial<BlurFxModule>;
  } catch (error) {
    expect.fail(`lib/blur-fx.ts を読み込めません: ${String(error)}`);
  }
  for (const name of FUNCTIONS) expect(typeof mod[name], `blur-fx.ts は関数 ${name} を export すること`).toBe("function");
  return mod as BlurFxModule;
}

// ---------------------------------------------------------------------------
// フィクスチャ
// ---------------------------------------------------------------------------

const mask = (o: Partial<ClipMask> = {}): ClipMask => ({
  id: "r1", shape: "rectangle", inverted: false, feather: 10, x: 25, y: 25, width: 50, height: 50, ...o,
});
const ellipse = (): ClipMask => mask({ id: "e1", shape: "ellipse" });
const custom = (): ClipMask => mask({
  id: "p1", shape: "custom", x: 0, y: 0, width: 100, height: 100,
  points: [{ x: 50, y: 10 }, { x: 90, y: 85 }, { x: 10, y: 85 }],
});
/** builder が読み飛ばすマスク */
const invalidMasks = (): ClipMask[] => [
  mask({ id: "nan", x: Number.NaN }),
  mask({ id: "legacy", shape: "custom" }),
  mask({ id: "two", shape: "custom", points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] }),
];
const clip = (o: Partial<BlurClip> = {}): BlurClip => ({
  id: "video", name: "Video", sourceUri: "file:///video.mp4", duration: 30,
  trimStart: 0, trimEnd: 20, timelineOffset: 0, speed: 1, volume: 1, ...o,
});
const blur = (o: Partial<ClipBlur> = {}): ClipBlur => ({ mode: "mosaic", intensity: 30, target: "clip", ...o });

function deepFreeze<V>(value: V): V {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------

describe("エディタのぼかし・モザイク (BL-U-01〜09)", () => {
  it("BL-U-01 DEFAULT_CLIP_BLUR、強度の MIN / MAX / STEP、ラベル 2 表が §5.3 の値", async () => {
    const m = await load();
    expect(m.DEFAULT_CLIP_BLUR).toStrictEqual({ mode: "gaussian", intensity: 50, target: "clip" });
    expect(m.BLUR_INTENSITY_MIN).toBe(1);
    expect(m.BLUR_INTENSITY_MAX).toBe(100);
    expect(m.BLUR_INTENSITY_STEP).toBe(5);
    expect(m.BLUR_MODE_LABELS).toStrictEqual({ gaussian: "ぼかし", mosaic: "モザイク" });
    expect(m.BLUR_TARGET_LABELS).toStrictEqual({ clip: "クリップ全体", mask: "マスク範囲" });
  });

  it('BL-U-02 sanitizeClipBlur は有効値を 3 メンバで返し、> 100 は 100。0・負・NaN・不正 mode・null・配列は undefined。不正 target は "clip"', async () => {
    const { sanitizeClipBlur } = await load();
    expect(sanitizeClipBlur(deepFreeze(blur({ target: "mask" })))).toStrictEqual({ mode: "mosaic", intensity: 30, target: "mask" });
    expect(sanitizeClipBlur({ mode: "gaussian", intensity: 37.5 })).toStrictEqual({ mode: "gaussian", intensity: 37.5, target: "clip" });
    expect(sanitizeClipBlur({ ...blur(), extra: 1 })).toStrictEqual(blur());
    expect(sanitizeClipBlur(blur({ intensity: 250 }))).toStrictEqual(blur({ intensity: 100 }));
    for (const target of ["region", "", null, 1, undefined]) {
      expect(sanitizeClipBlur({ ...blur(), target }), `target=${String(target)}`).toStrictEqual(blur());
    }
    for (const intensity of [0, -0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "30", undefined]) {
      expect(sanitizeClipBlur({ ...blur(), intensity }), `intensity=${String(intensity)}`).toBeUndefined();
    }
    for (const mode of ["box", "Gaussian", 1, undefined]) {
      expect(sanitizeClipBlur({ ...blur(), mode }), `mode=${String(mode)}`).toBeUndefined();
    }
    for (const raw of [null, undefined, [], ["gaussian", 50], "gaussian", 50, true]) {
      expect(sanitizeClipBlur(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });

  it("BL-U-03 patchClipBlur: undefined + {} は既定値、null は undefined。個別に更新でき、intensity は [1,100] に clamp、非有限と不正な mode / target は無視。入力は不変", async () => {
    const { patchClipBlur, DEFAULT_CLIP_BLUR } = await load();
    const created = patchClipBlur(undefined, {});
    expect(created).toStrictEqual({ mode: "gaussian", intensity: 50, target: "clip" });
    expect(patchClipBlur(undefined, null)).toBeUndefined();
    expect(patchClipBlur(blur(), null)).toBeUndefined();
    const current = deepFreeze(blur());
    expect(patchClipBlur(current, { mode: "gaussian" })).toStrictEqual(blur({ mode: "gaussian" }));
    expect(patchClipBlur(current, { target: "mask" })).toStrictEqual(blur({ target: "mask" }));
    expect(patchClipBlur(current, { intensity: 70 })).toStrictEqual(blur({ intensity: 70 }));
    expect(patchClipBlur(current, { intensity: 0 })).toStrictEqual(blur({ intensity: 1 }));
    expect(patchClipBlur(current, { intensity: -20 })).toStrictEqual(blur({ intensity: 1 }));
    expect(patchClipBlur(current, { intensity: 250 })).toStrictEqual(blur({ intensity: 100 }));
    for (const intensity of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(patchClipBlur(current, { intensity }), `intensity=${intensity}`).toStrictEqual(blur());
    }
    expect(patchClipBlur(current, { mode: "box" as never })).toStrictEqual(blur());
    expect(patchClipBlur(current, { target: "region" as never })).toStrictEqual(blur());
    expect(patchClipBlur(deepFreeze(blur({ intensity: 0 })), {}), "無効な土台は既定値から").toStrictEqual(DEFAULT_CLIP_BLUR);
    expect(patchClipBlur(undefined, { mode: "mosaic" })).toStrictEqual({ mode: "mosaic", intensity: 50, target: "clip" });
    expect(current).toStrictEqual(blur());
    expect(DEFAULT_CLIP_BLUR).toStrictEqual({ mode: "gaussian", intensity: 50, target: "clip" });
  });

  it("BL-U-04 stepBlurIntensity: 50 は ±5 で 55 / 45。98 は +5 で 100。3 は −5 で 1", async () => {
    const { stepBlurIntensity } = await load();
    expect(stepBlurIntensity(50, 1)).toBe(55);
    expect(stepBlurIntensity(50, -1)).toBe(45);
    expect(stepBlurIntensity(98, 1)).toBe(100);
    expect(stepBlurIntensity(3, -1)).toBe(1);
    expect(stepBlurIntensity(100, 1)).toBe(100);
    expect(stepBlurIntensity(1, -1)).toBe(1);
  });

  it("BL-U-05 hasBlurRegionMasks: undefined・空配列・無効マスクだけは偽。有効な矩形・楕円・custom を 1 つでも含めば真", async () => {
    const { hasBlurRegionMasks } = await load();
    expect(hasBlurRegionMasks(undefined)).toBe(false);
    expect(hasBlurRegionMasks([])).toBe(false);
    expect(hasBlurRegionMasks(invalidMasks())).toBe(false);
    for (const valid of [mask(), ellipse(), custom()]) {
      expect(hasBlurRegionMasks([valid]), valid.shape).toBe(true);
      expect(hasBlurRegionMasks([...invalidMasks(), valid]), valid.shape).toBe(true);
    }
  });

  it("BL-U-06 blurStatus: blur 無し / 無効は off、clip は clip、mask + 有効マスクは region、mask + マスク無しは region-no-mask", async () => {
    const { blurStatus } = await load();
    expect(blurStatus(clip())).toBe("off");
    expect(blurStatus(clip({ blur: blur({ intensity: 0 }), masks: [mask()] }))).toBe("off");
    expect(blurStatus(clip({ blur: blur({ mode: "box" as never }) }))).toBe("off");
    expect(blurStatus(clip({ blur: blur() }))).toBe("clip");
    expect(blurStatus(clip({ blur: blur(), masks: [mask()] }))).toBe("clip");
    expect(blurStatus(clip({ blur: blur({ target: "mask" }), masks: [mask()] }))).toBe("region");
    expect(blurStatus(clip({ blur: blur({ target: "mask" }), masks: [custom()] }))).toBe("region");
    expect(blurStatus(clip({ blur: blur({ target: "mask" }) }))).toBe("region-no-mask");
    expect(blurStatus(clip({ blur: blur({ target: "mask" }), masks: [] }))).toBe("region-no-mask");
    expect(blurStatus(clip({ blur: blur({ target: "mask" }), masks: invalidMasks() }))).toBe("region-no-mask");
  });

  it("BL-U-07 cutMasksOf: 領域 blur のクリップは undefined。blur 無し・clip・無効 blur(強度 0 + mask)は clip.masks をそのまま返す", async () => {
    const { cutMasksOf } = await load();
    const masks = [mask(), ellipse()];
    expect(cutMasksOf(clip({ masks, blur: blur({ target: "mask" }) }))).toBeUndefined();
    expect(cutMasksOf(clip({ masks }))).toBe(masks);
    expect(cutMasksOf(clip({ masks, blur: blur() }))).toBe(masks);
    expect(cutMasksOf(clip({ masks, blur: blur({ target: "mask", intensity: 0 }) }))).toBe(masks);
    expect(cutMasksOf(clip())).toBeUndefined();
    expect(cutMasksOf(clip({ blur: blur() }))).toBeUndefined();
  });

  it("BL-U-08 splitTimelineClip 後、両側が等しい blur を持ち参照は別。blur 無しのクリップは分割後も blur キーを持たない", () => {
    for (const original of [
      clip({ blur: blur({ target: "mask" }), masks: [mask()] }),
      clip({ blur: blur(), isReversed: true }),
      clip({ blur: blur(), speed: 2 }),
    ]) {
      const want = { ...original.blur! };
      const [left, right] = splitTimelineClip(original, 5) as [BlurClip, BlurClip];
      expect(left.blur).toStrictEqual(want);
      expect(right.blur).toStrictEqual(want);
      expect(left.blur, "参照は別").not.toBe(right.blur);
      left.blur!.intensity = 99;
      expect(right.blur).toStrictEqual(want);
    }
    for (const half of splitTimelineClip(clip({ masks: [mask()] }), 5)!) {
      expect(Object.keys(half)).not.toContain("blur");
    }
    // 共有型の witness: TimelineClip は省略可の blur を持つ
    const typed: TimelineClip = clip();
    expect(typed.id).toBe("video");
  });

  it("BL-U-09 mask-fx-panels.tsx が BlurControls を export し、§5.4 の testID がすべてソースに存在する", () => {
    const panel = readFileSync(join(process.cwd(), "components/editor/mask-fx-panels.tsx"), "utf8");
    expect(panel).toMatch(/export function BlurControls\b/);
    for (const testId of [
      "blur-toggle", "blur-mode-gaussian", "blur-mode-mosaic", "blur-intensity-dec", "blur-intensity-inc", "blur-intensity-value",
      "blur-target-clip", "blur-target-mask",
    ]) {
      expect(panel, testId).toContain(testId);
    }
  });
});
