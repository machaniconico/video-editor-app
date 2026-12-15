import { computeAdjustmentBoundaries, resolveAdjustmentAtTime, type AdjustmentBase } from "../adjustment-layers";
import type { VideoProject } from "../editor-context";
import type { BakedLut } from "../engine/lut";
import { bakeProjectLook } from "./look";
import { PlanError, type LutEntry, type VideoSegment } from "./types";

export const ADJUSTMENT_MIN_RUN_SEC = 0.0625;
export const MAX_PLAN_LUTS = 8;

type LookInputs = AdjustmentBase & Pick<VideoProject, "adjustmentLayers">;
type Look = BakedLut | null;
type Run = { start: number; look: Look };

function splitRuns(segment: VideoSegment, boundaries: readonly number[], resolveLook: (time: number) => Look): Run[] {
  const cuts = [segment.start];
  const lookAt = [segment.start];
  const firstGuard = Math.max(ADJUSTMENT_MIN_RUN_SEC, segment.transitionIn?.durationSec ?? 0);
  for (const boundary of boundaries) {
    if (boundary <= segment.start) continue;
    if (boundary >= segment.end) break;
    const index = cuts.length - 1;
    const guard = index === 0 ? firstGuard : ADJUSTMENT_MIN_RUN_SEC;
    if (boundary - cuts[index] < guard) {
      lookAt[index] = boundary;
      continue;
    }
    if (segment.end - boundary < ADJUSTMENT_MIN_RUN_SEC) break;
    cuts.push(boundary);
    lookAt.push(boundary);
  }

  const runs: Run[] = [];
  for (const [index, start] of cuts.entries()) {
    const look = resolveLook(lookAt[index]);
    const previous = runs[runs.length - 1];
    if (!previous || previous.look?.lutId !== look?.lutId) runs.push({ start, look });
  }
  return runs;
}

function buildRun(segment: VideoSegment, run: Run, end: number, first: boolean): VideoSegment {
  const { transitionIn, geom, keyframes, freeze, ...base } = segment;
  const { start, look } = run;
  let sourceIn = first ? segment.sourceIn : segment.sourceIn + (start - segment.start) * segment.speed;
  let runFreeze: VideoSegment["freeze"];
  if (freeze && freeze.at < end) {
    runFreeze = freeze;
    if (!first && freeze.at <= start) {
      sourceIn = Math.max(0, segment.sourceIn + (freeze.at - segment.start) * segment.speed);
      runFreeze = { at: start };
    }
  }
  return {
    ...base,
    start,
    end,
    sourceIn,
    ...(first && transitionIn ? { transitionIn } : {}),
    ...(geom ? { geom } : {}),
    ...(keyframes ? { keyframes } : {}),
    ...(look ? { look: { lutId: look.lutId } } : {}),
    ...(runFreeze ? { freeze: runFreeze } : {}),
  };
}

function validRun(run: VideoSegment, previous: VideoSegment | undefined): boolean {
  const { start, end, sourceIn, sourceOut, speed, freeze, transitionIn } = run;
  if (!(end > start && sourceIn >= 0 && sourceOut > sourceIn)) return false;
  if (previous && start !== previous.end) return false;
  if (transitionIn && !(transitionIn.durationSec <= end - start)) return false;
  if (freeze) {
    const held = sourceIn + (freeze.at - start) * speed;
    return freeze.at >= 0 && freeze.at < end && held >= 0 && held <= 86400;
  }
  return true;
}

/** Compile the looks used by the final video segments, in first-use order. */
export function compileAdjustmentLooks(baseSegments: readonly VideoSegment[], project: LookInputs) {
  const { adjustmentLayers, filter, colorAdjustments } = project;
  const base = { filter, colorAdjustments };
  const boundaries = computeAdjustmentBoundaries(adjustmentLayers);
  const baseLook = bakeProjectLook(filter, colorAdjustments);
  const baked = new Map<string, Look>();
  function resolveLook(time: number): Look {
    if (boundaries.length === 0) return baseLook;
    const resolved = resolveAdjustmentAtTime(adjustmentLayers, time, base);
    if (resolved.layerIds.length === 0) return baseLook;

    const key = JSON.stringify([resolved.filter?.id, resolved.filter?.intensity, resolved.filter?.customLutData, resolved.colorAdjustments]);
    const cached = baked.get(key);
    if (cached !== undefined) return cached;
    const look = bakeProjectLook(resolved.filter, resolved.colorAdjustments);
    baked.set(key, look);
    return look;
  }

  const segments: VideoSegment[] = [];
  const luts = new Map<string, LutEntry>();
  function append(segment: VideoSegment, look: Look) {
    segments.push(segment);
    if (!look || luts.has(look.lutId)) return;
    if (luts.size >= MAX_PLAN_LUTS) throw new PlanError("LUT_LIMIT");
    const { lutId, size, format, data } = look;
    luts.set(lutId, { size, format, data });
  }

  for (const segment of baseSegments) {
    const runs = splitRuns(segment, boundaries, resolveLook);
    if (runs.length > 1) {
      const split = runs.map((run, index) => buildRun(segment, run, runs[index + 1]?.start ?? segment.end, index === 0));
      if (split.every((run, index) => validRun(run, split[index - 1]))) {
        for (const [index, run] of split.entries()) append(run, runs[index].look);
        continue;
      }
    }

    const { look } = runs[0];
    const { freeze, ...fields } = segment;
    const whole = look ? { ...fields, look: { lutId: look.lutId }, ...(freeze ? { freeze } : {}) } : segment;
    append(whole, look);
  }

  return { segments, luts: luts.size > 0 ? Object.fromEntries(luts) : undefined };
}
