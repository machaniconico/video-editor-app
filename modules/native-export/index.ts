import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";
import type { NativeExportModule } from "../../lib/export-runner";

export default Platform.OS === "android" || Platform.OS === "ios"
  ? requireOptionalNativeModule<NativeExportModule>("NativeExport")
  : null;
