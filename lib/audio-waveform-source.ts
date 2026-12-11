import NativeExport from "../modules/native-export";
import type { AudioWaveform } from "./audio-waveform";

type WaveformReader = {
  readWaveform?: (uri: string) => Promise<AudioWaveform>;
};

export async function readAudioWaveform(uri: string): Promise<AudioWaveform | null> {
  return await (NativeExport as WaveformReader | null)?.readWaveform?.(uri) ?? null;
}
