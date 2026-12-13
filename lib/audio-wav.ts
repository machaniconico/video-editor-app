const HEADER_BYTES = 44;
const MAX_WAV_BYTES = 0x7fffffff;

export function pcm16WavByteLength(channelCount: number, frames: number, sampleRate: number): number {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new RangeError("サンプルレートは 8000〜192000 Hz の整数を指定してください。");
  }
  if (channelCount !== 1 && channelCount !== 2) {
    throw new RangeError("WAV のチャンネル数は 1 または 2 を指定してください。");
  }
  if (!Number.isSafeInteger(frames) || frames <= 0) {
    throw new RangeError("WAV に書き出す音声サンプルがありません。");
  }
  const bytes = HEADER_BYTES + frames * channelCount * 2;
  if (bytes > MAX_WAV_BYTES) throw new RangeError("WAV ファイルのサイズが 2 GB の上限を超えています。");
  return bytes;
}

export function encodePcm16Wav(channels: readonly Float32Array[], sampleRate: number): Uint8Array<ArrayBuffer> {
  const frames = channels[0]?.length ?? 0;
  const blockAlign = channels.length * 2;
  const length = pcm16WavByteLength(channels.length, frames, sampleRate);
  if (channels.some((channel) => channel.length !== frames)) {
    throw new RangeError("WAV のチャンネル間で音声サンプル数が一致していません。");
  }

  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, length - 8, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels.length, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, length - HEADER_BYTES, true);

  let offset = HEADER_BYTES;
  for (let frame = 0; frame < frames; frame++) {
    for (const channel of channels) {
      const sample = channel[frame];
      const bounded = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
      view.setInt16(offset, Math.round(bounded * (bounded < 0 ? 0x8000 : 0x7fff)), true);
      offset += 2;
    }
  }
  return bytes;
}

/** Reads the standard 44-byte PCM16 header used by encodePcm16Wav. */
export function parseWavHeader(bytes: Uint8Array): {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  frameCount: number;
  durationSec: number;
} | null {
  if (bytes.length < HEADER_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645
    || view.getUint32(12) !== 0x666d7420 || view.getUint32(16, true) !== 16
    || view.getUint16(20, true) !== 1 || view.getUint32(36) !== 0x64617461) return null;

  const channels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  const blockAlign = view.getUint16(32, true);
  const dataSize = view.getUint32(40, true);
  if ((channels !== 1 && channels !== 2) || bitsPerSample !== 16 || blockAlign !== channels * 2
    || sampleRate < 8000 || sampleRate > 192000 || view.getUint32(28, true) !== sampleRate * blockAlign
    || dataSize === 0 || dataSize % blockAlign !== 0 || dataSize !== bytes.length - HEADER_BYTES
    || view.getUint32(4, true) !== bytes.length - 8 || bytes.length > MAX_WAV_BYTES) return null;

  const frameCount = dataSize / blockAlign;
  return { channels, sampleRate, bitsPerSample, frameCount, durationSec: frameCount / sampleRate };
}
