import {
  AudioModule,
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  type AudioRecorder,
} from "expo-audio";
import { Platform } from "react-native";

type AudioServiceErrorCode =
  | "E_INVALID_INPUT"
  | "E_UNAVAILABLE"
  | "E_RECORDING_FAILED"
  | "E_NOT_RECORDING";

export class AudioServiceError extends Error {
  constructor(readonly code: AudioServiceErrorCode, message: string) {
    super(message);
    this.name = "AudioServiceError";
  }
}

export async function extractAudio(
  videoUri: string,
  _outputFormat: "aac" | "mp3" = "aac",
): Promise<string> {
  if (typeof videoUri !== "string" || !videoUri.trim()) {
    throw new AudioServiceError("E_INVALID_INPUT", "音声を抽出する動画を選んでください。");
  }
  throw new AudioServiceError("E_UNAVAILABLE", "このバージョンでは動画から音声を抽出できません。");
}

export async function reduceNoise(
  audioUri: string,
  _strength: "light" | "medium" | "heavy" = "medium",
): Promise<string> {
  if (typeof audioUri !== "string" || !audioUri.trim()) {
    throw new AudioServiceError("E_INVALID_INPUT", "ノイズを軽減する音声を選んでください。");
  }
  throw new AudioServiceError("E_UNAVAILABLE", "このバージョンでは音声のノイズを軽減できません。");
}

async function releaseRecorder(recorder: AudioRecorder | null): Promise<void> {
  try {
    recorder?.release();
  } finally {
    if (Platform.OS === "ios") {
      await setAudioModeAsync({ allowsRecording: false });
    }
  }
}

export function createVoiceRecorder() {
  let recording: AudioRecorder | null = null;
  let busy = false;

  return {
    async start(): Promise<void> {
      if (busy || recording) return;
      busy = true;
      let recorder: AudioRecorder | null = null;
      let modeChanged = false;
      try {
        const { granted } = await requestRecordingPermissionsAsync();
        if (!granted) {
          throw new AudioServiceError(
            "E_RECORDING_FAILED",
            "録音するには、設定でマイクへのアクセスを許可してください。",
          );
        }
        if (Platform.OS === "ios") {
          await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
          modeChanged = true;
        }

        const { ios, android, web, ...common } = RecordingPresets.HIGH_QUALITY;
        const platformOptions = Platform.OS === "ios" ? ios : Platform.OS === "android" ? android : web;
        recorder = new AudioModule.AudioRecorder({ ...common, ...platformOptions });
        await recorder.prepareToRecordAsync();
        recorder.record();
        recording = recorder;
      } catch (error) {
        if (recorder || modeChanged) await releaseRecorder(recorder).catch(() => {});
        if (error instanceof AudioServiceError) throw error;
        throw new AudioServiceError("E_RECORDING_FAILED", "録音を開始できませんでした。マイクを確認して、もう一度お試しください。");
      } finally {
        busy = false;
      }
    },

    async stop(): Promise<string> {
      const recorder = recording;
      if (!recorder) {
        throw new AudioServiceError("E_NOT_RECORDING", "録音が始まっていません。");
      }
      busy = true;
      recording = null;
      try {
        await recorder.stop();
        const uri = recorder.uri;
        if (uri) return uri;
      } catch {
        // A native failure and an absent file require the same recovery.
      } finally {
        await releaseRecorder(recorder).catch(() => {});
        busy = false;
      }
      throw new AudioServiceError("E_RECORDING_FAILED", "録音を保存できませんでした。もう一度お試しください。");
    },

    isRecording(): boolean {
      return recording !== null;
    },
  };
}
