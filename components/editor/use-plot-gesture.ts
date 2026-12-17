import { useLayoutEffect, useMemo, useRef } from "react";
import { PanResponder, Platform, type GestureResponderEvent } from "react-native";

/** Finger travel after which a press is no longer a tap. */
export const PLOT_TAP_SLOP = 6;
/** Finger travel before a grabbed point starts to move, so touching it never edits it. */
const DRAG_SLOP = 3;

/** Without this, a browser scrolls the page instead of letting a touch drag a point. */
export const WEB_PLOT_STYLE = Platform.OS === "web" ? ({ touchAction: "none", cursor: "crosshair" } as object) : null;

export type PlotGestureHandlers = {
  /** Press at plot coordinates; return true when it grabbed a point. */
  onGrab: (x: number, y: number) => boolean;
  /** The grabbed point moved by (dx, dy) from where the press started. */
  onDrag: (dx: number, dy: number) => void;
  /** The grabbed point was released; the only signal that may commit a drag. */
  onDrop: () => void;
  /** The system or a parent took the touch away mid-grab; discard the drag. */
  onCancel?: () => void;
  /** A press on empty space released without moving. */
  onTap: (x: number, y: number) => void;
  /**
   * Identity of what the plot edits and how it is laid out (clip, property, duration, width).
   * When it changes between press and release, the press no longer maps to the plot it began on,
   * so a pending tap is dropped and a grabbed point is cancelled instead of committed.
   */
  sessionKey?: string | number;
};

/**
 * One responder for a whole plot. Only a grabbed point holds on to the touch; a press on empty
 * space stays a tap candidate and lets the surrounding ScrollView take over when it scrolls.
 * The plot's children must not receive touches, so locationX / locationY are plot coordinates.
 */
export function usePlotGesture(handlers: PlotGestureHandlers) {
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });
  /**
   * Bumped on every render whose sessionKey differs from the previous render's. Monotonic, so a
   * key that changes and then changes back (A -> B -> A) between press and release still reads as
   * stale even when no move event observed the intermediate key.
   */
  const prevSessionKeyRef = useRef(handlers.sessionKey);
  const sessionEpochRef = useRef(0);
  if (!Object.is(prevSessionKeyRef.current, handlers.sessionKey)) {
    prevSessionKeyRef.current = handlers.sessionKey;
    sessionEpochRef.current += 1;
  }
  const gesture = useRef<{ x: number; y: number; travel: number; grabbed: boolean; sessionKey: unknown; epoch: number }>(
    { x: 0, y: 0, travel: 0, grabbed: false, sessionKey: undefined, epoch: 0 },
  );
  /** True when the plot changed under the finger; ends the gesture without any edit. */
  const abandonIfStale = () => {
    const current = gesture.current;
    if (current.epoch === sessionEpochRef.current && Object.is(current.sessionKey, latest.current.sessionKey)) {
      return false;
    }
    if (current.grabbed) latest.current.onCancel?.();
    current.grabbed = false;
    current.travel = Infinity;
    return true;
  };

  return useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event: GestureResponderEvent) => {
      const { locationX, locationY } = event.nativeEvent;
      gesture.current = {
        x: locationX, y: locationY, travel: 0, sessionKey: latest.current.sessionKey,
        epoch: sessionEpochRef.current,
        grabbed: latest.current.onGrab(locationX, locationY),
      };
    },
    onPanResponderTerminationRequest: () => !gesture.current.grabbed,
    onShouldBlockNativeResponder: () => gesture.current.grabbed,
    onPanResponderMove: (_, { dx, dy }) => {
      if (abandonIfStale()) return;
      const current = gesture.current;
      current.travel = Math.max(current.travel, Math.hypot(dx, dy));
      if (current.grabbed && current.travel >= DRAG_SLOP) latest.current.onDrag(dx, dy);
    },
    onPanResponderRelease: () => {
      if (abandonIfStale()) return;
      const current = gesture.current;
      if (current.grabbed) latest.current.onDrop();
      else if (current.travel < PLOT_TAP_SLOP) latest.current.onTap(current.x, current.y);
      current.grabbed = false;
    },
    onPanResponderTerminate: () => {
      if (gesture.current.grabbed) latest.current.onCancel?.();
      gesture.current.grabbed = false;
    },
  }), []);
}
