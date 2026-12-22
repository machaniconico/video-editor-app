import { Text } from "react-native";
import type { ComponentProps, Dispatch, SetStateAction } from "react";

import { AudioMixerPanel, LoudnessPanel } from "@/components/editor/audio-panels";
import { EffectsPanel, ColorPanel } from "@/components/editor/look-panels";
import { AdjustmentLayersPanel } from "@/components/editor/adjustment-layers-panel";
import { FilterPanel } from "@/components/editor/filter-panel";
import { StickerPanel } from "@/components/editor/sticker-panel";
import { TrimPanel, SpeedPanel } from "@/components/editor/timing-panels";
import { BgmPanel } from "@/components/editor/bgm-panel";
import { FramePanel } from "@/components/editor/frame-panel";
import { TextPanel } from "@/components/editor/text-panel";
import { MaskPanel, FxControlPanel } from "@/components/editor/mask-fx-panels";
import { TransitionPanel } from "@/components/editor/transition-panel";
import { KeyframePanel } from "@/components/editor/keyframe-panel";
import { ClipToolsPanel } from "@/components/editor/clip-tools-panel";
import { AudioToolsPanel } from "@/components/editor/audio-tools-panel";
import { MarkersPanel } from "@/components/editor/markers-panel";
import { TemplatePanel } from "@/components/editor/template-panel";

import type { ThemeColorPalette } from "@/constants/theme";
import { resolveClipMuteTargets } from "@/lib/clip-mute";
import { resolveSelectedClip } from "@/lib/timeline-slip";
import { isTrackLocked } from "@/lib/track-lock";
import { compoundSpeedRange, isCompoundClip } from "@/lib/compound-clips";
import type { TimelineTrack, VideoProject } from "@/lib/editor-context";
import { isSameValue } from "@/lib/editor-sync";
import { BGM_TRACKS, FILTERS, type PanelType } from "./editor-options";
import { editorStyles as styles } from "./editor-styles";

type PanelOptions<T extends (props: never) => unknown> = Omit<
  Parameters<T>[0],
  "colors" | "styles" | "onApply" | "tracks" | "setTracks" | "selectedClipId" | "currentPlaybackTime" | "formatTime"
>;

type EditorToolPanelProps = {
  activePanel: PanelType;
  isLandscape: boolean;
  colors: ThemeColorPalette;
  applyChanges: () => void;
  tracks: TimelineTrack[];
  setTracks: Dispatch<SetStateAction<TimelineTrack[]>>;
  selectedClipId: string | null;
  selectedTrackId: string | null;
  project?: VideoProject | null;
  trackingRevision?: string;
  currentPlaybackTime: number;
  trimStart: number;
  trimEnd: number;
  formatTime: (seconds: number) => string;
  trackMove?: ComponentProps<typeof ClipToolsPanel>["trackMove"];
  currentTrackLabel?: string;
  onMoveClipTrack?: ComponentProps<typeof ClipToolsPanel>["onMoveClipTrack"];
  onAlignClipToPlayhead?: ComponentProps<typeof ClipToolsPanel>["onAlignClipToPlayhead"];
  swapAvailability?: ComponentProps<typeof ClipToolsPanel>["swapAvailability"];
  onSwapClip?: ComponentProps<typeof ClipToolsPanel>["onSwapClip"];
  onNudgeClip?: ComponentProps<typeof ClipToolsPanel>["onNudgeClip"];
  nudgeFrameStepSec?: number;
  onToggleClipMute?: () => void;
  onToggleClipDisabled?: () => void;
  onUpdateClipMeta: ComponentProps<typeof ClipToolsPanel>["onUpdateClipMeta"];
  onSelectSameLabelColor?: ComponentProps<typeof ClipToolsPanel>["onSelectSameLabelColor"];
  attributes: ComponentProps<typeof ClipToolsPanel>["attributes"];
  updateSelectedClip: ComponentProps<typeof ClipToolsPanel>["updateSelectedClip"];
  filter: Omit<PanelOptions<typeof FilterPanel>, "filters">;
  text: PanelOptions<typeof TextPanel>;
  bgm: Omit<PanelOptions<typeof BgmPanel>, "bgmTracks">;
  frame: PanelOptions<typeof FramePanel>;
  transition: Omit<PanelOptions<typeof TransitionPanel>, "selectedClip">;
  keyframe: Omit<PanelOptions<typeof KeyframePanel>, "clip">;
  effects: PanelOptions<typeof EffectsPanel>;
  color: PanelOptions<typeof ColorPanel>;
  adjustment: PanelOptions<typeof AdjustmentLayersPanel>;
  sticker: PanelOptions<typeof StickerPanel>;
  audio: Omit<PanelOptions<typeof AudioToolsPanel>, "selectedClip" | "updateSelectedClip" | "silenceTrackClips" | "onTracksChange"> & { revision: string };
  onSeek?: (time: number) => void;
  markers: Omit<PanelOptions<typeof MarkersPanel>, "onSeek">;
  loudness: PanelOptions<typeof LoudnessPanel>;
  template: PanelOptions<typeof TemplatePanel>;
};

// Called while the screen builds its tree: the audio and FX panels sort arrays shared
// with the timeline, which must see the sorted order on its very next render.
export function renderEditorToolPanel({
  activePanel, isLandscape, colors, applyChanges, tracks, setTracks, selectedClipId, selectedTrackId,
  project, trackingRevision, onSeek,
  currentPlaybackTime, trimStart, trimEnd, formatTime, updateSelectedClip, attributes, onToggleClipDisabled, onToggleClipMute, onUpdateClipMeta,
  onSelectSameLabelColor, trackMove, currentTrackLabel, onMoveClipTrack, onAlignClipToPlayhead, onNudgeClip, nudgeFrameStepSec,
  swapAvailability, onSwapClip,
  filter, text, bgm, frame, transition, keyframe, effects, color, adjustment, sticker, audio, markers, loudness, template,
}: EditorToolPanelProps) {
  const selected = resolveSelectedClip(tracks, selectedClipId, selectedTrackId);
  const clip = selected?.clip;
  const compound = isCompoundClip(clip);
  const shared = { colors, styles };
  const apply = { ...shared, onApply: applyChanges };
  switch (activePanel) {
    case "none":
      return null;
    case "template":
      return <TemplatePanel colors={colors} {...template} />;
    case "trim":
      return <TrimPanel {...apply} tracks={tracks} setTracks={setTracks} trimStart={trimStart} trimEnd={trimEnd} formatTime={formatTime} />;
    case "adjustment":
      return <AdjustmentLayersPanel {...shared} {...adjustment} currentPlaybackTime={currentPlaybackTime} />;
    case "filter":
      return <FilterPanel {...apply} filters={FILTERS} {...filter} />;
    case "text":
      return <TextPanel {...apply} {...text} />;
    case "music":
      return <BgmPanel {...apply} bgmTracks={BGM_TRACKS} {...bgm} />;
    case "speed": {
      const selectedTrack = tracks.find((track) => track.id === selectedTrackId && track.type === "video");
      const selected = selectedTrack?.clips.find((item) => item.id === selectedClipId);
      const track = selected ? selectedTrack : tracks.find((item) => item.type === "video");
      const target = selected ?? track?.clips[0];
      return (
        <SpeedPanel
          key={JSON.stringify([track?.id, target?.id])}
          {...apply}
          clip={target}
          speedRange={isCompoundClip(target) ? compoundSpeedRange(target) : undefined}
          editClip={(update) => {
            if (!track || !target) return;
            setTracks((prev) => prev.map((item) => item.id === track.id ? {
              ...item,
              clips: item.clips.map((current) => current.id === target.id ? update(current) : current),
            } : item));
          }}
          formatTime={formatTime}
        />
      );
    }
    case "frame":
      return <FramePanel {...apply} {...frame} formatTime={formatTime} />;
    case "markers":
      return <MarkersPanel {...apply} {...markers} onSeek={onSeek} currentPlaybackTime={currentPlaybackTime} />;
    case "audio-tools": {
      const { revision, ...audioProps } = audio;
      return (
        <AudioToolsPanel
          key={revision}
          {...apply}
          {...audioProps}
          tracks={tracks}
          onTracksChange={setTracks}
          silenceTrackClips={tracks.find((track) => track.clips.some((item) => item.id === audio.silenceSource?.id))?.clips}
          selectedClip={compound ? undefined : clip}
          updateSelectedClip={updateSelectedClip}
          currentPlaybackTime={currentPlaybackTime}
        />
      );
    }
  }

  if (compound && (activePanel === "keyframe" || activePanel === "mask")) {
    return (
      <Text style={[styles.panelInner, { color: colors.foreground }]}>
        複合クリップには設定できません。展開してから設定してください
      </Text>
    );
  }

  // Landscape only shows the shared panels above. Other selections still show its toolbar.
  if (isLandscape) return null;

  switch (activePanel) {
    case "transition":
      return <TransitionPanel {...shared} {...transition} selectedClipId={selectedClipId} selectedClip={clip} />;
    case "keyframe":
      return <KeyframePanel {...shared} {...keyframe} selectedClipId={selectedClipId} clip={clip} currentPlaybackTime={currentPlaybackTime} />;
    case "effects":
      return <EffectsPanel {...apply} {...effects} />;
    case "color":
      return <ColorPanel {...apply} {...color} project={project} currentTime={currentPlaybackTime} />;
    case "clip-tools": {
      const mute = resolveClipMuteTargets(tracks, selectedClipId, selectedTrackId);
      return (
        <ClipToolsPanel
          key={JSON.stringify([selected?.track.id, clip?.id])}
          onUpdateClipMeta={onUpdateClipMeta}
          onSelectSameLabelColor={onSelectSameLabelColor}
          attributes={attributes}
          isLocked={isTrackLocked(selected?.track)}
          trackMove={trackMove}
          currentTrackLabel={currentTrackLabel}
          onMoveClipTrack={onMoveClipTrack}
          onAlignClipToPlayhead={onAlignClipToPlayhead}
          swapAvailability={swapAvailability}
          onSwapClip={onSwapClip}
          onNudgeClip={onNudgeClip}
          nudgeFrameStepSec={nudgeFrameStepSec}
          clipAudioMuted={mute.muted}
          clipMuteLocked={mute.reason === "locked"}
          onToggleClipMute={!mute.reason || mute.reason === "partial-audio-overlap" ? onToggleClipMute : undefined}
          onToggleClipDisabled={onToggleClipDisabled}
          {...apply}
          selectedClipId={selectedClipId}
          clip={clip}
          currentPlaybackTime={currentPlaybackTime}
          updateSelectedClip={updateSelectedClip}
        />
      );
    }
    case "sticker":
      return <StickerPanel {...apply} {...sticker} />;
    case "mixer":
      return <AudioMixerPanel {...apply} currentPlaybackTime={currentPlaybackTime} tracks={tracks} setTracks={setTracks} />;
    case "mask": {
      const track = clip && tracks.find((item) => item.clips.includes(clip));
      return <MaskPanel {...apply} clip={clip} selectedClipId={selectedClipId} updateSelectedClip={updateSelectedClip}
        project={track?.type === "video" ? project : undefined}
        trackingRevision={JSON.stringify([trackingRevision, project?.id, track?.id, clip?.id])}
        commitClipUpdate={(expected, updates) => {
          if (!track || !isSameValue(clip, expected)) return false;
          setTracks((prev) => {
            const latestTrack = prev.find((item) => item.id === track.id);
            const latestClip = latestTrack?.clips.find((current) => current.id === expected.id);
            if (!latestClip || !isSameValue(latestClip, expected)) return prev;
            return prev.map((item) => item === latestTrack ? {
              ...item,
              clips: item.clips.map((current) => current === latestClip ? { ...current, ...updates } : current),
            } : item);
          });
          return true;
        }} />;
    }
    case "loudness":
      return <LoudnessPanel {...apply} {...loudness} />;
    case "fx-control":
      if (clip?.keyframes && clip.keyframes.length > 0) {
        clip.keyframes.sort((a, b) => a.time - b.time);
      }
      return <FxControlPanel {...shared} clip={clip} selectedClipId={selectedClipId} />;
  }
}
