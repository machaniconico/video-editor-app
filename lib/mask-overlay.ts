import type { ClipMask, MaskKeyframe, MaskShape } from "./editor-context";
import { isPolyMask, MIN_MASK_POINTS, MAX_MASK_POINTS, MAX_SEGMENT_MASK_POINTS, maskStateAt, type MaskState, MAX_MASK_KEYFRAMES, MAX_SEGMENT_MASKS, normalizeMasks } from "./render-plan/mask";

/** Same ceiling as the export builder: one clip with more supported masks fails with MASK_LIMIT. */
export const MAX_CLIP_MASKS = MAX_SEGMENT_MASKS;

export const MASK_KEYFRAME_SNAP_SEC = 1 / 60;

export function maskGeometryAt(mask: ClipMask, timeSec: number): MaskState | null {
  const wire = normalizeMasks([mask], { offset: 0 })?.[0];
  return wire && !isPolyMask(wire) && Number.isFinite(timeSec) ? maskStateAt(wire, timeSec) : null;
}

export function findMaskKeyframe(mask: ClipMask, timeSec: number): MaskKeyframe | undefined {
  let nearest: MaskKeyframe | undefined;
  let distance = MASK_KEYFRAME_SNAP_SEC;
  for (const key of mask.keyframes ?? []) {
    const delta = Math.abs(key.time - timeSec);
    if (delta < distance || (delta === distance && (!nearest || key.time < nearest.time))) {
      nearest = key;
      distance = delta;
    }
  }
  return nearest;
}

export function canAddMaskKeyframe(mask: ClipMask, timeSec: number): boolean {
  return !!findMaskKeyframe(mask, timeSec) || ((mask.keyframes?.length ?? 0) < MAX_MASK_KEYFRAMES
    && timeSec >= 0 && timeSec <= 86_400 && maskGeometryAt(mask, timeSec) !== null);
}

function insertMaskKey(mask: ClipMask, timeSec: number, id: string, patch: Partial<MaskState>): ClipMask {
  if (!canAddMaskKeyframe(mask, timeSec)) return mask;
  const state = maskGeometryAt(mask, timeSec);
  if (!state) return mask;
  const key: MaskKeyframe = { id, time: Math.round(timeSec * 1000) / 1000, ...state, ...patch, easing: "linear" };
  return { ...mask, keyframes: [...(mask.keyframes ?? []), key].sort((a, b) => a.time - b.time) };
}

export function toggleMaskKeyframe(mask: ClipMask, timeSec: number, newId: string): ClipMask {
  if (mask.shape === "custom") return mask;
  const key = findMaskKeyframe(mask, timeSec);
  if (!key) return insertMaskKey(mask, timeSec, newId, {});
  const keys = mask.keyframes?.filter((item) => item !== key);
  if (keys?.length) return { ...mask, keyframes: keys };
  return { ...mask, ...maskGeometryAt(mask, key.time), keyframes: undefined };
}

export function patchMaskGeometry(mask: ClipMask, timeSec: number, patch: Partial<MaskState>, newId: string): ClipMask {
  const changes: Partial<MaskState> = {};
  for (const field of ["x", "y", "width", "height", "rotation"] as const) {
    const value = patch[field];
    if (value === undefined || !Number.isFinite(value)) continue;
    changes[field] = field === "rotation" ? Math.max(-360, Math.min(360, value)) || 0 : sanitizeMaskValue(value, 100);
  }
  if (!mask.keyframes?.length) return { ...mask, ...changes };
  const key = findMaskKeyframe(mask, timeSec);
  if (!key) return insertMaskKey(mask, timeSec, newId, changes);
  return { ...mask, keyframes: mask.keyframes.map((item) => item === key ? { ...item, ...changes } : item) };
}

export type MaskOverlayRect = {
  rotation?: number;
  id: string;
  /** Position in the clip's mask array, so the badge number matches the panel heading. */
  index: number;
  shape: "rectangle" | "ellipse";
  inverted: boolean;
  left: number;
  top: number;
  width: number;
  height: number;
  borderRadius: number;
  /** Width of the feather band, measured inward from the left/right edges. */
  featherInsetX: number;
  /** Height of the feather band, measured inward from the top/bottom edges. */
  featherInsetY: number;
};

/**
 * Pixel rects of the masks the export will actually draw, inside a frame of the given size.
 * Shapes and values go through the export's own `normalizeMasks`: unsupported shapes and
 * non-finite values are dropped, the rest is clamped.
 */
export function computeMaskOverlayRects(
  masks: readonly ClipMask[] | undefined,
  frameWidth: number,
  frameHeight: number,
  timeSec = 0,
): MaskOverlayRect[] {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) return [];
  const rects: MaskOverlayRect[] = [];
  masks?.forEach((mask, index) => {
    const base = normalizeMasks([mask], { offset: 0 })?.[0];
    if (!base || isPolyMask(base) || !Number.isFinite(timeSec)) return;
    const wire = { ...base, ...maskStateAt(base, timeSec) };
    const width = (frameWidth * wire.width) / 100;
    const height = (frameHeight * wire.height) / 100;
    rects.push({
      id: mask.id,
      ...(wire.rotation ? { rotation: wire.rotation } : {}),
      index,
      shape: wire.shape,
      inverted: wire.inverted,
      left: (frameWidth * wire.x) / 100,
      top: (frameHeight * wire.y) / 100,
      width,
      height,
      borderRadius: wire.shape === "ellipse" ? Math.min(width, height) / 2 : 0,
      featherInsetX: (width * wire.feather) / 100,
      featherInsetY: (height * wire.feather) / 100,
    });
  });
  return rects;
}

/**
 * Masks that count toward the limit: every supported shape, even with non-finite values,
 * because editing such a mask can make it exportable again.
 */
export function countActiveClipMasks(masks: readonly ClipMask[] | undefined): number {
  return masks?.filter((mask) => mask.shape === "rectangle" || mask.shape === "ellipse" || isPolyClipMask(mask)).length ?? 0;
}

export function canAddClipMask(masks: readonly ClipMask[] | undefined): boolean {
  return countActiveClipMasks(masks) < MAX_CLIP_MASKS;
}

/**
 * False when the patch would turn a mask the export skips into one it draws while the clip
 * already has the maximum (possible in saved projects holding NaN masks).
 */
export function canPatchClipMask(masks: readonly ClipMask[], id: string, patch: Partial<ClipMask>): boolean {
  const exported = (list: readonly ClipMask[]) => normalizeMasks(list)?.length ?? 0;
  const next = exported(masks.map((mask) => (mask.id === id ? { ...mask, ...patch } : mask)));
  return next <= MAX_CLIP_MASKS || next <= exported(masks);
}

/** Finite 0..max value for sliders and steppers; non-finite input falls back to 0. */
export function sanitizeMaskValue(value: number, max: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : 0;
}

export const MASK_PRESETS = [
  { id: "center", label: "中央50%", x: 25, y: 25, width: 50, height: 50, feather: 10 },
  { id: "full", label: "全面", x: 0, y: 0, width: 100, height: 100, feather: 0 },
  { id: "top", label: "上半分", x: 0, y: 0, width: 100, height: 50, feather: 0 },
  { id: "bottom", label: "下半分", x: 0, y: 50, width: 100, height: 50, feather: 0 },
  { id: "left", label: "左半分", x: 0, y: 0, width: 50, height: 100, feather: 0 },
  { id: "right", label: "右半分", x: 50, y: 0, width: 50, height: 100, feather: 0 },
] as const;

export type MaskPresetId = (typeof MASK_PRESETS)[number]["id"];

export function createMaskFromPreset(shape: MaskShape, presetId: MaskPresetId, id: string): ClipMask {
  const { x, y, width, height, feather } = MASK_PRESETS.find((preset) => preset.id === presetId) ?? MASK_PRESETS[0];
  return { id, shape, inverted: false, feather, x, y, width, height };
}

type Vertex = { x: number; y: number };
const vertices = (...pairs: [number, number][]) => pairs.map(([x, y]) => ({ x, y }));
export const MASK_POLY_PRESETS = [
  { id: "triangle", label: "三角形", points: vertices([50,10],[90,85],[10,85]) },
  { id: "diamond", label: "ひし形", points: vertices([50,10],[90,50],[50,90],[10,50]) },
  { id: "hexagon", label: "六角形", points: vertices([50,10],[84.64,30],[84.64,70],[50,90],[15.36,70],[15.36,30]) },
  { id: "star", label: "星型", points: vertices([50,10],[59.4,37.06],[88.04,37.64],[65.22,54.94],[73.51,82.36],
    [50,66],[26.49,82.36],[34.78,54.94],[11.96,37.64],[40.6,37.06]) },
] as const;
export type MaskPolyPresetId = (typeof MASK_POLY_PRESETS)[number]["id"];
const presetPoints = (id: MaskPolyPresetId) => MASK_POLY_PRESETS.find((p) => p.id === id)!.points;

export function createPolyMaskFromPreset(presetId: MaskPolyPresetId, id: string): ClipMask {
  return applyPolyPreset(createMaskFromPreset("custom", "full", id), presetId);
}

export function isPolyClipMask(mask: ClipMask): mask is ClipMask & { shape: "custom"; points: Vertex[] } {
  return mask.shape === "custom" && Array.isArray(mask.points);
}

export function clipMaskPointTotal(masks: readonly ClipMask[] | undefined): number {
  return normalizeMasks(masks)?.reduce((n, m) => n + (isPolyMask(m) ? m.points.length : 0), 0) ?? 0;
}

export function canAddPolyMask(masks: readonly ClipMask[] | undefined, presetId: MaskPolyPresetId): boolean {
  return canAddClipMask(masks) && clipMaskPointTotal(masks) + presetPoints(presetId).length <= MAX_SEGMENT_MASK_POINTS;
}

export function canApplyPolyPreset(masks: readonly ClipMask[], id: string, presetId: MaskPolyPresetId): boolean {
  const mask = masks.find((m) => m.id === id);
  return !!mask && isPolyClipMask(mask)
    && clipMaskPointTotal(masks.filter((m) => m !== mask)) + presetPoints(presetId).length <= MAX_SEGMENT_MASK_POINTS;
}

export function applyPolyPreset(mask: ClipMask, presetId: MaskPolyPresetId): ClipMask {
  return { ...mask, points: presetPoints(presetId).map((p) => ({ ...p })) };
}

export function canAddMaskPoint(masks: readonly ClipMask[], id: string): boolean {
  const mask = masks.find((m) => m.id === id);
  return !!mask && isPolyClipMask(mask) && mask.points.length < MAX_MASK_POINTS
    && clipMaskPointTotal(masks) < MAX_SEGMENT_MASK_POINTS;
}

export function addMaskPoint(mask: ClipMask, afterIndex: number): ClipMask {
  if (!isPolyClipMask(mask) || mask.points.length >= MAX_MASK_POINTS || !Number.isInteger(afterIndex)) return mask;
  const points = mask.points.slice();
  const a = points[afterIndex], b = points[(afterIndex + 1) % points.length];
  if (!a || !b) return mask;
  // Clamped like the drawn polygon, so an out-of-range saved point inserts at the midpoint shown on screen.
  const c = (v: number) => sanitizeMaskValue(v, 100);
  points.splice(afterIndex + 1, 0, { x: (c(a.x) + c(b.x)) / 2, y: (c(a.y) + c(b.y)) / 2 });
  return { ...mask, points };
}

export function removeMaskPoint(mask: ClipMask, index: number): ClipMask {
  if (!isPolyClipMask(mask) || mask.points.length <= MIN_MASK_POINTS || !Number.isInteger(index) || !mask.points[index]) return mask;
  return { ...mask, points: mask.points.filter((_, i) => i !== index) };
}

export function moveMaskPoint(mask: ClipMask, index: number, patch: Partial<Vertex>): ClipMask {
  if (!isPolyClipMask(mask) || !Number.isInteger(index)) return mask;
  const p = mask.points[index];
  if (!p) return mask;
  const x = patch.x !== undefined && Number.isFinite(patch.x) ? sanitizeMaskValue(patch.x, 100) : p.x;
  const y = patch.y !== undefined && Number.isFinite(patch.y) ? sanitizeMaskValue(patch.y, 100) : p.y;
  if (x === p.x && y === p.y) return mask;
  const points = mask.points.slice();
  points[index] = { x, y };
  return { ...mask, points };
}

export type MaskOverlayPolygon = {
  id: string; index: number; inverted: boolean; points: Vertex[]; featherPoints: Vertex[] | null;
};

export function computeMaskOverlayPolygons(
  masks: readonly ClipMask[] | undefined, frameWidth: number, frameHeight: number,
): MaskOverlayPolygon[] {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) return [];
  const polygons: MaskOverlayPolygon[] = [];
  masks?.forEach((mask, index) => {
    const wire = normalizeMasks([mask])?.[0];
    if (!wire || !isPolyMask(wire)) return;
    const points = wire.points.map(([x, y]) => ({ x: frameWidth * x / 100, y: frameHeight * y / 100 }));
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
    const k = 1 - wire.feather / 50;
    const featherPoints = k > 0 && k < 1
      ? points.map(({ x, y }) => ({ x: cx + (x - cx) * k, y: cy + (y - cy) * k })) : null;
    polygons.push({ id: mask.id, index, inverted: wire.inverted, points, featherPoints });
  });
  return polygons;
}

/** Frame-local pixels to clamped 0..100 mask percentages (2 decimals); null without a usable frame. */
export function pixelToMaskPercent(pixelX: number, pixelY: number, frameWidth: number, frameHeight: number): Vertex | null {
  if (![pixelX, pixelY, frameWidth, frameHeight].every(Number.isFinite) || frameWidth <= 0 || frameHeight <= 0) return null;
  const percent = (pixel: number, size: number) => Math.round(sanitizeMaskValue((pixel / size) * 100, 100) * 100) / 100;
  return { x: percent(pixelX, frameWidth), y: percent(pixelY, frameHeight) };
}

/**
 * A vertex drag: the vertex follows the finger 1:1 from an anchor (percent at a page position, for one frame size).
 * When the frame is resized mid-drag the anchor moves to the last position, so only later travel uses the new scale.
 * `rawPct` is unclamped and unrounded; only the returned `pos` is clamped to 0..100 and rounded to two decimals.
 */
export type MaskVertexDragState = {
  anchorPct: Vertex; anchorPageX: number; anchorPageY: number; anchorFrameWidth: number; anchorFrameHeight: number;
  rawPct: Vertex; lastPageX: number; lastPageY: number;
};

export function beginMaskVertexDrag(
  startPct: Vertex, pageX: number, pageY: number, frameWidth: number, frameHeight: number,
): MaskVertexDragState {
  return {
    anchorPct: startPct, anchorPageX: pageX, anchorPageY: pageY, anchorFrameWidth: frameWidth, anchorFrameHeight: frameHeight,
    rawPct: startPct, lastPageX: pageX, lastPageY: pageY,
  };
}

/** One finger move; null (state unchanged) without a usable frame or finite input. */
export function stepMaskVertexDrag(
  state: MaskVertexDragState, pageX: number, pageY: number, frameWidth: number, frameHeight: number,
): { state: MaskVertexDragState; pos: Vertex } | null {
  if (![pageX, pageY, frameWidth, frameHeight, state.rawPct.x, state.rawPct.y].every(Number.isFinite)
    || frameWidth <= 0 || frameHeight <= 0) return null;
  const resized = frameWidth !== state.anchorFrameWidth || frameHeight !== state.anchorFrameHeight;
  const anchored: MaskVertexDragState = resized ? {
    ...state, anchorPct: state.rawPct, anchorPageX: state.lastPageX, anchorPageY: state.lastPageY,
    anchorFrameWidth: frameWidth, anchorFrameHeight: frameHeight,
  } : state;
  const rawPct = {
    x: anchored.anchorPct.x + ((pageX - anchored.anchorPageX) / frameWidth) * 100,
    y: anchored.anchorPct.y + ((pageY - anchored.anchorPageY) / frameHeight) * 100,
  };
  const display = (v: number) => Math.round(sanitizeMaskValue(v, 100) * 100) / 100;
  return {
    state: { ...anchored, rawPct, lastPageX: pageX, lastPageY: pageY },
    pos: { x: display(rawPct.x), y: display(rawPct.y) },
  };
}

const round2 = (value: number) => Math.round(value * 100) / 100;

/** A rect/ellipse move in percent of the frame, keeping the box inside it where it fits; null on non-finite input. */
export function computeRectMaskMove(
  start: { x: number; y: number; width: number; height: number }, deltaPct: { dx: number; dy: number },
): { x: number; y: number } | null {
  if (![start.x, start.y, start.width, start.height, deltaPct.dx, deltaPct.dy].every(Number.isFinite)) return null;
  // Rounding up could cross `100 - size` (50.004 wide: 49.996 -> 50), so the bound itself is floored to 0.01.
  const place = (value: number, size: number) => {
    const max = Math.max(0, 100 - size);
    const cap = Math.min(max, Math.floor(max * 100 + 1e-7) / 100);
    return Math.min(cap, round2(sanitizeMaskValue(value, max)));
  };
  return { x: place(start.x + deltaPct.dx, start.width), y: place(start.y + deltaPct.dy, start.height) };
}

/**
 * A bottom-right resize: the pixel travel is turned into the mask's own axes (undoing its rotation),
 * converted to percent of the frame and clamped to 4..100. The mask rotates about its centre, so the
 * position is shifted to keep the opposite (top-left) corner where it was on screen; an axis that needs
 * no shift keeps its start value exactly. When keeping that corner would push x/y out of 0..100, the resize
 * is shortened along its path instead of moving the corner. Null on non-finite input or an unusable frame.
 */
export function computeRectMaskResize(
  start: { x: number; y: number; width: number; height: number; rotation?: number },
  deltaPx: { dx: number; dy: number }, frameWidth: number, frameHeight: number,
): { x: number; y: number; width: number; height: number } | null {
  const rotation = start.rotation ?? 0;
  const inputs = [start.x, start.y, start.width, start.height, rotation, deltaPx.dx, deltaPx.dy, frameWidth, frameHeight];
  if (!inputs.every(Number.isFinite) || frameWidth <= 0 || frameHeight <= 0) return null;
  const radians = (rotation * Math.PI) / 180;
  // Snap float noise (sin(π) ≈ 1.2e-16) so 90° multiples resize exactly along the frame axes.
  const snap = (value: number) => (Math.abs(value) < 1e-12 ? 0 : value);
  const cos = snap(Math.cos(radians)), sin = snap(Math.sin(radians));
  const localX = deltaPx.dx * cos + deltaPx.dy * sin;
  const localY = deltaPx.dy * cos - deltaPx.dx * sin;
  const size = (value: number) => round2(Math.max(4, Math.min(100, value)));
  const targetWidth = size(start.width + (localX / frameWidth) * 100);
  const targetHeight = size(start.height + (localY / frameHeight) * 100);
  // The centre moves by half the size change, along the mask's rotated axes (in pixels); the resulting
  // position shift is affine in (width, height), so it is linear along the start -> target segment.
  const shiftAt = (width: number, height: number) => {
    const halfX = ((width - start.width) / 200) * frameWidth, halfY = ((height - start.height) / 200) * frameHeight;
    return {
      x: ((halfX * cos - halfY * sin) / frameWidth) * 100 - (width - start.width) / 2,
      y: ((halfX * sin + halfY * cos) / frameHeight) * 100 - (height - start.height) / 2,
    };
  };
  // Shrink the resize (largest t in [0, 1]) so the fixed corner never forces x/y past 0..100; clamping
  // x/y instead would drag the top-left corner along. An axis already outside 0..100 adds no limit.
  const full = shiftAt(targetWidth, targetHeight);
  let t = 1;
  for (const [from, shift] of [[start.x, full.x], [start.y, full.y]] as const) {
    if (from < 0 || from > 100 || Math.abs(shift) <= 1e-9) continue;
    if (from + shift < 0) t = Math.min(t, from / -shift);
    else if (from + shift > 100) t = Math.min(t, (100 - from) / shift);
  }
  t = Math.max(0, t);
  const width = t === 1 ? targetWidth : round2(start.width + t * (targetWidth - start.width));
  const height = t === 1 ? targetHeight : round2(start.height + t * (targetHeight - start.height));
  const { x: shiftX, y: shiftY } = shiftAt(width, height);
  // Rounding width/height can overshoot the edge by a hair (< 0.01%); that residue alone is clamped.
  const shifted = (value: number, shift: number) =>
    Math.abs(shift) < 1e-9 ? value : round2(sanitizeMaskValue(value + shift, 100));
  return { x: shifted(start.x, shiftX), y: shifted(start.y, shiftY), width, height };
}

/** True once the dragged mask is gone or its points were replaced (undo, redo, panel edit). */
export function isMaskDragStale(masks: readonly ClipMask[], maskId: string, startPoints: ClipMask["points"]): boolean {
  const points = masks.find((mask) => mask.id === maskId)?.points;
  return !points || points !== startPoints;
}

/** `moveMaskPoint` on one mask of the list; the same list when nothing changes. */
export function applyDraggedMaskPoint(masks: readonly ClipMask[], maskId: string, pointIndex: number, nextPos: Vertex): ClipMask[] {
  let changed = false;
  const next = masks.map((mask) => {
    if (mask.id !== maskId) return mask;
    const moved = moveMaskPoint(mask, pointIndex, nextPos);
    changed ||= moved !== mask;
    return moved;
  });
  return changed ? next : (masks as ClipMask[]);
}

/** Midpoint of every edge of the closed polygon; `afterIndex` is what `addMaskPoint` takes. */
export function computePolygonMidpoints(points: readonly Vertex[]): { afterIndex: number; x: number; y: number }[] {
  if (points.length < MIN_MASK_POINTS) return [];
  return points.map((a, afterIndex) => {
    const b = points[(afterIndex + 1) % points.length];
    return { afterIndex, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  });
}

/**
 * The midpoints whose centre lies outside every vertex's square hit box grown by a margin:
 * dropped when `max(|dx|, |dy|) <= clearance` pixels for any vertex of the polygon, not only their own edge's ends.
 * The default 30 = half of the 44px vertex hit box + 8px, so tapping a kept `+` never lands on a vertex handle.
 */
export function filterUnoccludedMidpoints<T extends Vertex>(
  midpoints: readonly T[], vertices: readonly Vertex[], clearance = 30,
): T[] {
  return midpoints.filter((mid) => vertices.every((v) => Math.max(Math.abs(mid.x - v.x), Math.abs(mid.y - v.y)) > clearance));
}
