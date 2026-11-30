import { Service } from 'hap-nodejs';
import type { IntercomContext } from '../IntercomContext';
import { CameraService } from './Camera';
import type { HomeKitAccessory } from '../../HomeKitHost';

/**
 * CameraMotionSensor performs motion detection by analyzing
 * changes in JPEG snapshot size over time. Standalone camera-side glue.
 */
export class CameraMotionSensor {
  private service?: Service;
  private readonly intervalMs = 1000;
  private readonly minThreshold = 0.04;
  private readonly maxThreshold = 0.30;
  private readonly minDeltaBytes = 1500;
  private readonly cooldown = 8000;
  private readonly resetTimeout = 15000;
  private readonly historyLimit = 20;
  private readonly minimumHistory = 5;
  private readonly jpegHeaderSize: number;

  private snapshotHistory: number[] = [];
  private snapshotFailures = 0;
  private lastTrigger = 0;

  private loopTimer?: NodeJS.Timeout;
  private resetTimer?: NodeJS.Timeout;
  private polling = false;
  private shuttingDown = false;

  private state = { MotionDetected: false };

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
    private readonly camera: CameraService,
    private readonly doorbellService?: { triggerDoorbell: () => void },
  ) {
    this.jpegHeaderSize = context.settings.jpegHeaderSize;

    this.setupService();
    this.startPolling();
  }

  /** Stops polling for good (the accessory is gone, or the host stops). */
  public dispose(): void {
    this.shuttingDown = true;
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = undefined;
    }
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
    this.context.log.debug(`[${this.accessory.displayName}] Motion detection stopped`);
  }

  public setupService(): void {
    this.service =
      this.accessory.getService(this.context.hap.Service.MotionSensor) ||
      this.accessory.addService(this.context.hap.Service.MotionSensor);

    this.service
      .getCharacteristic(this.context.hap.Characteristic.MotionDetected)
      .onGet(() => this.state.MotionDetected);
  }

  // --------------------------------------------------------------------------
  // POLLING LOOP
  // --------------------------------------------------------------------------

  private startPolling(): void {
    this.scheduleNextPoll(0);
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.shuttingDown) {
      return;
    }

    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
    }

    this.loopTimer = setTimeout(() => {
      void this.pollOnce();
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    if (this.shuttingDown || this.polling) {
      return;
    }

    this.polling = true;
    let nextDelay = this.intervalMs;

    try {
      const size = await this.readSnapshotSize();

      if (size !== null) {
        this.snapshotFailures = 0;
        const now = Date.now();

        if (this.evaluateMotion(size, now)) {
          this.triggerMotion(now);
        }
      } else {
        nextDelay = this.handleSnapshotFailure();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.context.log.debug(`[${this.accessory.displayName}] Motion polling error: ${message}`);
      nextDelay = this.handleSnapshotFailure();
    } finally {
      this.polling = false;
      this.scheduleNextPoll(nextDelay);
    }
  }

  // --------------------------------------------------------------------------
  // SNAPSHOT SIZE HANDLING
  // --------------------------------------------------------------------------

  private async readSnapshotSize(): Promise<number | null> {
    const headerSize = this.jpegHeaderSize;

    // 1. Fast path: content-length header
    const headerSizeResult = await this.camera.getSnapshotSize();
    if (headerSizeResult !== null) {
      return Math.max(0, headerSizeResult - headerSize);
    }

    // 2. Fallback: full image
    const snapshot = await this.camera.getSnapshot(false);
    if (!snapshot) {
      return null;
    }

    return Math.max(0, snapshot.length - headerSize);
  }

  private handleSnapshotFailure(): number {
    if (this.snapshotFailures < 3) {
      this.context.log.warn(
        `[${this.accessory.displayName}] Snapshot unavailable`,
      );
    }

    this.snapshotFailures++;
    return Math.min(this.intervalMs * 2 ** this.snapshotFailures, 60000);
  }

  // --------------------------------------------------------------------------
  // MOTION ANALYSIS
  // --------------------------------------------------------------------------

  private evaluateMotion(current: number, now: number): boolean {
    this.snapshotHistory.push(current);
    if (this.snapshotHistory.length > this.historyLimit) {
      this.snapshotHistory.shift();
    }

    if (this.snapshotHistory.length < this.minimumHistory) {
      return false;
    }

    const baseline = this.median(this.snapshotHistory.slice(0, -1));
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

  private triggerMotion(now: number): void {
    if (!this.state.MotionDetected) {
      this.context.log.info(`[${this.accessory.displayName}] Motion detected`);
      this.state.MotionDetected = true;

      this.service?.updateCharacteristic(
        this.context.hap.Characteristic.MotionDetected,
        true,
      );
      this.triggerDoorbellFromMotion();
    }

    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
    }
    this.resetTimer = setTimeout(() => this.resetMotion(), this.resetTimeout);

    this.lastTrigger = now;
  }

  private triggerDoorbellFromMotion(): void {
    if (!this.context.settings.motionTriggersDoorbell) {
      return;
    }

    try {
      this.doorbellService?.triggerDoorbell();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.context.log.warn(`[${this.accessory.displayName}] Failed to trigger doorbell from motion: ${message}`);
    }
  }

  private resetMotion(): void {
    if (!this.state.MotionDetected) {
      return;
    }

    this.context.log.info(`[${this.accessory.displayName}] Motion ended`);
    this.state.MotionDetected = false;

    this.service?.updateCharacteristic(
      this.context.hap.Characteristic.MotionDetected,
      false,
    );

    this.resetTimer = undefined;
  }

  // --------------------------------------------------------------------------
  // UTILITIES
  // --------------------------------------------------------------------------

  private median(values: number[]): number {
    if (!values.length) {
      return 0;
    }
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length & 1
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
  }

}
