import { ClientRequest, get as httpGet, IncomingMessage } from 'http';
import { get as httpsGet } from 'https';
import { performance } from 'perf_hooks';
import type { Writable } from 'stream';
import type { HostLogger } from '../../HomeKitHost';
import { FfmpegProcess } from './Ffmpeg';
import { JpegFrameSplitter, jpegSize } from './jpegFrames';

/** One picture of the camera, and when it arrived (monotonic milliseconds). */
export interface VideoFrame {
  jpeg: Buffer;
  time: number;
}

/** Where the camera's pictures come from. */
export interface VideoLocation {
  url: string;
  /** Basic auth as base64 `user:pass` ('' for none). */
  auth: string;
}

export interface MjpegSourceOptions {
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  location: VideoLocation;
  /** The ffmpeg to read a stream with that is not MJPEG over HTTP (asked for only then). */
  ffmpeg: () => string;
}

const LINGER_MS = 3000;
/** The camera gets this long to answer and send its first picture. */
const CONNECT_MS = 8_000;
/** A stream that ran and then sends nothing for this long has stalled (an intercom does that now and then). */
const STALL_MS = 2_500;
const RETRY_MS = [200, 1000, 2000, 5000, 10_000, 30_000];

/**
 * The one connection to an intercom's camera. Everything that needs pictures (a live
 * stream, an HKSV recording and its prebuffer, a snapshot, snapshot motion) takes
 * them from here, so the intercom serves a single MJPEG stream however many of them
 * run, and nothing is transcoded while nobody watches.
 *
 * The connection is open while someone holds it ({@link hold}), plus a short linger;
 * it reconnects by itself when the stream ends or stalls. Frames of the last
 * {@link keepHistory} milliseconds are kept: that is the HKSV prebuffer.
 */
export class MjpegSource {
  private readonly log: HostLogger;
  private readonly label: string;
  private location: VideoLocation;

  private readonly listeners = new Set<(frame: VideoFrame) => void>();
  private readonly holders = new Set<symbol>();
  private frames: VideoFrame[] = [];
  private historyMs = 0;
  private recentTimes: number[] = [];

  private request?: ClientRequest;
  private ingest?: FfmpegProcess;
  private connection = 0;
  private open = false;
  private failures = 0;
  private announced = false;
  private retryTimer?: NodeJS.Timeout;
  private lingerTimer?: NodeJS.Timeout;
  private stallTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly options: MjpegSourceOptions) {
    this.log = options.log;
    this.label = options.label;
    this.location = { ...options.location };
  }

  get url(): string {
    return this.location.url;
  }

  /** Points the source at another stream; an open connection moves there. */
  setLocation(location: VideoLocation): void {
    if (location.url === this.location.url && location.auth === this.location.auth) {
      return;
    }
    this.location = { ...location };
    this.frames = [];
    this.recentTimes = [];
    this.announced = false;
    if (this.open) {
      this.disconnect();
      this.connect();
    }
  }

  /** Keeps the connection open until the returned function is called. */
  hold(): () => void {
    const holder = Symbol('holder');
    this.holders.add(holder);
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = undefined;
    }
    if (!this.open && !this.disposed) {
      this.connect();
    }
    return () => {
      if (!this.holders.delete(holder) || this.holders.size > 0 || this.disposed) {
        return;
      }
      // Snapshots and streams come in runs: stay connected for a moment.
      this.lingerTimer = setTimeout(() => {
        this.lingerTimer = undefined;
        if (this.holders.size === 0) {
          this.disconnect();
        }
      }, LINGER_MS);
      this.lingerTimer.unref();
    };
  }

  /** How many milliseconds of frames to keep (0: only the latest). */
  keepHistory(milliseconds: number): void {
    this.historyMs = Math.max(0, milliseconds);
    this.trim(performance.now());
  }

  /** Calls `listener` with each new frame; returns the function that ends it. */
  onFrame(listener: (frame: VideoFrame) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The newest frame, if there is one no older than `maxAgeMs`. */
  latest(maxAgeMs = Infinity): VideoFrame | undefined {
    const frame = this.frames[this.frames.length - 1];
    return frame && performance.now() - frame.time <= maxAgeMs ? frame : undefined;
  }

  /** The kept frames that arrived at or after `since` (monotonic milliseconds), oldest first. */
  history(since: number): VideoFrame[] {
    const first = this.frames.findIndex((frame) => frame.time >= since);
    return first < 0 ? [] : this.frames.slice(first);
  }

  /** The frame shown at `time`: the last one that had arrived by then (else the oldest kept). */
  frameAt(time: number): VideoFrame | undefined {
    for (let index = this.frames.length - 1; index >= 0; index--) {
      if (this.frames[index].time <= time) {
        return this.frames[index];
      }
    }
    return this.frames[0];
  }

  /** A frame no older than `maxAgeMs`: the latest, or the next to arrive (connecting for it if need be). */
  fresh(maxAgeMs: number, timeoutMs: number): Promise<VideoFrame> {
    const latest = this.latest(maxAgeMs);
    if (latest) {
      return Promise.resolve(latest);
    }
    return new Promise<VideoFrame>((resolve, reject) => {
      const release = this.hold();
      const done = (): void => {
        clearTimeout(timer);
        stop();
        release();
      };
      const stop = this.onFrame((frame) => {
        done();
        resolve(frame);
      });
      const timer = setTimeout(() => {
        done();
        reject(new Error(`No picture from ${this.location.url} within ${timeoutMs} ms`));
      }, timeoutMs);
    });
  }

  /** The frame rate the camera delivers, as measured (25 until known). */
  get frameRate(): number {
    const times = this.recentTimes;
    if (times.length < 10) {
      return 25;
    }
    const span = times[times.length - 1] - times[0];
    return span > 0 ? ((times.length - 1) * 1000) / span : 25;
  }

  /** Closes the connection for good. */
  dispose(): void {
    this.disposed = true;
    this.holders.clear();
    this.listeners.clear();
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
    }
    this.disconnect();
    this.frames = [];
  }

  private connect(): void {
    this.open = true;
    const connection = ++this.connection;
    const splitter = new JpegFrameSplitter();
    const onData = (chunk: Buffer): void => {
      if (connection !== this.connection) {
        return;
      }
      for (const jpeg of splitter.push(chunk)) {
        this.accept(jpeg);
      }
    };
    const onEnd = (reason: string): void => {
      if (connection === this.connection) {
        this.retry(reason);
      }
    };

    this.watchForStall(connection);

    if (/^https?:/i.test(this.location.url)) {
      this.connectHttp(onData, onEnd);
    } else {
      this.connectFfmpeg(onData, onEnd);
    }
  }

  private connectHttp(onData: (chunk: Buffer) => void, onEnd: (reason: string) => void): void {
    const { url, auth } = this.location;
    const headers: Record<string, string> = auth ? { Authorization: `Basic ${auth}` } : {};
    let request: ClientRequest;
    try {
      request = (url.toLowerCase().startsWith('https:') ? httpsGet : httpGet)(url, { headers }, (response: IncomingMessage) => {
        if (response.statusCode !== 200) {
          response.resume();
          onEnd(`HTTP ${response.statusCode}${response.statusCode === 401 ? ' (check the intercom user)' : ''}`);
          return;
        }
        response.on('data', onData);
        response.once('end', () => onEnd('the stream ended'));
        response.once('error', (error) => onEnd(error.message));
      });
    } catch (error) {
      onEnd((error as Error).message);
      return;
    }
    request.setTimeout(CONNECT_MS, () => request.destroy(new Error('no answer')));
    request.once('error', (error) => onEnd(error.message));
    this.request = request;
  }

  /** A stream that is not MJPEG over HTTP (RTSP, say): ffmpeg reads it and hands on JPEGs. */
  private connectFfmpeg(onData: (chunk: Buffer) => void, onEnd: (reason: string) => void): void {
    let ingest: FfmpegProcess;
    try {
      ingest = new FfmpegProcess({
        path: this.options.ffmpeg(),
        args: [
          '-hide_banner', '-loglevel', 'error',
          ...(/^rtsp:/i.test(this.location.url) ? ['-rtsp_transport', 'tcp'] : []),
          '-i', this.location.url,
          '-an', '-sn', '-dn',
          '-codec:v', 'mjpeg', '-q:v', '4', '-pix_fmt', 'yuvj420p',
          '-f', 'mjpeg', 'pipe:1',
        ],
        log: this.log,
        label: `${this.label} [ingest]`,
      });
    } catch (error) {
      onEnd((error as Error).message);
      return;
    }
    this.ingest = ingest;
    ingest.stdout.on('data', onData);
    void ingest.exited.then((exit) => {
      if (!exit.expected) {
        onEnd(ingest.lastError() || 'ffmpeg ended');
      }
    });
  }

  private accept(jpeg: Buffer): void {
    const now = performance.now();
    const frame: VideoFrame = { jpeg, time: now };

    if (!this.announced) {
      this.announced = true;
      const size = jpegSize(jpeg);
      this.log.info(`${this.label} Video connected${size ? `: ${size.width}x${size.height}` : ''} (${this.location.url}).`);
    }
    this.failures = 0;

    this.recentTimes.push(now);
    if (this.recentTimes.length > 100) {
      this.recentTimes.shift();
    }
    this.frames.push(frame);
    this.trim(now);

    for (const listener of this.listeners) {
      try {
        listener(frame);
      } catch (error) {
        this.log.debug(`${this.label} Frame listener failed: ${(error as Error).message}`);
      }
    }
  }

  private trim(now: number): void {
    const frames = this.frames;
    let drop = 0;
    while (drop < frames.length - 1 && frames[drop].time < now - this.historyMs) {
      drop++;
    }
    if (drop) {
      frames.splice(0, drop);
    }
  }

  private watchForStall(connection: number): void {
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
    }
    const since = performance.now();
    this.stallTimer = setInterval(() => {
      if (connection !== this.connection) {
        return;
      }
      const last = this.recentTimes[this.recentTimes.length - 1] ?? 0;
      const silent = performance.now() - Math.max(last, since);
      if (silent > (last > since ? STALL_MS : CONNECT_MS)) {
        this.retry(last > since ? 'it stalled' : 'no pictures arrive');
      }
    }, 500);
    this.stallTimer.unref();
  }

  private retry(reason: string): void {
    this.closeConnection();
    if (!this.open || this.disposed) {
      return;
    }
    const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
    this.failures++;
    // A stream that stalls and is back at once is routine; one that stays away is worth a warning.
    const log = this.failures === 3 || this.failures % 20 === 0 ? this.log.warn : this.log.debug;
    log.call(this.log, `${this.label} Video stream lost (${reason}); reconnecting in ${delay / 1000} s.`);
    this.announced = false;
    this.recentTimes = [];
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.open && !this.disposed) {
        this.connect();
      }
    }, delay);
    this.retryTimer.unref();
  }

  private disconnect(): void {
    this.open = false;
    this.failures = 0;
    this.announced = false;
    this.recentTimes = [];
    this.closeConnection();
  }

  private closeConnection(): void {
    this.connection++;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (this.stallTimer) {
      clearInterval(this.stallTimer);
      this.stallTimer = undefined;
    }
    this.request?.destroy();
    this.request = undefined;
    this.ingest?.kill();
    this.ingest = undefined;
  }
}

export interface FramePumpOptions {
  source: MjpegSource;
  /** Where the JPEGs go: ffmpeg's `-f mjpeg -framerate <fps>` input. */
  sink: Writable;
  fps: number;
  /** Start this many milliseconds in the past, from the source's history (the HKSV prebuffer). */
  backlogMs?: number;
}

/** A sink that holds this much unwritten video has stopped reading: frames are skipped until it catches up. */
const MAX_QUEUED_BYTES = 48 * 1024 * 1024;

/**
 * Feeds an encoder the camera's frames at an exact, constant frame rate: frame `n` is
 * the picture the camera showed at `start + n / fps`. A camera that delivers fewer
 * frames has its last one repeated, one that delivers more has some left out, so the
 * video's clock is the wall clock: that is what keeps it in step with the audio, and
 * what makes the prebuffer exactly as long as asked.
 */
export class FramePump {
  private readonly source: MjpegSource;
  private readonly sink: Writable;
  private readonly fps: number;
  private readonly release: () => void;
  private origin: number;
  private written = 0;
  private skipped = 0;
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(options: FramePumpOptions) {
    this.source = options.source;
    this.sink = options.sink;
    this.fps = options.fps;
    this.release = this.source.hold();

    const now = performance.now();
    const oldest = this.source.history(now - (options.backlogMs ?? 0))[0];
    this.origin = options.backlogMs && oldest ? oldest.time : now;

    this.sink.once('close', () => this.stop());
    this.tick();
    this.timer = setInterval(() => this.tick(), Math.max(5, Math.floor(1000 / this.fps / 2)));
  }

  /** Frames written so far. */
  get frames(): number {
    return this.written;
  }

  /** The video written so far, in milliseconds. */
  get duration(): number {
    return (this.written * 1000) / this.fps;
  }

  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.release();
  }

  private tick(): void {
    if (this.stopped || this.sink.destroyed || !this.sink.writable) {
      return;
    }
    const now = performance.now();
    if (!this.source.latest()) {
      // No picture yet (the camera is still connecting): the video starts with the first one.
      this.origin = now;
      return;
    }
    const due = Math.floor(((now - this.origin) * this.fps) / 1000) + 1;
    while (this.written + this.skipped < due) {
      const index = this.written + this.skipped;
      if (this.sink.writableLength > MAX_QUEUED_BYTES) {
        this.skipped++;
        continue;
      }
      const frame = this.source.frameAt(this.origin + (index * 1000) / this.fps);
      if (!frame) {
        return;
      }
      this.sink.write(frame.jpeg);
      this.written++;
    }
  }
}
