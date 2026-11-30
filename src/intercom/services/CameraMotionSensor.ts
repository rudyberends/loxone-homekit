import type { Service } from 'hap-nodejs';
import type { HomeKitAccessory } from '../../HomeKitHost';
import type { IntercomContext } from '../IntercomContext';
import { FfmpegProcess, ffmpegPath } from '../media/Ffmpeg';
import type { MjpegSource } from '../media/MjpegSource';

/** Motion as a camera without a motion sensor of its own can tell it: from its pictures. */
export interface MotionEvents {
  /** Motion began. */
  onMotion?: () => void;
}

/** The pictures are compared as a small grey grid: a cell is the mean of a few hundred pixels, so sensor noise averages out. */
const GRID_WIDTH = 64;
const GRID_HEIGHT = 36;
const GRID_CELLS = GRID_WIDTH * GRID_HEIGHT;
/** Pictures compared per second. */
const RATE = 2;
/** A cell has changed when its grey value moved by more than this (of 255). */
const CELL_THRESHOLD = 12;
/** Motion is at least this share of the cells changed (about a person's head at the door)… */
const MIN_CHANGED = 0.006;
/** …and less than this: when most of the picture changes at once, the light did (day/night, a lamp), not something in it. */
const MAX_CHANGED = 0.6;
/** Motion lasts until this long after the last change seen. */
const HOLD_MS = 15_000;
const RESTART_MS = 10_000;

/**
 * Whether a picture differs from the one before it enough to be motion: the share of
 * grid cells whose grey value changed. Pure, so it is tested without a camera.
 */
export function changedShare(previous: Buffer, current: Buffer): number {
  let changed = 0;
  for (let cell = 0; cell < GRID_CELLS; cell++) {
    if (Math.abs(current[cell] - previous[cell]) > CELL_THRESHOLD) {
      changed++;
    }
  }
  return changed / GRID_CELLS;
}

export function isMotion(share: number): boolean {
  return share >= MIN_CHANGED && share <= MAX_CHANGED;
}

/**
 * Tells motion by comparing the camera's pictures, twice a second: one small ffmpeg
 * decodes them off the camera's shared stream ({@link MjpegSource}) to a grey grid, and
 * two pictures in a row that differ from the one before are motion.
 *
 * (The size of the JPEGs, which this sensor used to go by, says little on a stream: an
 * intercom changes its JPEG quality in steps while the picture stands still.)
 *
 * The sensor watches only while HomeKit has the camera on (the `StatusActive`
 * characteristic, which hap-nodejs keeps in step with "HomeKit Camera Active").
 */
export class CameraMotionSensor {
  readonly service: Service;

  private readonly label: string;
  private detected = false;
  private previous?: Buffer;
  private pending: Buffer = Buffer.alloc(0);
  private positives = 0;
  private lastFed = 0;

  private decoder?: FfmpegProcess;
  private decoderFailedAt = 0;
  private feedTimer?: NodeJS.Timeout;
  private resetTimer?: NodeJS.Timeout;
  private activeTimer?: NodeJS.Timeout;
  private release?: () => void;
  private disposed = false;

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
    private readonly source: MjpegSource,
    private readonly events: MotionEvents = {},
  ) {
    this.label = `[${accessory.displayName}]`;
    const { Service, Characteristic } = context.hap;
    this.service = accessory.getService(Service.MotionSensor) ?? accessory.addService(Service.MotionSensor);
    this.service.getCharacteristic(Characteristic.MotionDetected).onGet(() => this.detected);

    this.watch();
    this.activeTimer = setInterval(() => this.watch(), 5000);
    this.activeTimer.unref();
  }

  /** Whether the sensor is watching the camera right now. */
  get watching(): boolean {
    return this.release !== undefined;
  }

  /** Stops for good (the accessory is gone, or the host stops). */
  dispose(): void {
    this.disposed = true;
    if (this.activeTimer) {
      clearInterval(this.activeTimer);
      this.activeTimer = undefined;
    }
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
    this.unwatch();
  }

  /** Watches the stream while HomeKit has the camera on, and lets go of it while it is off. */
  private watch(): void {
    if (this.disposed) {
      return;
    }
    const StatusActive = this.context.hap.Characteristic.StatusActive;
    const active = !this.service.testCharacteristic(StatusActive) || this.service.getCharacteristic(StatusActive).value !== false;
    if (active && !this.release) {
      this.release = this.source.hold();
      this.feedTimer = setInterval(() => this.feed(), 1000 / RATE);
    } else if (!active && this.release) {
      this.unwatch();
    }
  }

  private unwatch(): void {
    if (this.feedTimer) {
      clearInterval(this.feedTimer);
      this.feedTimer = undefined;
    }
    this.decoder?.kill();
    this.decoder = undefined;
    this.previous = undefined;
    this.positives = 0;
    this.release?.();
    this.release = undefined;
  }

  /** Hands the decoder the camera's newest picture, when there is a new one. */
  private feed(): void {
    const frame = this.source.latest(2000);
    if (!frame || frame.time === this.lastFed) {
      if (!frame) {
        this.previous = undefined; // the stream was away: what comes back is not compared with what was
      }
      return;
    }
    const decoder = this.decoder ?? this.startDecoder();
    if (!decoder || decoder.stdin.writableLength > 4 * 1024 * 1024) {
      return;
    }
    this.lastFed = frame.time;
    decoder.stdin.write(frame.jpeg);
  }

  private startDecoder(): FfmpegProcess | undefined {
    if (Date.now() - this.decoderFailedAt < RESTART_MS) {
      return undefined;
    }
    let decoder: FfmpegProcess;
    try {
      decoder = new FfmpegProcess({
        path: ffmpegPath(this.context.settings.ffmpegPath),
        log: this.context.log,
        label: `${this.label} [motion]`,
        args: [
          '-hide_banner', '-loglevel', 'error', '-nostats',
          '-probesize', '32', '-analyzeduration', '0',
          '-f', 'mjpeg', '-framerate', `${RATE}`, '-i', 'pipe:0',
          '-filter:v', `scale=${GRID_WIDTH}:${GRID_HEIGHT}:flags=area,format=gray`,
          '-r', `${RATE}`,
          '-f', 'rawvideo', 'pipe:1',
        ],
      });
    } catch (error) {
      this.decoderFailedAt = Date.now();
      this.context.log.warn(`${this.label} No motion detection: ${(error as Error).message}`);
      return undefined;
    }
    this.decoder = decoder;
    this.pending = Buffer.alloc(0);
    this.previous = undefined;
    decoder.stdout.on('data', (chunk: Buffer) => this.decoded(chunk));
    void decoder.exited.then((exit) => {
      if (this.decoder === decoder) {
        this.decoder = undefined;
        if (!exit.expected) {
          this.decoderFailedAt = Date.now();
        }
      }
    });
    return decoder;
  }

  private decoded(chunk: Buffer): void {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    while (this.pending.length >= GRID_CELLS) {
      const picture = Buffer.from(this.pending.subarray(0, GRID_CELLS));
      this.pending = this.pending.subarray(GRID_CELLS);
      this.compare(picture);
    }
  }

  private compare(picture: Buffer): void {
    const previous = this.previous;
    this.previous = picture;
    if (!previous) {
      return;
    }
    // Two in a row: one picture that differs is a glitch, not somebody at the door.
    this.positives = isMotion(changedShare(previous, picture)) ? this.positives + 1 : 0;
    if (this.positives >= 2) {
      this.motion();
    }
  }

  private motion(): void {
    if (!this.detected) {
      this.context.log.info(`${this.label} Motion detected`);
      this.detected = true;
      this.service.updateCharacteristic(this.context.hap.Characteristic.MotionDetected, true);
      try {
        this.events.onMotion?.();
      } catch (error) {
        this.context.log.warn(`${this.label} Motion handler failed: ${(error as Error).message}`);
      }
    }
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => {
      this.resetTimer = undefined;
      this.detected = false;
      this.context.log.info(`${this.label} Motion ended`);
      this.service.updateCharacteristic(this.context.hap.Characteristic.MotionDetected, false);
    }, HOLD_MS);
  }
}
