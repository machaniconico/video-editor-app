import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { NativeExportModule } from "../../lib/export-runner";

import type { FrameNativeModule } from "../../lib/preview/paused-frame";

type NativeModule = NativeExportModule & Partial<FrameNativeModule>;

export default Platform.OS === "android" || Platform.OS === "ios"
  ? requireOptionalNativeModule<NativeModule>("NativeExport")
  : null;
