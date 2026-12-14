import type { ComponentType } from "react";
import { Platform, type StyleProp, type ViewStyle } from "react-native";
import { requireNativeView } from "expo";

import native from "@/modules/native-export";
import { REALTIME_PREVIEW_VERSION } from "@/lib/preview/realtime-preview";

type NativePreviewViewProps = {
  sessionId: string;
  style?: StyleProp<ViewStyle>;
};

let resolved: ComponentType<NativePreviewViewProps> | null | undefined;

/** The native view, or null on Web and on builds without the realtime preview (SPEC 3A §6). */
function nativeView(): ComponentType<NativePreviewViewProps> | null {
  if (resolved !== undefined) return resolved;
  resolved = null;
  if (Platform.OS !== "ios" && Platform.OS !== "android") return resolved;
  if (!native || native.previewVersion !== REALTIME_PREVIEW_VERSION) return resolved;
  try {
    resolved = requireNativeView<NativePreviewViewProps>("NativeExport");
  } catch {
    resolved = null;
  }
  return resolved;
}

export function isNativePreviewViewAvailable(): boolean {
  return nativeView() !== null;
}

/** Shows the frames of the preview session `sessionId`. Unmounting detaches only; the session stays alive. */
export function NativePreviewView({ sessionId, style }: NativePreviewViewProps) {
  const View = nativeView();
  if (!View) return null;
  return <View sessionId={sessionId} style={style} />;
}
