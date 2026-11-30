import type { CameraControllerOptions, DoorbellController, Service } from 'hap-nodejs';
import type { HomeKitAccessory } from '../../HomeKitHost';
import { extractHost, tokenizeFfmpegArgs } from '../hksv/ffmpegArgs';
import { PREBUFFER_MS, RecordingDelegate } from '../hksv/RecordingDelegate';
import { StreamingDelegate } from '../hksv/StreamingDelegate';
import type { IntercomContext } from '../IntercomContext';
import { ffmpegPath } from '../media/Ffmpeg';
import { MjpegSource } from '../media/MjpegSource';
import { IntercomAudio } from '../webrtc/IntercomAudio';

export type TwoWayAudioTemplateVars = Record<string, string>;

/** Where a camera's video comes from, and how its intercom is reached for audio. */
export interface CameraSource {
  streamUrl: string;
  snapshotUrl?: string;
  /** Basic auth as base64 `user:pass` ('' for none). */
  auth: string;
  /** What `{audio_host}` and the like stand for in the configured talkback arguments (an Intercom's SIP details). */
  twoWayVars?: TwoWayAudioTemplateVars;
  /** A Loxone Intercom (Gen 2)'s own address (`http://192.168.1.201`): its audio is reached there, over WebRTC. */
  intercomUrl?: string;
}

/** Whether two sources differ (a changed address, credentials or two-way target). */
function sameSource(a: CameraSource, b: CameraSource): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The services of the accessory the camera works with. */
export interface CameraServices {
  /** The accessory's Doorbell service: the camera is a video doorbell. */
  doorbell: Service;
  /** The motion sensor that triggers HKSV recordings, when there is one. */
  motion?: Service;
}

/**
 * An intercom's camera in HomeKit: live view with sound and talkback, snapshots, and
 * HomeKit Secure Video. It owns the one connection to the camera ({@link MjpegSource})
 * and the one call to the intercom ({@link IntercomAudio}) that all of those share,
 * and the HomeKit controller in front of them.
 */
export class CameraService {
  /** The camera's shared stream: snapshot motion reads it too. */
  readonly video: MjpegSource;
  readonly controller: DoorbellController;
  readonly streaming: StreamingDelegate;
  readonly recording?: RecordingDelegate;
  readonly audio?: IntercomAudio;

  private source: CameraSource;

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
    source: CameraSource,
    services: CameraServices,
  ) {
    const { hap, log, settings } = context;
    const label = `[${accessory.displayName}]`;
    const ffmpeg = (): string => ffmpegPath(settings.ffmpegPath);
    this.source = { ...source };

    this.video = new MjpegSource({ log, label, location: { url: source.streamUrl, auth: source.auth }, ffmpeg });

    // Sound: a Loxone Intercom (Gen 2) has its own, both ways; any other camera only talkback, where configured.
    const talkbackArguments = settings.twoWayAudioOutputArgs;
    if (settings.enableTwoWayAudio && source.intercomUrl) {
      this.audio = new IntercomAudio({
        log,
        label,
        baseUrl: () => this.source.intercomUrl,
        username: settings.username,
        token: () => context.communicationToken(),
      });
      log.info(`${label} Sound and talkback through the intercom (WebRTC).`);
    } else if (settings.enableTwoWayAudio && talkbackArguments) {
      log.info(`${label} Talkback through the configured ffmpeg arguments.`);
    } else if (settings.enableTwoWayAudio) {
      log.warn(`${label} Two-way audio is on, but this camera has none of its own: set Advanced.TwoWayAudioOutputArgs for it.`);
    }
    const customTalkback = !this.audio && settings.enableTwoWayAudio && talkbackArguments ? talkbackArguments : undefined;

    this.streaming = new StreamingDelegate({
      hap,
      log,
      label,
      source: this.video,
      audio: this.audio,
      talkbackArguments: customTalkback ? () => this.talkbackArguments(customTalkback) : undefined,
      snapshot: () => ({ url: this.source.snapshotUrl, auth: this.source.auth }),
      ffmpeg,
    });

    if (settings.enableHKSV) {
      this.recording = new RecordingDelegate({
        hap,
        log,
        label,
        source: this.video,
        audio: settings.recordAudio ? this.audio : undefined,
        ffmpeg,
        audioActive: () => this.recordingAudioActive(),
      });
    }

    this.controller = new hap.DoorbellController(this.controllerOptions(services, Boolean(this.audio || customTalkback)));
    this.streaming.controller = this.controller;
    accessory.configureController(this.controller);
    log.info(`${label} Camera at ${source.streamUrl}; HomeKit Secure Video ${this.recording ? 'on' : 'off'}.`);
  }

  /**
   * Points the camera at a new source (the intercom got a new address, say): the shared
   * stream moves there, and with it the prebuffer and every stream that runs.
   * Returns whether anything changed.
   */
  update(source: CameraSource): boolean {
    if (sameSource(this.source, source)) {
      return false;
    }
    this.source = { ...source };
    this.video.setLocation({ url: source.streamUrl, auth: source.auth });
    return true;
  }

  /** The source the camera reads now. */
  get current(): Readonly<CameraSource> {
    return this.source;
  }

  /** Ends the camera's streams, call and recordings for good. */
  dispose(): void {
    this.streaming.dispose();
    this.recording?.dispose();
    this.audio?.dispose();
    this.video.dispose();
  }

  /** Whether HomeKit wants sound in recordings (off until it says so). */
  recordingAudioActive(): boolean {
    // hap-nodejs keeps it on the recording management service (its documentation names the operating mode service).
    const RecordingAudioActive = this.context.hap.Characteristic.RecordingAudioActive;
    const management = this.controller.recordingManagement;
    for (const service of [management?.recordingManagementService, management?.operatingModeService]) {
      if (service?.testCharacteristic(RecordingAudioActive)) {
        return Boolean(service.getCharacteristic(RecordingAudioActive).value);
      }
    }
    return false;
  }

  private talkbackArguments(template: string): string[] {
    const host = extractHost(this.source.streamUrl) ?? '';
    let expanded = template.replace(/{camera_host}/g, host).replace(/{stream_url}/g, this.source.streamUrl);
    for (const [key, value] of Object.entries(this.source.twoWayVars ?? {})) {
      expanded = expanded.split(`{${key}}`).join(value);
    }
    return tokenizeFfmpegArgs(expanded);
  }

  /**
   * What HomeKit is told the camera can do. These lists are part of what HomeKit stores
   * with the camera: changing them makes it select its recording configuration anew.
   */
  private controllerOptions(
    services: CameraServices,
    twoWayAudio: boolean,
  ): CameraControllerOptions & { externalDoorbellService: Service } {
    const hap = this.context.hap;
    const resolutions: [number, number, number][] = [
      [320, 180, 30],
      [320, 240, 15], // Apple Watch
      [320, 240, 30],
      [480, 270, 30],
      [480, 360, 30],
      [640, 360, 30],
      [640, 480, 30],
      [1024, 768, 30],
      [1280, 720, 30],
    ];
    const profiles = [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH];
    const levels = [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0];

    return {
      cameraStreamCount: 5,
      delegate: this.streaming,
      externalDoorbellService: services.doorbell,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: { codec: { profiles, levels }, resolutions },
        audio: {
          twoWayAudio,
          codecs: [
            { type: hap.AudioStreamingCodecType.AAC_ELD, samplerate: hap.AudioStreamingSamplerate.KHZ_16 },
            { type: hap.AudioStreamingCodecType.OPUS, samplerate: hap.AudioStreamingSamplerate.KHZ_24 },
          ],
        },
      },
      ...(this.recording ? {
        recording: {
          delegate: this.recording,
          options: {
            // Motion comes with the linked sensor and the doorbell with the controller; named here too, as before.
            overrideEventTriggerOptions: [hap.EventTriggerOption.MOTION, hap.EventTriggerOption.DOORBELL],
            prebufferLength: PREBUFFER_MS,
            mediaContainerConfiguration: [{ type: hap.MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 }],
            video: { type: hap.VideoCodecType.H264, parameters: { profiles, levels }, resolutions },
            audio: { codecs: [{ type: hap.AudioRecordingCodecType.AAC_LC, samplerate: hap.AudioRecordingSamplerate.KHZ_32 }] },
          },
        },
      } : {}),
      // Linked to the recording management: this is the sensor HomeKit records on, and switches off with the camera.
      ...(services.motion ? { sensors: { motion: services.motion } } : {}),
    };
  }
}
