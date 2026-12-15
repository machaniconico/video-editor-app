// Filter definitions
export const FILTERS = [
  { id: "original", name: "オリジナル", color: "transparent" },
  { id: "vivid", name: "ビビッド", color: "rgba(255,100,100,0.15)" },
  { id: "mono", name: "モノクロ", color: "rgba(128,128,128,0.5)" },
  { id: "sepia", name: "セピア", color: "rgba(180,140,80,0.3)" },
  { id: "warm", name: "ウォーム", color: "rgba(255,180,50,0.2)" },
  { id: "cool", name: "クール", color: "rgba(50,100,255,0.2)" },
  { id: "dramatic", name: "ドラマ", color: "rgba(0,0,0,0.3)" },
  { id: "fade", name: "フェード", color: "rgba(255,255,255,0.25)" },
];

// BGM tracks (placeholder data)
export const BGM_TRACKS = [
  { id: "pop1", title: "Happy Vibes", category: "ポップ", duration: 120 },
  { id: "pop2", title: "Summer Day", category: "ポップ", duration: 90 },
  { id: "chill1", title: "Calm Waters", category: "チル", duration: 150 },
  { id: "chill2", title: "Sunset Dream", category: "チル", duration: 180 },
  { id: "epic1", title: "Rise Up", category: "エピック", duration: 100 },
  { id: "epic2", title: "Victory March", category: "エピック", duration: 130 },
  { id: "acoustic1", title: "Morning Coffee", category: "アコースティック", duration: 140 },
  { id: "acoustic2", title: "Gentle Breeze", category: "アコースティック", duration: 110 },
];

export type PanelType =
  | "none"
  | "template"
  | "trim"
  | "filter"
  | "text"
  | "music"
  | "speed"
  | "frame"
  | "transition"
  | "keyframe"
  | "effects"
  | "color"
  | "adjustment"
  | "clip-tools"
  | "sticker"
  | "audio-tools"
  | "markers"
  | "mixer"
  | "mask"
  | "loudness"
  | "fx-control";
