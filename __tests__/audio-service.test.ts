import { beforeEach, describe, expect, it, vi } from "vitest";
import { AudioModule, requestRecordingPermissionsAsync, setAudioModeAsync } from "expo-audio";
import { AudioServiceError, createVoiceRecorder, extractAudio, reduceNoise } from "../lib/audio-service";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

vi.mock("expo-audio", () => ({
  AudioModule: { AudioRecorder: vi.fn() },
  RecordingPresets: {
    HIGH_QUALITY: { extension: ".m4a", ios: { outputFormat: "aac" } },
  },
  requestRecordingPermissionsAsync: vi.fn(),
  setAudioModeAsync: vi.fn(),
}));

const createNativeRecorder = vi.mocked(AudioModule.AudioRecorder);
const requestPermission = vi.mocked(requestRecordingPermissionsAsync);

function mockRecorder() {
  const recorder = {
    uri: "file:///voice.m4a" as string | null,
    prepareToRecordAsync: vi.fn().mockResolvedValue(undefined),
    record: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    release: vi.fn(),
  };
  createNativeRecorder.mockReturnValue(recorder as unknown as InstanceType<typeof AudioModule.AudioRecorder>);
  return recorder;
}

beforeEach(() => {
  vi.resetAllMocks();
  requestPermission.mockResolvedValue({ granted: true } as Awaited<ReturnType<typeof requestRecordingPermissionsAsync>>);
});

describe.each([
  { name: "extractAudio", run: extractAudio },
  { name: "reduceNoise", run: reduceNoise },
])("$name", ({ run }) => {
  it.each(["", " \t\n", null])("rejects invalid input %j", async (uri) => {
    const result = run(uri as string);
    await expect(result).rejects.toBeInstanceOf(AudioServiceError);
    await expect(result).rejects.toMatchObject({ code: "E_INVALID_INPUT", message: /選んでください/ });
  });

  it("returns a localized unavailable error for a non-empty URI", async () => {
    const result = run("file:///素材.m4a");
    await expect(result).rejects.toBeInstanceOf(AudioServiceError);
    await expect(result).rejects.toMatchObject({ code: "E_UNAVAILABLE", message: /このバージョンでは/ });
  });
});

describe("createVoiceRecorder", () => {
  it("prepares, starts, stops, releases, and can record again", async () => {
    const native = mockRecorder();
    const recorder = createVoiceRecorder();
    expect(recorder.isRecording()).toBe(false);
    await expect(recorder.stop()).rejects.toMatchObject({ code: "E_NOT_RECORDING" });

    await recorder.start();
    expect(createNativeRecorder).toHaveBeenCalledWith({ extension: ".m4a", outputFormat: "aac" });
    expect(setAudioModeAsync).toHaveBeenNthCalledWith(1, { allowsRecording: true, playsInSilentMode: true });
    expect(native.prepareToRecordAsync.mock.invocationCallOrder[0]).toBeLessThan(native.record.mock.invocationCallOrder[0]);
    expect(recorder.isRecording()).toBe(true);
    await recorder.start();
    expect(native.record).toHaveBeenCalledTimes(1);

    await expect(recorder.stop()).resolves.toBe("file:///voice.m4a");
    expect(recorder.isRecording()).toBe(false);
    expect(native.stop).toHaveBeenCalledTimes(1);
    expect(native.release).toHaveBeenCalledTimes(1);
    expect(setAudioModeAsync).toHaveBeenNthCalledWith(2, { allowsRecording: false });

    const next = mockRecorder();
    next.uri = "file:///next.m4a";
    await recorder.start();
    await expect(recorder.stop()).resolves.toBe("file:///next.m4a");
    expect(next.release).toHaveBeenCalledTimes(1);
  });

  it("returns recording permission guidance before allocating a recorder", async () => {
    requestPermission.mockResolvedValueOnce({ granted: false } as Awaited<ReturnType<typeof requestRecordingPermissionsAsync>>);
    const recorder = createVoiceRecorder();
    await expect(recorder.start()).rejects.toMatchObject({ code: "E_RECORDING_FAILED", message: /マイクへのアクセス/ });
    expect(createNativeRecorder).not.toHaveBeenCalled();
    expect(setAudioModeAsync).not.toHaveBeenCalled();
    expect(recorder.isRecording()).toBe(false);
  });

  it("does not allocate a second recorder while preparation is pending", async () => {
    const native = mockRecorder();
    const recorder = createVoiceRecorder();
    const starting = recorder.start();
    await recorder.start();
    await starting;

    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(native.record).toHaveBeenCalledTimes(1);
    await recorder.stop();
  });

  it("releases a recorder after a failed preparation and allows another start", async () => {
    const native = mockRecorder();
    native.prepareToRecordAsync.mockRejectedValueOnce(new Error("E_NATIVE_PRIVATE"));
    const recorder = createVoiceRecorder();
    await expect(recorder.start()).rejects.toMatchObject({ code: "E_RECORDING_FAILED", message: /録音を開始できませんでした/ });
    expect(recorder.isRecording()).toBe(false);
    expect(native.record).not.toHaveBeenCalled();
    expect(native.release).toHaveBeenCalledTimes(1);
    expect(setAudioModeAsync).toHaveBeenLastCalledWith({ allowsRecording: false });

    await recorder.start();
    await expect(recorder.stop()).resolves.toBe("file:///voice.m4a");
  });

  it.each(["missing URI", "native failure"])("clears recording state and releases on stop with %s", async (failure) => {
    const native = mockRecorder();
    if (failure === "missing URI") native.uri = null;
    else native.stop.mockRejectedValueOnce(new Error("E_NATIVE_PRIVATE"));

    const recorder = createVoiceRecorder();
    await recorder.start();
    await expect(recorder.stop()).rejects.toMatchObject({ code: "E_RECORDING_FAILED", message: /録音を保存できませんでした/ });
    expect(recorder.isRecording()).toBe(false);
    expect(native.release).toHaveBeenCalledTimes(1);
    await expect(recorder.stop()).rejects.toMatchObject({ code: "E_NOT_RECORDING" });
  });
});
