import type { HostLogger } from '../../HomeKitHost';
import { IntercomCall } from './IntercomCall';

export interface IntercomAudioOptions {
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  /** The intercom's own address (`http://192.168.1.201`), as it is now. */
  baseUrl: () => string | undefined;
  username: string;
  token: () => string | undefined;
}

/** A hold on the intercom's audio: its microphone comes in through the listener given, `speak` goes to its speaker. */
export interface IntercomAudioLine {
  speak(pcm: Buffer): void;
  release(): void;
}

const LINGER_MS = 2000;
const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000];

/**
 * The audio of one intercom, shared: however many live streams and recordings want its
 * microphone at once, there is one call to the intercom, open only while someone holds
 * a line. A call that drops while lines are held is made again.
 *
 * Opening the call is what a Loxone app does when its user taps the talk button: the
 * intercom is then in a call (`callState` 1) for as long as the line is held.
 */
export class IntercomAudio {
  private readonly listeners = new Map<symbol, (pcm: Buffer) => void>();
  private call?: IntercomCall;
  private live = false;
  private generation = 0;
  private failures = 0;
  private retryTimer?: NodeJS.Timeout;
  private lingerTimer?: NodeJS.Timeout;
  private disposed = false;

  constructor(private readonly options: IntercomAudioOptions) {}

  /** Whether the call is up: the microphone is heard and the speaker reachable. */
  get connected(): boolean {
    return this.live;
  }

  /**
   * Opens the audio (if it is not open yet) and keeps it open until the line is released.
   * @param onMicrophone PCM as in ../media/pcm, in real time, once the call is up.
   */
  open(onMicrophone: (pcm: Buffer) => void): IntercomAudioLine {
    const line = Symbol('line');
    this.listeners.set(line, onMicrophone);
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = undefined;
    }
    if (!this.call && !this.retryTimer && !this.disposed) {
      this.connect();
    }
    return {
      speak: (pcm) => {
        if (this.live && this.listeners.has(line)) {
          this.call?.speak(pcm);
        }
      },
      release: () => {
        if (!this.listeners.delete(line) || this.listeners.size > 0) {
          return;
        }
        // A stream that restarts (HomeKit reconfigures, a recording follows a live view) keeps the call.
        this.lingerTimer = setTimeout(() => {
          this.lingerTimer = undefined;
          if (this.listeners.size === 0) {
            this.hangUp();
          }
        }, LINGER_MS);
      },
    };
  }

  /** Hangs up for good. */
  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    if (this.lingerTimer) {
      clearTimeout(this.lingerTimer);
      this.lingerTimer = undefined;
    }
    this.hangUp();
  }

  private connect(): void {
    const { log, label } = this.options;
    const baseUrl = this.options.baseUrl();
    if (!baseUrl) {
      this.retry('the intercom\'s address is not known yet');
      return;
    }

    const generation = ++this.generation;
    const call = new IntercomCall({
      log,
      label,
      baseUrl,
      username: this.options.username,
      token: this.options.token,
      onMicrophone: (pcm) => {
        if (generation === this.generation) {
          for (const listener of this.listeners.values()) {
            listener(pcm);
          }
        }
      },
      onEnded: (reason) => {
        if (generation === this.generation) {
          this.call = undefined;
          this.live = false;
          this.retry(reason);
        }
      },
    });
    this.call = call;

    call.start().then(() => {
      if (generation !== this.generation) {
        void call.stop();
        return;
      }
      this.live = true;
      this.failures = 0;
      log.info(`${label} Intercom audio connected.`);
    }, (error: Error) => {
      if (generation === this.generation) {
        this.call = undefined;
        this.live = false;
        this.retry(error.message);
      }
    });
  }

  private retry(reason: string): void {
    if (this.disposed || this.listeners.size === 0 || this.retryTimer) {
      return;
    }
    const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
    this.failures++;
    const log = this.failures === 1 || this.failures % 10 === 0 ? this.options.log.warn : this.options.log.debug;
    log.call(this.options.log, `${this.options.label} Intercom audio not available (${reason}); trying again in ${delay / 1000} s.`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (!this.disposed && this.listeners.size > 0 && !this.call) {
        this.connect();
      }
    }, delay);
    this.retryTimer.unref();
  }

  private hangUp(): void {
    this.generation++;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.failures = 0;
    const call = this.call;
    this.call = undefined;
    if (call) {
      if (this.live) {
        this.options.log.info(`${this.options.label} Intercom audio closed.`);
      }
      void call.stop();
    }
    this.live = false;
  }
}
