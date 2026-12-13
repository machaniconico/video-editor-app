/**
 * Pointer ownership for the ripple / roll / slip gestures, kept free of React so
 * the decisions can be tested. A gesture belongs to the finger or pointer that
 * started it; any other finger seen during it cancels it and restores the clips.
 */

export interface GestureTouch {
  identifier: number | string;
  pageX: number;
}

/** The parts of a React Native responder / touch event's nativeEvent that are read here. */
export interface GestureTouchEvent {
  identifier?: number | string;
  pageX?: number;
  touches?: readonly GestureTouch[];
  changedTouches?: readonly GestureTouch[];
}

export type OwnedTouchStep = { kind: "cancel" } | { kind: "own"; x: number } | { kind: "ignore" };

/**
 * What a native event means for the gesture owned by `ownerId`. Any other finger
 * — starting, moving, lifting or still down — cancels it, even when the owner
 * held still and the responder saw no new grant or move. Otherwise the owner's
 * position, when the event carries it.
 */
export function ownedTouchStep(ownerId: string, event: GestureTouchEvent): OwnedTouchStep {
  const listed = [...(event.touches ?? []), ...(event.changedTouches ?? [])];
  const ids = listed.map((t) => String(t.identifier));
  if (event.identifier !== undefined) ids.push(String(event.identifier));
  if (ids.some((id) => id !== ownerId)) return { kind: "cancel" };
  const own = [...(event.changedTouches ?? []), ...(event.touches ?? [])].find((t) => String(t.identifier) === ownerId);
  if (own && Number.isFinite(own.pageX)) return { kind: "own", x: own.pageX };
  if (String(event.identifier) === ownerId && Number.isFinite(event.pageX)) return { kind: "own", x: event.pageX! };
  return { kind: "ignore" };
}

/**
 * Horizontal travel to commit on release: the release position itself, so moving
 * back before letting go undoes the move. Falls back to the last move when the
 * release carries no usable position.
 */
export function releaseTravel(startX: number, lastMoveX: number, releaseX: number | undefined): number {
  return (releaseX !== undefined && Number.isFinite(releaseX) ? releaseX : lastMoveX) - startX;
}

export type TrimGesturePhase = "start" | "move" | "end";

export type TrimGestureAction =
  | { kind: "cancel" }
  | { kind: "preview"; x: number }
  | { kind: "commit"; x: number }
  | { kind: "ignore" };

/**
 * What one event means for a gesture owned by `owner`, in every phase: "start" for a
 * grant / responder start, "move", and "end" for a release or pointerup. Another finger
 * seen in any phase cancels, so a second finger that lands and lifts without moving
 * still prevents the commit. The owner's end commits at its release position.
 */
export function trimGestureAction(
  owner: { id: string; lastX: number },
  phase: TrimGesturePhase,
  event: GestureTouchEvent,
): TrimGestureAction {
  const step = ownedTouchStep(owner.id, event);
  if (step.kind === "cancel") return step;
  if (phase === "end") {
    const ownsEnd = step.kind === "own" || String(event.identifier) === owner.id;
    if (!ownsEnd) return { kind: "ignore" };
    // A release without a usable position commits where the owner last moved.
    return { kind: "commit", x: step.kind === "own" ? step.x : owner.lastX };
  }
  return phase === "move" && step.kind === "own" ? { kind: "preview", x: step.x } : { kind: "ignore" };
}
