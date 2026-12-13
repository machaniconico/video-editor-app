import { interpolateKeyframes, type Keyframe, type KeyframeProperty } from "./keyframes";

const TIME_EPSILON = 1e-9;
const MAX_SAMPLE_ERROR = 0.09;
const MAX_SAMPLE_STEPS = 2048;

export function sliceKeyframesForSubclip(
  keyframes: readonly Keyframe[] | undefined,
  subStartOffsetSec: number,
  subDurationSec: number,
  idPrefix?: string,
): Keyframe[] | undefined {
  const end = subStartOffsetSec + subDurationSec;
  if (!keyframes?.length || !Number.isFinite(subStartOffsetSec) ||
      !Number.isFinite(end) || subStartOffsetSec < 0 || subDurationSec < 0) return undefined;

  const byProperty = new Map<KeyframeProperty, Keyframe[]>();
  for (const keyframe of keyframes) {
    if (!Number.isFinite(keyframe.time) || !Number.isFinite(keyframe.value)) continue;
    const group = byProperty.get(keyframe.property);
    if (group) group.push(keyframe);
    else byProperty.set(keyframe.property, [keyframe]);
  }

  const sliced: Keyframe[] = [];
  const usedIds = new Set(keyframes.map(({ id }) => id));
  const uniqueId = (base: string): string => {
    let id = base;
    let suffix = 2;
    while (usedIds.has(id)) id = `${base}-${suffix++}`;
    usedIds.add(id);
    return id;
  };
  for (const [property, group] of byProperty) {
    group.sort((a, b) => a.time - b.time);
    const first = group[0];
    const last = group[group.length - 1];
    if (last.time < subStartOffsetSec || first.time > end) {
      sliced.push({
        id: uniqueId(`${first.id}-hold`),
        time: 0,
        property,
        value: interpolateKeyframes(group, property, subStartOffsetSec),
        easing: "linear",
      });
      continue;
    }

    const boundary = (time: number, rebasedTime: number): {
      frame: Keyframe;
      easedSegment?: [Keyframe, Keyframe];
    } | undefined => {
      const nextIndex = group.findIndex((keyframe) => keyframe.time >= time);
      if (nextIndex === -1) return undefined;
      const next = group[nextIndex];
      if (next.time === time) return { frame: { ...next, time: rebasedTime } };
      if (nextIndex === 0) return undefined;

      return {
        frame: {
          id: uniqueId(`${next.id}-boundary`),
          time: rebasedTime,
          property,
          value: interpolateKeyframes(group, property, time),
          easing: "linear",
        },
        easedSegment: next.easing === "linear" ? undefined : [group[nextIndex - 1], next],
      };
    };

    const left = boundary(subStartOffsetSec, 0);
    const right = boundary(end, subDurationSec);
    const leftDestination = left?.easedSegment?.[1];
    const rightSource = right?.easedSegment?.[0];
    const retained: Keyframe[] = left ? [left.frame] : [];
    for (const keyframe of group) {
      if (keyframe.time <= subStartOffsetSec || keyframe.time >= end) continue;
      const time = keyframe.time - subStartOffsetSec;
      const previous = retained[retained.length - 1];
      if (keyframe !== leftDestination && keyframe !== rightSource) {
        if (previous && time - previous.time <= TIME_EPSILON) continue;
        if (right && subDurationSec - time <= TIME_EPSILON) continue;
      }
      retained.push({ ...keyframe, time });
    }
    const lastRetained = retained[retained.length - 1];
    const rightTolerance = rightSource || leftDestination?.time === end ? 0 : TIME_EPSILON;
    if (right && (!lastRetained || subDurationSec - lastRetained.time > rightTolerance)) {
      retained.push(right.frame);
    }
    for (let index = 0; index < retained.length; index++) {
      const current = retained[index];
      // Easing belongs to the destination frame. Only replace it on intervals cut by a boundary.
      const segment = (index === 1 ? left?.easedSegment : undefined)
        ?? (index > 0 && current === right?.frame ? right.easedSegment : undefined);
      if (!segment) {
        sliced.push(current);
        continue;
      }

      const [originalStart, originalEnd] = segment;
      const start = retained[index - 1].time;
      const span = current.time - start;
      const fraction = span / (originalEnd.time - originalStart.time);
      // The supported easings have normalized curvature at most 4, so linear interpolation
      // has error bounded by half the value change times the squared normalized step size.
      const delta = Math.abs(originalEnd.value - originalStart.value);
      // Bound the work for imported values far outside the editor's property ranges.
      const steps = Math.min(MAX_SAMPLE_STEPS, Math.max(32,
        Math.ceil(fraction * Math.sqrt(delta / (2 * MAX_SAMPLE_ERROR))),
      ));
      for (let step = 1; step < steps; step++) {
        const time = start + span * (step / steps);
        sliced.push({
          id: uniqueId(`${current.id}-sample-${step}`),
          time,
          property,
          value: interpolateKeyframes(segment, property, subStartOffsetSec + time),
          easing: "linear",
        });
      }
      sliced.push({ ...current, easing: "linear" });
    }
  }

  if (sliced.length === 0) return undefined;
  sliced.sort((a, b) => a.time - b.time);
  return idPrefix === undefined ? sliced : sliced.map((keyframe, index) => ({
    ...keyframe,
    id: `${idPrefix}-keyframe-${index}`,
  }));
}
