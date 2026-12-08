import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";

import { ExportError } from "./export-runner";

export function startAwakeExport<T>(tag: string, start: () => Promise<T>, cancelExport: () => boolean) {
  const activation = activateKeepAwakeAsync(tag).catch((error) => {
    console.warn("Could not keep the screen awake during export:", error);
  });

  let releasePromise: Promise<void> | undefined;
  const release = () => {
    // Wait for activation even if the screen unmounts before it finishes.
    return (releasePromise ??= activation.then(() => deactivateKeepAwake(tag)).catch((error) => {
      console.warn("Could not release export keep-awake:", error);
    }));
  };

  let cancelledBeforeStart = false;
  let cancel = () => {
    cancelledBeforeStart = true;
    return true;
  };

  const result = activation.then(() => {
    if (cancelledBeforeStart) throw new ExportError("E_CANCELLED");
    cancel = cancelExport;
    return start();
  }).finally(() => {
    cancel = () => false;
    return release();
  });

  return {
    result,
    cancel: () => cancel(),
    dispose() {
      cancel();
      void release();
    },
  };
}
