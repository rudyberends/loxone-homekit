import type { Hap, HostLogger, LoxoneHomeKitConfig } from '../HomeKitHost';

/**
 * Everything the intercom needs from the core, and nothing more. The intercom
 * (camera, HKSV, talkback) never sees the core itself: the core hands it this.
 */
export interface IntercomContext {
  /** The host's HAP, so services and the camera controller belong to the host's instance. */
  readonly hap: Hap;
  readonly log: HostLogger;
  readonly settings: IntercomSettings;
  /** The active Miniserver communication token (IntercomV2 talkback authenticates with it). */
  communicationToken(): string | undefined;
}

/** The plugin settings the intercom reads (see config.schema.json). */
export interface IntercomSettings {
  /** The Miniserver user: an IntercomV2 takes the same credentials for its stream and talkback. */
  readonly username: string;
  readonly password: string;
  /** HomeKit Secure Video recording, plus snapshot motion where no native motion sensor exists. */
  readonly enableHKSV: boolean;
  /**
   * Sound: a Loxone Intercom (Gen 2)'s microphone in live view and HomeKit's talkback
   * to its speaker; for another camera, talkback through {@link twoWayAudioOutputArgs}.
   */
  readonly enableTwoWayAudio: boolean;
  /** FFmpeg output args for two-way audio to a third-party camera. */
  readonly twoWayAudioOutputArgs?: string;
  /**
   * HKSV recordings carry the door's sound (a Loxone Intercom Gen 2 with two-way audio on).
   * Each recording then opens a call to the intercom; off, recordings have a silent track.
   */
  readonly recordAudio: boolean;
  /** The ffmpeg to run, when not the one @homebridge/camera-utils brings. */
  readonly ffmpegPath?: string;
  /** A snapshot-motion event also rings the doorbell. */
  readonly motionTriggersDoorbell: boolean;
  /** No longer used: motion is told by comparing pictures, not their sizes. Kept so existing configs stay valid. */
  readonly jpegHeaderSize: number;
}

/** Reads the intercom's settings from the plugin config. */
export function intercomSettings(config: LoxoneHomeKitConfig): IntercomSettings {
  const advanced = config.Advanced ?? {};
  return {
    username: config.username ?? '',
    password: config.password ?? '',
    enableHKSV: Boolean(config.enableHKSV),
    enableTwoWayAudio: Boolean(advanced.EnableTwoWayAudio),
    twoWayAudioOutputArgs: advanced.TwoWayAudioOutputArgs || undefined,
    recordAudio: Boolean(advanced.RecordingAudio),
    ffmpegPath: advanced.FfmpegPath || undefined,
    motionTriggersDoorbell: Boolean(advanced.MotionTriggersDoorbell),
    jpegHeaderSize: advanced.JpegHeaderSize ?? 623,
  };
}
