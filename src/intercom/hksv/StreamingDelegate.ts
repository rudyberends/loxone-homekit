import type { ReturnAudioTranscoder, RtpSplitter } from '@homebridge/camera-utils';
import { createSocket, Socket } from 'dgram';
import type {
  CameraController,
  CameraStreamingDelegate,
  PrepareStreamCallback,
  PrepareStreamRequest,
  PrepareStreamResponse,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamingRequest,
  StreamRequestCallback,
} from 'hap-nodejs';
import { get as httpGet } from 'http';
import { get as httpsGet } from 'https';
import type { Readable } from 'stream';
import type { Hap, HostLogger } from '../../HomeKitHost';
import { cameraUtils, ffmpegEncoders, FfmpegProcess } from '../media/Ffmpeg';
import { FramePump, MjpegSource } from '../media/MjpegSource';
import { PCM_RATE, PcmClock } from '../media/pcm';
import type { IntercomAudio, IntercomAudioLine } from '../webrtc/IntercomAudio';
import { h264Level, h264Profile, videoFilter } from './RecordingDelegate';

export interface StreamingDelegateOptions {
  hap: Hap;
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  source: MjpegSource;
  /** The intercom's own audio (a Loxone Intercom Gen 2): its microphone to HomeKit, HomeKit's talkback to its speaker. */
  audio?: IntercomAudio;
  /** For a camera without that: ffmpeg output arguments that take HomeKit's talkback to it. */
  talkbackArguments?: () => string[];
  /** A still picture over HTTP, where the camera has one, and its Basic auth. */
  snapshot: () => { url?: string; auth: string };
  ffmpeg: () => string;
}

interface PreparedSession {
  address: string;
  ipv6: boolean;
  videoPort: number;
  videoReturnPort: number;
  videoSrtp: Buffer;
  videoSsrc: number;
  audioPort: number;
  audioReturnPort: number;
  audioSrtpKey: Buffer;
  audioSrtpSalt: Buffer;
  audioSsrc: number;
  returnSplitter?: RtpSplitter;
}

interface LiveSession {
  closers: Array<() => void>;
  watchdog?: NodeJS.Timeout;
}

/** HomeKit asks for less than a doorbell picture needs (299 kbit/s at 720p): these are the least that is sent, in kbit/s. */
const BITRATE_FLOOR: Array<[pixels: number, kbps: number]> = [
  [1920 * 1080, 2500],
  [1280 * 720, 1500],
  [640 * 360, 600],
  [0, 300],
];
/** A viewer that sends no RTCP for this long is gone. */
const VIEWER_TIMEOUT_MS = 15_000;
const SNAPSHOT_MAX_AGE_MS = 3000;
const SNAPSHOT_TIMEOUT_MS = 4500;

/**
 * Live view and snapshots for a camera that sends JPEGs: per viewer one ffmpeg that
 * encodes the camera's shared stream to H.264 over SRTP as HomeKit asked for it, plus,
 * with a Loxone intercom's audio, its microphone to the viewer and the viewer's
 * talkback to its speaker.
 */
export class StreamingDelegate implements CameraStreamingDelegate {
  /** Set once the controller exists: it is what ends a session HomeKit did not end. */
  controller?: CameraController;

  private readonly hap: Hap;
  private readonly log: HostLogger;
  private readonly label: string;
  private readonly prepared = new Map<string, PreparedSession>();
  private readonly sessions = new Map<string, LiveSession>();
  private lastSnapshot?: Buffer;
  private snapshotInFlight?: Promise<Buffer>;
  private disposed = false;

  constructor(private readonly options: StreamingDelegateOptions) {
    this.hap = options.hap;
    this.log = options.log;
    this.label = options.label;
  }

  /** How many viewers are watching. */
  get viewers(): number {
    return this.sessions.size;
  }

  /** Ends every stream for good (the accessory is gone, or the host stops). */
  dispose(): void {
    this.disposed = true;
    for (const sessionId of [...this.sessions.keys()]) {
      this.stopStream(sessionId);
    }
    for (const session of this.prepared.values()) {
      session.returnSplitter?.close();
    }
    this.prepared.clear();
  }

  // --- Snapshots -------------------------------------------------------------------------------

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    this.snapshot().then(
      (jpeg) => callback(undefined, jpeg),
      (error: Error) => {
        // An old picture is better than none: the tile keeps its image while the camera is away.
        if (this.lastSnapshot) {
          this.log.debug(`${this.label} Snapshot failed (${error.message}); the last one is shown.`);
          callback(undefined, this.lastSnapshot);
        } else {
          this.log.warn(`${this.label} No snapshot: ${error.message}`);
          callback(error);
        }
      },
    );
  }

  /** A current picture: off the stream when it runs, else over HTTP where the camera has a still, else by opening the stream. */
  snapshot(): Promise<Buffer> {
    const running = this.options.source.latest(SNAPSHOT_MAX_AGE_MS);
    if (running) {
      this.lastSnapshot = running.jpeg;
      return Promise.resolve(running.jpeg);
    }
    if (!this.snapshotInFlight) {
      const { url, auth } = this.options.snapshot();
      const still = url ? fetchJpeg(url, auth, SNAPSHOT_TIMEOUT_MS) : Promise.reject(new Error('no still'));
      this.snapshotInFlight = still
        .catch(() => this.options.source.fresh(SNAPSHOT_MAX_AGE_MS, SNAPSHOT_TIMEOUT_MS).then((frame) => frame.jpeg))
        .then((jpeg) => (this.lastSnapshot = jpeg))
        .finally(() => {
          this.snapshotInFlight = undefined;
        });
    }
    return this.snapshotInFlight;
  }

  // --- Live streams ----------------------------------------------------------------------------

  async prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): Promise<void> {
    let returnSplitter: RtpSplitter | undefined;
    try {
      const utils = cameraUtils();
      const ipv6 = request.addressVersion === 'ipv6';
      const [videoReturnPort] = await utils.reservePorts({ count: 1, type: 'udp' });
      let audioReturnPort: number;
      if (this.options.audio || this.options.talkbackArguments) {
        // HomeKit's talkback arrives on the port it also sends its audio RTCP to: the splitter tells them apart.
        returnSplitter = new utils.RtpSplitter();
        audioReturnPort = await returnSplitter.portPromise;
      } else {
        [audioReturnPort] = await utils.reservePorts({ count: 1, type: 'udp' });
      }

      const videoSsrc = this.hap.CameraController.generateSynchronisationSource();
      const audioSsrc = this.hap.CameraController.generateSynchronisationSource();
      this.prepared.set(request.sessionID, {
        address: request.targetAddress,
        ipv6,
        videoPort: request.video.port,
        videoReturnPort,
        videoSrtp: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
        videoSsrc,
        audioPort: request.audio.port,
        audioReturnPort,
        audioSrtpKey: request.audio.srtp_key,
        audioSrtpSalt: request.audio.srtp_salt,
        audioSsrc,
        returnSplitter,
      });

      const response: PrepareStreamResponse = {
        video: { port: videoReturnPort, ssrc: videoSsrc, srtp_key: request.video.srtp_key, srtp_salt: request.video.srtp_salt },
        audio: { port: audioReturnPort, ssrc: audioSsrc, srtp_key: request.audio.srtp_key, srtp_salt: request.audio.srtp_salt },
      };
      callback(undefined, response);
    } catch (error) {
      returnSplitter?.close();
      this.log.error(`${this.label} Could not prepare a live stream: ${(error as Error).message}`);
      callback(error as Error);
    }
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    switch (request.type) {
      case this.hap.StreamRequestTypes.START:
        this.startStream(request as StartStreamRequest).then(() => callback(), (error: Error) => {
          this.log.error(`${this.label} Live stream did not start: ${error.message}`);
          this.stopStream(request.sessionID);
          callback(error);
        });
        break;
      case this.hap.StreamRequestTypes.RECONFIGURE:
        // HomeKit adapts to the network by asking for another bitrate; the stream keeps what it started with.
        this.log.debug(`${this.label} Live stream reconfiguration asked for; kept as it is.`);
        callback();
        break;
      case this.hap.StreamRequestTypes.STOP:
        this.stopStream(request.sessionID);
        callback();
        break;
    }
  }

  private async startStream(request: StartStreamRequest): Promise<void> {
    const prepared = this.prepared.get(request.sessionID);
    if (!prepared || this.disposed) {
      throw new Error('the session was not prepared');
    }
    this.prepared.delete(request.sessionID);

    const session: LiveSession = { closers: [] };
    this.sessions.set(request.sessionID, session);
    if (prepared.returnSplitter) {
      const splitter = prepared.returnSplitter;
      session.closers.push(() => splitter.close());
    }

    const path = this.options.ffmpeg();
    const { source } = this.options;
    const video = request.video;
    const fps = clamp(Math.min(video.fps || 30, Math.round(source.frameRate)), 5, 30);
    const width = video.width || 1280;
    const height = video.height || 720;
    const floor = BITRATE_FLOOR.find(([pixels]) => width * height >= pixels)![1];
    const bitrate = Math.max(video.max_bit_rate || 0, floor);
    const target = `srtp://${prepared.ipv6 ? `[${prepared.address}]` : prepared.address}`;
    const profile = h264Profile(this.hap, video.profile);
    const level = h264Level(this.hap, video.level);

    const ffmpeg = new FfmpegProcess({
      path,
      label: `${this.label} [live]`,
      log: this.log,
      args: [
        '-hide_banner', '-loglevel', 'error', '-nostats',
        // The format and rate are given: nothing to probe for (probing costs a second before the first picture).
        // No `-fflags nobuffer` with it: together they leave the encoder with hardly any frames.
        '-probesize', '32', '-analyzeduration', '0',
        '-f', 'mjpeg', '-framerate', `${fps}`, '-i', 'pipe:0',
        '-an', '-sn', '-dn',
        '-codec:v', 'libx264',
        '-preset', 'veryfast', '-tune', 'zerolatency',
        ...(profile ? ['-profile:v', profile] : []),
        ...(level ? ['-level:v', level] : []),
        '-filter:v', videoFilter(width, height),
        '-r', `${fps}`, // unprobed, the input's rate is not known to the encoder: say it
        '-pix_fmt', 'yuv420p',
        '-color_range', 'tv',
        '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
        // A key frame every two seconds: a viewer that lost packets has a picture again soon.
        '-g', `${fps * 2}`, '-keyint_min', `${fps * 2}`, '-sc_threshold', '0', '-bf', '0',
        '-payload_type', `${video.pt}`,
        '-ssrc', `${prepared.videoSsrc}`,
        '-f', 'rtp',
        '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
        '-srtp_out_params', prepared.videoSrtp.toString('base64'),
        `${target}:${prepared.videoPort}?rtcpport=${prepared.videoPort}&pkt_size=${video.mtu > 0 ? video.mtu : 1316}`,
      ],
    });
    const pump = new FramePump({ source, sink: ffmpeg.stdin, fps });
    session.closers.push(() => pump.stop(), () => ffmpeg.kill());
    void ffmpeg.exited.then((exit) => {
      if (!exit.expected && this.sessions.get(request.sessionID) === session) {
        this.endStream(request.sessionID);
      }
    });

    this.watchViewer(request.sessionID, session, prepared);
    this.log.info(`${this.label} Live stream started: ${width}x${height}@${fps}, ${bitrate} kbit/s.`);

    if (this.options.audio) {
      await this.startIntercomAudio(session, prepared, request, path, this.options.audio);
    } else if (this.options.talkbackArguments) {
      this.startTalkback(session, prepared, request, path, this.options.talkbackArguments());
    }
  }

  /** The intercom's microphone to the viewer, and the viewer's talkback to the intercom's speaker. */
  private async startIntercomAudio(
    session: LiveSession,
    prepared: PreparedSession,
    request: StartStreamRequest,
    path: string,
    audio: IntercomAudio,
  ): Promise<void> {
    const encoder = audioEncoderArguments(request, await ffmpegEncoders(path), this.hap);
    if (this.sessions.get(request.sessionID) !== session) {
      return; // stopped meanwhile
    }

    let clock: PcmClock | undefined;

    if (encoder) {
      const target = `srtp://${prepared.ipv6 ? `[${prepared.address}]` : prepared.address}`;
      const ffmpeg = new FfmpegProcess({
        path,
        label: `${this.label} [live audio]`,
        log: this.log,
        args: [
          '-hide_banner', '-loglevel', 'error', '-nostats',
          '-probesize', '32', '-analyzeduration', '0',
          '-f', 's16le', '-ar', `${PCM_RATE}`, '-ac', '1', '-i', 'pipe:0',
          '-vn', '-sn', '-dn',
          ...encoder,
          '-payload_type', `${request.audio.pt}`,
          '-ssrc', `${prepared.audioSsrc}`,
          '-f', 'rtp',
          '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
          '-srtp_out_params', Buffer.concat([prepared.audioSrtpKey, prepared.audioSrtpSalt]).toString('base64'),
          `${target}:${prepared.audioPort}?rtcpport=${prepared.audioPort}&pkt_size=188`,
        ],
      });
      const pcm = new PcmClock(ffmpeg.stdin);
      clock = pcm;
      session.closers.push(() => pcm.stop(), () => ffmpeg.kill());
    } else {
      this.log.warn(`${this.label} This ffmpeg cannot encode the audio HomeKit asked for (AAC-ELD needs libfdk_aac): no sound.`);
    }

    const opened: IntercomAudioLine = audio.open((pcm) => clock?.write(pcm));
    session.closers.push(() => opened.release());

    // Talkback: HomeKit's audio, decoded to PCM, to the intercom's speaker.
    const pcmOutput = ['-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', `${PCM_RATE}`, 'pipe:1'];
    const transcoder = this.returnTranscoder(prepared, request, path, pcmOutput);
    if (!transcoder) {
      return;
    }
    session.closers.push(() => transcoder.stop());
    transcoder.start().then(() => {
      const stdout = (transcoder as unknown as { ffmpegProcess?: { ff?: { stdout?: Readable } } }).ffmpegProcess?.ff?.stdout;
      if (!stdout) {
        this.log.warn(`${this.label} Talkback is not available: the return audio cannot be read.`);
        return;
      }
      stdout.on('data', (pcm: Buffer) => opened.speak(pcm));
    }, (error: Error) => {
      this.log.warn(`${this.label} Talkback did not start: ${error.message}`);
    });
  }

  /** Talkback to a camera that is no Loxone intercom: HomeKit's audio through ffmpeg to wherever the arguments send it. */
  private startTalkback(
    session: LiveSession,
    prepared: PreparedSession,
    request: StartStreamRequest,
    path: string,
    output: string[],
  ): void {
    if (!output.length) {
      return;
    }
    const transcoder = this.returnTranscoder(prepared, request, path, output);
    if (!transcoder) {
      return;
    }
    session.closers.push(() => transcoder.stop());
    transcoder.start().catch((error: Error) => {
      this.log.warn(`${this.label} Talkback did not start: ${error.message}`);
    });
  }

  private returnTranscoder(
    prepared: PreparedSession,
    request: StartStreamRequest,
    path: string,
    outputArgs: string[],
  ): ReturnAudioTranscoder | undefined {
    if (!prepared.returnSplitter) {
      return undefined;
    }
    try {
      return new (cameraUtils().ReturnAudioTranscoder)({
        ffmpegPath: path,
        logger: {
          error: (message: string) => this.log.debug(`${this.label} [talkback] ${message}`),
          info: (message: string) => this.log.debug(`${this.label} [talkback] ${message}`),
        },
        logLabel: `${this.label} talkback`,
        outputArgs,
        returnAudioSplitter: prepared.returnSplitter,
        prepareStreamRequest: {
          targetAddress: prepared.address,
          addressVersion: prepared.ipv6 ? 'ipv6' : 'ipv4',
          audio: { srtp_key: prepared.audioSrtpKey, srtp_salt: prepared.audioSrtpSalt },
        },
        incomingAudioOptions: { ssrc: prepared.audioSsrc, rtcpPort: prepared.audioPort },
        startStreamRequest: {
          audio: {
            codec: request.audio.codec,
            channel: request.audio.channel,
            sample_rate: request.audio.sample_rate,
            pt: request.audio.pt,
          },
        },
      });
    } catch (error) {
      this.log.warn(`${this.label} Talkback is not available: ${(error as Error).message}`);
      return undefined;
    }
  }

  /**
   * A viewer reports on the video it gets (RTCP) for as long as it watches. One that
   * stops reporting is gone without saying so (out of range, the app killed): its
   * stream ends, or ffmpeg would encode for nobody.
   */
  private watchViewer(sessionId: string, session: LiveSession, prepared: PreparedSession): void {
    const socket: Socket = createSocket(prepared.ipv6 ? 'udp6' : 'udp4');
    const arm = (): void => {
      if (session.watchdog) {
        clearTimeout(session.watchdog);
      }
      session.watchdog = setTimeout(() => {
        this.log.info(`${this.label} The viewer is gone; ending its live stream.`);
        this.endStream(sessionId);
      }, VIEWER_TIMEOUT_MS);
    };
    socket.on('message', arm);
    socket.on('error', (error) => this.log.debug(`${this.label} Viewer watch: ${error.message}`));
    socket.bind(prepared.videoReturnPort);
    arm();
    session.closers.push(() => {
      if (session.watchdog) {
        clearTimeout(session.watchdog);
      }
      try {
        socket.close();
      } catch {
        // Not bound yet, or closed already.
      }
    });
  }

  /** Ends a stream HomeKit did not end itself, and tells HomeKit. */
  private endStream(sessionId: string): void {
    if (!this.sessions.has(sessionId)) {
      return;
    }
    this.stopStream(sessionId);
    try {
      this.controller?.forceStopStreamingSession(sessionId);
    } catch (error) {
      this.log.debug(`${this.label} Ending the session: ${(error as Error).message}`);
    }
  }

  private stopStream(sessionId: string): void {
    const prepared = this.prepared.get(sessionId);
    if (prepared) {
      prepared.returnSplitter?.close();
      this.prepared.delete(sessionId);
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    this.sessions.delete(sessionId);
    for (const close of session.closers.splice(0)) {
      try {
        close();
      } catch (error) {
        this.log.debug(`${this.label} Closing a live stream: ${(error as Error).message}`);
      }
    }
    this.log.info(`${this.label} Live stream stopped.`);
  }
}

/** ffmpeg's encoder arguments for the audio HomeKit asked for, or undefined when this ffmpeg cannot make it. */
export function audioEncoderArguments(
  request: Pick<StartStreamRequest, 'audio'>,
  encoders: ReadonlySet<string>,
  hap: Pick<Hap, 'AudioStreamingCodecType'>,
): string[] | undefined {
  const { codec, sample_rate: sampleRate, channel, max_bit_rate: maxBitrate, packet_time: packetTime } = request.audio;
  // The enum's values are the kilohertz themselves (8, 16, 24).
  const rate = [8, 16, 24].includes(sampleRate) ? sampleRate : 16;
  const common = ['-ar', `${rate}k`, '-ac', `${Math.max(1, channel || 1)}`, '-b:a', `${Math.max(16, Math.round(maxBitrate || 24))}k`];

  if (codec === hap.AudioStreamingCodecType.AAC_ELD) {
    return encoders.has('libfdk_aac')
      ? ['-codec:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header', ...common]
      : undefined;
  }
  if (codec === hap.AudioStreamingCodecType.OPUS) {
    return encoders.has('libopus')
      ? ['-codec:a', 'libopus', '-application', 'lowdelay', '-frame_duration', `${packetTime || 20}`, ...common]
      : undefined;
  }
  return undefined;
}

function fetchJpeg(url: string, auth: string, timeoutMs: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const headers: Record<string, string> = auth ? { Authorization: `Basic ${auth}` } : {};
    const request = (url.toLowerCase().startsWith('https:') ? httpsGet : httpGet)(url, { headers, timeout: timeoutMs }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.once('end', () => {
        const jpeg = Buffer.concat(chunks);
        if (jpeg.length > 2 && jpeg[0] === 0xff && jpeg[1] === 0xd8) {
          resolve(jpeg);
        } else {
          reject(new Error('not a JPEG'));
        }
      });
      response.once('error', reject);
    });
    request.once('timeout', () => request.destroy(new Error('timeout')));
    request.once('error', reject);
  });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
