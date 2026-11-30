import type {
  CameraRecordingConfiguration,
  CameraRecordingDelegate,
  HDSProtocolSpecificErrorReason,
  RecordingPacket,
} from 'hap-nodejs';
import type { Hap, HostLogger } from '../../HomeKitHost';
import { ffmpegEncoders, FfmpegProcess } from '../media/Ffmpeg';
import { Fmp4Segmenter } from '../media/fmp4';
import { FramePump, MjpegSource } from '../media/MjpegSource';
import { PCM_RATE, PcmClock } from '../media/pcm';
import type { IntercomAudio, IntercomAudioLine } from '../webrtc/IntercomAudio';

/** What HomeKit is told the camera keeps from before an event (hap-nodejs: at least 4000). */
export const PREBUFFER_MS = 4000;
/** Kept on top of the prebuffer, so a recording that starts a moment late still has all of it. */
const PREBUFFER_MARGIN_MS = 1500;
/** The first segment must come about this fast, or HomeKit gives up on the recording. */
const FIRST_SEGMENT_TIMEOUT_MS = 8000;
/** A recording nobody closes ends by itself. */
const MAX_RECORDING_MS = 5 * 60 * 1000;

export interface RecordingDelegateOptions {
  hap: Hap;
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  source: MjpegSource;
  /** The intercom's audio, when recordings are to have the door's sound. Without it the track is silent. */
  audio?: IntercomAudio;
  ffmpeg: () => string;
  /** Whether HomeKit wants sound in recordings right now (the RecordingAudioActive characteristic). */
  audioActive: () => boolean;
}

interface Recording {
  streamId: number;
  closed: boolean;
  /** Wakes the generator: a segment arrived, ffmpeg ended, or the stream was closed. */
  wake: () => void;
  stop: () => void;
}

/**
 * HomeKit Secure Video for a camera that sends JPEGs.
 *
 * While recording is on, the camera's shared stream is held open and its last seconds
 * of JPEGs are kept: that is the prebuffer, and it costs no encoding. When HomeKit asks
 * for a recording, one ffmpeg encodes those JPEGs and the live ones after them into
 * fragmented MP4 with the configuration HomeKit selected: the initialization segment
 * first, then a fragment per key frame interval, each starting on a key frame.
 */
export class RecordingDelegate implements CameraRecordingDelegate {
  private readonly log: HostLogger;
  private readonly label: string;
  private configuration?: CameraRecordingConfiguration;
  private active = false;
  private releaseSource?: () => void;
  private recording?: Recording;
  private disposed = false;

  constructor(private readonly options: RecordingDelegateOptions) {
    this.log = options.log;
    this.label = options.label;
  }

  /** Whether the prebuffer is being kept. */
  get prebuffering(): boolean {
    return this.releaseSource !== undefined;
  }

  updateRecordingActive(active: boolean): void {
    this.active = active;
    this.log.info(`${this.label} HomeKit Secure Video recording is ${active ? 'on' : 'off'}.`);
    this.updatePrebuffer();
  }

  updateRecordingConfiguration(configuration: CameraRecordingConfiguration | undefined): void {
    // A recording that runs keeps the configuration it started with: it read it once.
    this.configuration = configuration;
    if (configuration) {
      const [width, height, fps] = configuration.videoCodec.resolution;
      this.log.debug(
        `${this.label} HKSV configuration: ${width}x${height}@${fps}, ${configuration.videoCodec.parameters.bitRate} kbps, ` +
        `fragments of ${configuration.mediaContainerConfiguration.fragmentLength} ms.`,
      );
    }
    this.updatePrebuffer();
  }

  async *handleRecordingStreamRequest(streamId: number, signal?: AbortSignal): AsyncGenerator<RecordingPacket> {
    const configuration = this.configuration;
    if (!configuration || this.disposed) {
      this.log.warn(`${this.label} HomeKit asked for a recording, but selected no recording configuration.`);
      yield END_OF_STREAM;
      return;
    }

    this.recording?.stop();
    const recording: Recording = { streamId, closed: false, wake: () => undefined, stop: () => undefined };
    recording.stop = () => {
      recording.closed = true;
      recording.wake();
    };
    this.recording = recording;
    signal?.addEventListener('abort', recording.stop, { once: true });

    const started = Date.now();
    let fragments = 0;
    let session: EncoderSession | undefined;

    try {
      session = await this.startEncoder(configuration, recording);
      this.log.info(`${this.label} HKSV recording started (${session.description}).`);

      let initialized = false;
      for (;;) {
        const segment = await session.next(initialized ? session.fragmentMs * 2 + 2000 : FIRST_SEGMENT_TIMEOUT_MS);
        if (recording.closed) {
          return; // HomeKit closed the stream: nothing more is sent
        }
        if (!segment) {
          this.log.warn(`${this.label} HKSV recording ended early: ${session.failure()}`);
          yield END_OF_STREAM;
          return;
        }
        if (segment.kind === 'init') {
          initialized = true;
          yield { data: segment.data, isLast: false };
          continue;
        }
        fragments++;
        const isLast = Date.now() - started > MAX_RECORDING_MS;
        yield { data: segment.data, isLast };
        if (isLast) {
          this.log.info(`${this.label} HKSV recording reached its maximum length.`);
          return;
        }
      }
    } catch (error) {
      if (recording.closed) {
        return;
      }
      this.log.error(`${this.label} HKSV recording failed: ${(error as Error).message}`);
      yield END_OF_STREAM;
    } finally {
      signal?.removeEventListener('abort', recording.stop);
      recording.closed = true;
      session?.close();
      if (this.recording === recording) {
        this.recording = undefined;
      }
      const seconds = Math.round((Date.now() - started) / 1000);
      this.log.info(`${this.label} HKSV recording ended: ${fragments} fragment${fragments === 1 ? '' : 's'} in ${seconds} s.`);
    }
  }

  /** HomeKit has the whole recording: the last fragment was acknowledged. */
  acknowledgeStream(streamId: number): void {
    this.close(streamId);
  }

  closeRecordingStream(streamId: number, reason: HDSProtocolSpecificErrorReason | undefined): void {
    // 0 is NORMAL; undefined is the connection to the home hub closing.
    if (reason !== undefined && reason !== 0) {
      this.log.warn(`${this.label} HomeKit closed the recording: ${CLOSE_REASONS[reason] ?? reason}.`);
    }
    this.close(streamId);
  }

  /** Ends the recording and the prebuffer for good (the accessory is gone, or the host stops). */
  dispose(): void {
    this.disposed = true;
    this.recording?.stop();
    this.updatePrebuffer();
  }

  private close(streamId: number): void {
    if (this.recording?.streamId === streamId) {
      this.recording.stop();
    }
  }

  /** The prebuffer is kept exactly while HomeKit has recording on and has selected a configuration. */
  private updatePrebuffer(): void {
    const wanted = this.active && this.configuration !== undefined && !this.disposed;
    if (wanted && !this.releaseSource) {
      this.options.source.keepHistory(PREBUFFER_MS + PREBUFFER_MARGIN_MS);
      this.releaseSource = this.options.source.hold();
      this.log.debug(`${this.label} HKSV prebuffer on.`);
    } else if (!wanted && this.releaseSource) {
      this.releaseSource();
      this.releaseSource = undefined;
      this.options.source.keepHistory(0);
      this.log.debug(`${this.label} HKSV prebuffer off.`);
    }
  }

  private async startEncoder(configuration: CameraRecordingConfiguration, recording: Recording): Promise<EncoderSession> {
    const { source } = this.options;
    const path = this.options.ffmpeg();
    const encoders = await ffmpegEncoders(path);
    // The prebuffer has a picture already; a camera that is just (re)connecting gets a moment.
    await Promise.race([
      source.fresh(PREBUFFER_MS + PREBUFFER_MARGIN_MS, 5000),
      new Promise<void>((resolve) => (recording.wake = resolve)),
    ]);
    if (recording.closed) {
      throw new Error('closed');
    }

    const fps = clamp(Math.min(configuration.videoCodec.resolution[2] || 30, Math.round(source.frameRate)), 5, 30);
    const withAudio = this.options.audioActive();
    const args = recordingArguments(configuration, fps, withAudio, encoders, this.options.hap);

    const label = `${this.label} [hksv]`;
    const ffmpeg = new FfmpegProcess({ path, args, log: this.log, label, extraInputs: withAudio ? 1 : 0 });
    const segmenter = new Fmp4Segmenter();
    const segments: Array<{ kind: 'init' | 'fragment'; data: Buffer }> = [];
    let ended = false;
    let failure = '';

    ffmpeg.stdout.on('data', (chunk: Buffer) => {
      try {
        segments.push(...segmenter.push(chunk));
      } catch (error) {
        failure = (error as Error).message;
        ended = true;
      }
      recording.wake();
    });
    void ffmpeg.exited.then(() => {
      ended = true;
      recording.wake();
    });

    const pump = new FramePump({ source, sink: ffmpeg.stdin, fps, backlogMs: PREBUFFER_MS });
    let clock: PcmClock | undefined;
    let line: IntercomAudioLine | undefined;
    if (withAudio) {
      clock = new PcmClock(ffmpeg.input(3), PREBUFFER_MS);
      line = this.options.audio?.open((pcm) => clock?.write(pcm));
    }

    const [width, height] = configuration.videoCodec.resolution;
    return {
      description: `${width}x${height}@${fps}, ${withAudio ? (line ? 'with the door\'s sound' : 'silent track') : 'no sound'}`,
      fragmentMs: configuration.mediaContainerConfiguration.fragmentLength,
      failure: () => failure || ffmpeg.lastError() || 'the encoder stopped',
      next: (timeoutMs) => new Promise((resolve) => {
        const settle = (): void => {
          if (segments.length) {
            done(segments.shift());
          } else if (ended || recording.closed) {
            done(undefined);
          }
        };
        const done = (segment: { kind: 'init' | 'fragment'; data: Buffer } | undefined): void => {
          clearTimeout(timer);
          recording.wake = () => undefined;
          resolve(segment);
        };
        const timer = setTimeout(() => {
          failure = failure || `no video from the encoder for ${Math.round(timeoutMs / 1000)} s (${ffmpeg.lastError() || 'no output'})`;
          done(undefined);
        }, timeoutMs);
        recording.wake = settle;
        settle();
      }),
      close: () => {
        pump.stop();
        clock?.stop();
        line?.release();
        ffmpeg.kill();
      },
    };
  }
}

/** hap-nodejs' HDSProtocolSpecificErrorReason, by number. */
const CLOSE_REASONS = [
  'normal', 'not allowed', 'busy', 'cancelled', 'unsupported',
  'unexpected failure', 'timeout', 'bad data', 'protocol error', 'invalid configuration',
];

interface EncoderSession {
  description: string;
  fragmentMs: number;
  /** The next segment; undefined when the encoder ended, the stream was closed, or nothing came in time. */
  next(timeoutMs: number): Promise<{ kind: 'init' | 'fragment'; data: Buffer } | undefined>;
  failure(): string;
  close(): void;
}

/**
 * Ends a stream that has no (further) fragment to give. The packet carries one byte:
 * hap-nodejs before 2.3.1 sends nothing at all for an empty last packet, and HomeKit
 * would wait for an end that never comes.
 */
const END_OF_STREAM: RecordingPacket = { data: Buffer.alloc(1), isLast: true };

/** ffmpeg's arguments for an HKSV recording: JPEGs on stdin (and PCM on pipe:3) to fragmented MP4 on stdout. */
export function recordingArguments(
  configuration: CameraRecordingConfiguration,
  fps: number,
  withAudio: boolean,
  encoders: ReadonlySet<string>,
  hap: Pick<Hap, 'H264Profile' | 'H264Level' | 'AudioRecordingCodecType' | 'AudioRecordingSamplerate'>,
): string[] {
  const video = configuration.videoCodec;
  const [width, height] = video.resolution;
  const fragmentMs = configuration.mediaContainerConfiguration.fragmentLength || 4000;
  // A fragment starts on a key frame and may not be longer than HomeKit selected.
  const keyFrameMs = Math.min(video.parameters.iFrameInterval || fragmentMs, fragmentMs);
  const gop = Math.max(1, Math.round((fps * keyFrameMs) / 1000));
  const bitrate = clamp(Math.round(video.parameters.bitRate || 2000), 200, 10_000);

  const profile = h264Profile(hap, video.parameters.profile);
  const level = h264Level(hap, video.parameters.level);

  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostats',
    // The format and rate are given: nothing to probe for, so the first fragment is not kept waiting.
    '-probesize', '32', '-analyzeduration', '0',
    '-f', 'mjpeg', '-framerate', `${fps}`, '-i', 'pipe:0',
  ];
  if (withAudio) {
    args.push('-f', 's16le', '-ar', `${PCM_RATE}`, '-ac', '1', '-i', 'pipe:3', '-map', '0:v:0', '-map', '1:a:0');
  } else {
    args.push('-map', '0:v:0', '-an');
  }

  args.push(
    '-codec:v', 'libx264',
    '-preset', 'veryfast',
    ...(profile ? ['-profile:v', profile] : []),
    ...(level ? ['-level:v', level] : []),
    '-filter:v', videoFilter(width, height),
    '-r', `${fps}`, // unprobed, the input's rate is not known to the encoder: say it
    '-pix_fmt', 'yuv420p',
    '-color_range', 'tv',
    '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
    '-g', `${gop}`, '-keyint_min', `${gop}`, '-sc_threshold', '0', '-bf', '0',
    '-force_key_frames', `expr:gte(t,n_forced*${keyFrameMs / 1000})`,
  );

  if (withAudio) {
    const audio = configuration.audioCodec;
    const eld = audio.type === hap.AudioRecordingCodecType.AAC_ELD;
    const rate = {
      [hap.AudioRecordingSamplerate.KHZ_8]: 8, [hap.AudioRecordingSamplerate.KHZ_16]: 16, [hap.AudioRecordingSamplerate.KHZ_24]: 24,
      [hap.AudioRecordingSamplerate.KHZ_32]: 32, [hap.AudioRecordingSamplerate.KHZ_44_1]: 44.1, [hap.AudioRecordingSamplerate.KHZ_48]: 48,
    }[audio.samplerate as number] ?? 32;
    if (encoders.has('libfdk_aac')) {
      args.push('-codec:a', 'libfdk_aac', '-profile:a', eld ? 'aac_eld' : 'aac_low');
    } else {
      args.push('-codec:a', 'aac'); // AAC-LC, which is what is advertised
    }
    args.push('-ar', `${rate}k`, '-ac', `${audio.audioChannels || 1}`, '-b:a', `${clamp(audio.bitrate || 48, 24, 128)}k`);
  }

  args.push(
    '-max_muxing_queue_size', '1024',
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-flush_packets', '1',
    '-f', 'mp4', 'pipe:1',
  );
  return args;
}

export function h264Profile(hap: Pick<Hap, 'H264Profile'>, profile: number): string | undefined {
  return { [hap.H264Profile.BASELINE]: 'baseline', [hap.H264Profile.MAIN]: 'main', [hap.H264Profile.HIGH]: 'high' }[profile];
}

export function h264Level(hap: Pick<Hap, 'H264Level'>, level: number): string | undefined {
  return { [hap.H264Level.LEVEL3_1]: '3.1', [hap.H264Level.LEVEL3_2]: '3.2', [hap.H264Level.LEVEL4_0]: '4.0' }[level];
}

/**
 * Scales to fit within the size asked (never up), with even sides, and brings the
 * JPEGs' full-range colours to the limited range H.264 players expect.
 */
export function videoFilter(width: number, height: number): string {
  const w = clamp(Math.round(width || 1280), 64, 3840);
  const h = clamp(Math.round(height || 720), 64, 2160);
  return `scale=w='min(${w},iw)':h='min(${h},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=pc:out_range=tv`;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
