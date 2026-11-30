import type { Service } from 'hap-nodejs';
import type { IntercomContext } from '../IntercomContext';
import type { MjpegSource, VideoFrame } from '../media/MjpegSource';
import type { HomeKitAccessory } from '../../HomeKitHost';

/** Motion as a camera without a motion sensor of its own can tell it: from its pictures. */
export interface MotionEvents {
  /** Motion began. */
  onMotion?: () => void;
}

/**
 * Tells motion from how much the camera's JPEGs change in size: a picture that
 * changes compresses differently. It reads the sizes off the camera's one shared
 * stream ({@link MjpegSource}), once a second, so it costs no request and no decoding.
 *
 * The sensor watches only while HomeKit has the camera on (the `StatusActive`
 * characteristic, which hap-nodejs keeps in step with "HomeKit Camera Active").
 */
export class CameraMotionSensor {
  readonly service: Service;

  private readonly sampleMs = 1000;
  private readonly minThreshold = 0.04;
  private readonly maxThreshold = 0.30;
  private readonly minDeltaBytes = 1500;
  private readonly cooldown = 8000;
  private readonly resetTimeout = 15000;
  private readonly historyLimit = 20;
  private readonly minimumHistory = 5;
  private readonly jpegHeaderSize: number;

  private history: number[] = [];
  private lastSample = 0;
  private lastTrigger = 0;
  private detected = false;

  private resetTimer?: NodeJS.Timeout;
  private activeTimer?: NodeJS.Timeout;
  private release?: () => void;
  private stopFrames?: () => void;
  private disposed = false;

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
    private readonly source: MjpegSource,
    private readonly events: MotionEvents = {},
  ) {
    this.jpegHeaderSize = context.settings.jpegHeaderSize;

    const { Service, Characteristic } = context.hap;
    this.service = accessory.getService(Service.MotionSensor) ?? accessory.addService(Service.MotionSensor);
    this.service.getCharacteristic(Characteristic.MotionDetected).onGet(() => this.detected);

    this.watch();
    // The camera controller adds StatusActive when it is configured, after this constructor: look then.
    this.activeTimer = setInterval(() => this.watch(), 5000);
    this.activeTimer.unref();
  }

  /** Whether the sensor is taking pictures off the stream right now. */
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
      this.stopFrames = this.source.onFrame((frame) => this.sample(frame));
    } else if (!active && this.release) {
      this.unwatch();
      this.history = [];
    }
  }

  private unwatch(): void {
    this.stopFrames?.();
    this.stopFrames = undefined;
    this.release?.();
    this.release = undefined;
  }

  private sample(frame: VideoFrame): void {
    if (frame.time - this.lastSample < this.sampleMs) {
      return;
    }
    // A gap (the stream was reconnected): what was learnt before no longer compares.
    if (frame.time - this.lastSample > this.sampleMs * 10) {
      this.history = [];
    }
    this.lastSample = frame.time;

    if (this.evaluate(Math.max(0, frame.jpeg.length - this.jpegHeaderSize), frame.time)) {
      this.trigger(frame.time);
    }
  }

  private evaluate(current: number, now: number): boolean {
    this.history.push(current);
    if (this.history.length > this.historyLimit) {
      this.history.shift();
    }
    if (this.history.length < this.minimumHistory) {
      return false;
    }

    const baseline = median(this.history.slice(0, -1));
    if (baseline <= 0) {
      return false;
    }
    const deltaAbs = Math.abs(current - baseline);
    const deltaRel = deltaAbs / baseline;

    return (
      now - this.lastTrigger > this.cooldown &&
      deltaRel > this.minThreshold &&
      deltaRel < this.maxThreshold &&
      deltaAbs > this.minDeltaBytes
    );
  }

  private trigger(now: number): void {
    if (!this.detected) {
      this.context.log.info(`[${this.accessory.displayName}] Motion detected`);
      this.detected = true;
      this.service.updateCharacteristic(this.context.hap.Characteristic.MotionDetected, true);
      try {
        this.events.onMotion?.();
      } catch (error) {
        this.context.log.warn(`[${this.accessory.displayName}] Motion handler failed: ${(error as Error).message}`);
      }
    }

    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => this.reset(), this.resetTimeout);
    this.lastTrigger = now;
  }

  private reset(): void {
    this.resetTimer = undefined;
    if (!this.detected) {
      return;
    }
    this.context.log.info(`[${this.accessory.displayName}] Motion ended`);
    this.detected = false;
    this.service.updateCharacteristic(this.context.hap.Characteristic.MotionDetected, false);
  }
}

function median(values: number[]): number {
  if (!values.length) {
    return 0;
  }
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length & 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}
