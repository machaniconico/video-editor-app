// Fallback for using MaterialIcons on Android and web.

import MaterialIcons from "@expo/vector-icons/MaterialIcons";
import { SymbolWeight } from "expo-symbols";
import { ComponentProps } from "react";
import { OpaqueColorValue, type StyleProp, type TextStyle } from "react-native";

type IconSymbolName = keyof typeof MAPPING;
type MaterialIconName = ComponentProps<typeof MaterialIcons>["name"];

const MAPPING = {
  "house.fill": "home",
  "folder.fill": "folder",
  "paperplane.fill": "send",
  "chevron.left.forwardslash.chevron.right": "code",
  "chevron.right": "chevron-right",
  "chevron.left": "chevron-left",
  "chevron.up": "expand-less",
  "chevron.down": "expand-more",
  "play.fill": "play-arrow",
  "pause.fill": "pause",
  "scissors": "content-cut",
  "camera": "photo-camera",
  "camera.filters": "filter",
  "textformat": "text-fields",
  "music.note": "music-note",
  "speedometer": "speed",
  "square.and.arrow.up": "share",
  "plus": "add",
  "xmark": "close",
  "checkmark": "check",
  "trash.fill": "delete",
  "arrow.left": "arrow-back",
  "slider.horizontal.3": "tune",
  "wand.and.stars": "auto-fix-high",
  "photo.on.rectangle": "photo-library",
  "film": "movie",
  "rectangle.landscape.rotate": "screen-rotation",
  "rectangle.portrait.rotate": "screen-lock-rotation",
  "rectangle.split.2x1": "view-column",
  "rectangle.split.1x2": "view-stream",
  "rectangle.split.2x2": "grid-view",
  "pip": "picture-in-picture",
  "text.cursor": "text-format",
  "text.alignleft": "format-align-left",
  "text.aligncenter": "format-align-center",
  "text.alignright": "format-align-right",
  "arrow.up.and.down.and.arrow.left.and.right": "open-with",
  "textformat.size": "format-size",
  "rotate.right": "rotate-right",
  "plus.circle": "add-circle",
  "minus.circle": "remove-circle",
  "trash": "delete",
  "rectangle.on.rectangle": "filter-none",
  "video.badge.plus": "video-library",
  "speaker.wave.2": "volume-up",
  "speaker.slash": "volume-off",
  "headphones": "headset",
  "waveform": "graphic-eq",
  "s.circle": "surround-sound",
  "lock.fill": "lock",
  "lock.open": "lock-open",
  "arrow.up.left.and.arrow.down.right": "fullscreen",
  "arrow.down.right.and.arrow.up.left": "fullscreen-exit",
  "eye": "visibility",
  "eye.slash": "visibility-off",
  "divide": "vertical-split",
  "doc.on.doc": "content-copy",
  "doc.on.clipboard": "content-paste",
  "text.badge.plus": "post-add",
  "square.grid.2x2": "grid-view",
  "arrow.uturn.backward": "undo",
  "arrow.uturn.forward": "redo",
  "hand.raised": "pan-tool",
  "pause.circle": "pause-circle-outline",
  "square.on.square.dashed": "flip-to-back",
  "mic": "mic",
  "circle.fill": "fiber-manual-record",
  "waveform.and.magnifyingglass": "audio-file",
  "arrow.counterclockwise": "replay",
  "arrow.clockwise": "refresh",
  "sparkles": "auto-awesome",
  "face.smiling": "emoji-emotions",
  "slider.vertical.3": "equalizer",
  "speaker.wave.3": "volume-up",
  "wrench": "build",
  "arrow.right.arrow.left": "swap-horiz",
  "diamond": "diamond",
  "square.dashed": "crop-din",
  "list.bullet": "format-list-bulleted",
  "flag": "flag",
  "backward.frame.fill": "skip-previous",
  "forward.frame.fill": "skip-next",
  "rectangle.3.group": "dashboard-customize",
  "exclamationmark.triangle.fill": "warning",
  "link": "link",
  "archivebox.fill": "archive",
  "square.and.arrow.down": "file-download",
} as const satisfies Record<string, MaterialIconName>;

export function IconSymbol({
  name,
  size = 24,
  color,
  style,
}: {
  name: IconSymbolName;
  size?: number;
  color: string | OpaqueColorValue;
  style?: StyleProp<TextStyle>;
  weight?: SymbolWeight;
}) {
  return <MaterialIcons color={color} size={size} name={MAPPING[name]} style={style} />;
}
