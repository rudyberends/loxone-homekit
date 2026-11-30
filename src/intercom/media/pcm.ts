import { performance } from 'perf_hooks';
import type { Writable } from 'stream';

/**
 * The one audio format inside the intercom: signed 16-bit little-endian PCM, mono,
 * 16 kHz. What the intercom's microphone delivers is brought to it, and so is what
 * HomeKit sends for the speaker, so every ffmpeg in between is started with a format
 * known beforehand.
 */
export const PCM_RATE = 16_000;
export const PCM_BYTES_PER_MS = (PCM_RATE * 2) / 1000;

/** Interleaved samples as mono at {@link PCM_RATE} (linear interpolation: this is speech). */
export function toPcm(samples: Int16Array, sampleRate: number, channels: number): Buffer {
  const frames = Math.floor(samples.length / Math.max(1, channels));
  let mono: Int16Array;
  if (channels <= 1) {
    mono = samples;
  } else {
    mono = new Int16Array(frames);
    for (let frame = 0; frame < frames; frame++) {
      let sum = 0;
      for (let channel = 0; channel < channels; channel++) {
        sum += samples[frame * channels + channel];
      }
      mono[frame] = Math.round(sum / channels);
    }
  }

  if (sampleRate === PCM_RATE) {
    return Buffer.from(mono.buffer, mono.byteOffset, frames * 2);
  }

  const outFrames = Math.floor((frames * PCM_RATE) / sampleRate);
  const out = Buffer.allocUnsafe(outFrames * 2);
  const step = sampleRate / PCM_RATE;
  for (let index = 0; index < outFrames; index++) {
    const position = index * step;
    const before = Math.floor(position);
    const after = Math.min(before + 1, frames - 1);
    const fraction = position - before;
    out.writeInt16LE(Math.round(mono[before] * (1 - fraction) + mono[after] * fraction), index * 2);
  }
  return out;
}

/**
 * Writes audio to an encoder so that its clock is the wall clock: where the source is
 * silent (the call is still being set up, the prebuffer it was not part of, a gap) the
 * track gets silence of the same length, and audio that runs ahead is left out. That
 * keeps sound and picture in step for as long as the encoder runs.
 */
export class PcmClock {
  private readonly origin: number;
  private written = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  /**
   * @param sink ffmpeg's `-f s16le -ar 16000 -ac 1` input.
   * @param backlogMs the track starts this far in the past (the HKSV prebuffer), with silence.
   */
  constructor(private readonly sink: Writable, backlogMs = 0) {
    this.origin = performance.now() - backlogMs;
    this.sink.once('close', () => this.stop());
    this.fill(0);
    this.timer = setInterval(() => this.fill(120), 40);
  }

  /** Audio as it arrives from the source. */
  write(pcm: Buffer): void {
    if (this.stopped || this.sink.destroyed || !this.sink.writable) {
      return;
    }
    this.fill(120);
    const ahead = this.written - this.due();
    if (ahead > 500 * PCM_BYTES_PER_MS) {
      return; // far ahead of the clock: drop
    }
    this.sink.write(pcm);
    this.written += pcm.length;
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private due(): number {
    const bytes = Math.floor((performance.now() - this.origin) * PCM_BYTES_PER_MS);
    return bytes - (bytes % 2);
  }

  /** Pads with silence when the track is more than `slackMs` behind the clock. */
  private fill(slackMs: number): void {
    if (this.stopped || this.sink.destroyed || !this.sink.writable) {
      return;
    }
    const behind = this.due() - this.written;
    if (behind > slackMs * PCM_BYTES_PER_MS) {
      const silence = behind - (slackMs ? 20 * PCM_BYTES_PER_MS : 0);
      this.sink.write(Buffer.alloc(silence));
      this.written += silence;
    }
  }
}
