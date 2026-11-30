import type { IntercomContext } from '../IntercomContext';
import { streamingDelegate } from '../hksv/StreamingDelegate';
import { get as httpGet } from 'http';
import { get as httpsGet } from 'https';
import type { HomeKitAccessory } from '../../HomeKitHost';

export type TwoWayAudioTemplateVars = Record<string, string>;
export type TwoWayAudioContext = {
  mode?: 'loxone-intercom-v2';
  signalingBaseUrl?: string;
};

/** Where a camera's video comes from. */
export interface CameraSource {
  streamUrl: string;
  snapshotUrl?: string;
  /** Basic auth as base64 `user:pass` ('' for none). */
  auth: string;
  twoWayVars?: TwoWayAudioTemplateVars;
  twoWayContext?: TwoWayAudioContext;
}

/** Whether two sources differ (a changed address, credentials or two-way target). */
function sameSource(a: CameraSource, b: CameraSource): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * CameraService wraps the HKSV streamingDelegate and exposes
 * HomeKit-compatible MJPEG streaming and snapshot functionality.
 */
export class CameraService {
  private readonly context: IntercomContext;
  private readonly accessory: HomeKitAccessory;
  private source: CameraSource;

  private streamingDelegate!: streamingDelegate;

  constructor(context: IntercomContext, accessory: HomeKitAccessory, source: CameraSource) {
    this.context = context;
    this.accessory = accessory;
    this.source = { ...source };

    this.setupService();
  }

  /**
   * Points the camera at a new source (the intercom got a new address, say). Streams
   * that run keep their source; the next one, and the HKSV prebuffer, take the new one.
   * Returns whether anything changed.
   */
  public update(source: CameraSource): boolean {
    if (sameSource(this.source, source)) {
      return false;
    }
    this.source = { ...source };
    this.streamingDelegate.updateSource(this.source);
    return true;
  }

  /**
   * Instantiates the HKSV streaming delegate and registers
   * the controller with HomeKit.
   */
  private setupService(): void {
    this.streamingDelegate = new streamingDelegate(this.context, this.source, this.accessory.displayName);

    this.accessory.configureController(this.streamingDelegate.controller);
  }

  /** Ends the camera's streams, talkback and recordings for good. */
  public dispose(): void {
    this.streamingDelegate.dispose();
  }

  /**
   * Retrieves a JPEG snapshot from the streaming delegate.
   * Used by HomeKit and snapshot-based motion detection.
   */
  public async getSnapshot(useCache = true): Promise<Buffer | null> {
    return this.streamingDelegate.getSnapshot(useCache);
  }

  /**
   * Attempts to obtain only the snapshot file size via Content-Length.
   * This avoids downloading full JPEGs for motion detection.
   *
   * Returns:
   *  - size in bytes
   *  - null if no snapshot URL or no Content-Length available
   */
  public async getSnapshotSize(): Promise<number | null> {
    const url = this.source.snapshotUrl;
    if (!url) {
      return null; // e.g., Intercom V2
    }

    return new Promise((resolve) => {
      const headers: Record<string, string> = {};
      if (this.source.auth) {
        headers.Authorization = `Basic ${this.source.auth}`;
      }

      const requestFn = url.startsWith('https://') ? httpsGet : httpGet;
      const request = requestFn(
        url,
        {
          timeout: 3000,
          headers,
        },
        (response) => {
          // Always destroy connection immediately (no body needed)
          response.destroy();

          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            this.context.log.debug(
              `[${this.accessory.displayName}] SnapshotSize status ${response.statusCode ?? 'unknown'}.`,
            );
            return resolve(null);
          }

          const contentLengthHeader = response.headers['content-length'];
          const header = Array.isArray(contentLengthHeader)
            ? contentLengthHeader[0]
            : contentLengthHeader;

          if (!header) {
            this.context.log.debug(`[${this.accessory.displayName}] No Content-Length header present.`);
            return resolve(null);
          }

          const size = Number(header);
          if (Number.isFinite(size) && size > 0) {
            this.context.log.debug(`[${this.accessory.displayName}] Content-Length: ${size} bytes`);
            return resolve(size);
          }

          this.context.log.debug(`[${this.accessory.displayName}] Invalid Content-Length header: ${header}`);
          resolve(null);
        },
      );

      request.on('error', (err) => {
        this.context.log.debug(`[${this.accessory.displayName}] SnapshotSize error: ${err.message}`);
        resolve(null);
      });

      request.on('timeout', () => {
        this.context.log.debug(`[${this.accessory.displayName}] SnapshotSize timeout`);
        request.destroy();
        resolve(null);
      });
    });
  }
}
