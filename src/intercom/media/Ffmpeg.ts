import { ChildProcess, execFile, spawn } from 'child_process';
import type { Readable, Writable } from 'stream';
import type { HostLogger } from '../../HomeKitHost';

/**
 * @homebridge/camera-utils (which brings ffmpeg) is an optional peer dependency: loaded
 * only once a camera streams, so a host without intercom video need not install it.
 */
export function cameraUtils(): typeof import('@homebridge/camera-utils') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@homebridge/camera-utils');
  } catch {
    throw new Error('Intercom video needs the optional dependency @homebridge/camera-utils (npm install @homebridge/camera-utils)');
  }
}

/** The ffmpeg the intercom runs: the configured one, or the one @homebridge/camera-utils brings. */
export function ffmpegPath(configured?: string): string {
  return configured || cameraUtils().defaultFfmpegPath || 'ffmpeg';
}

const encoderLists = new Map<string, Promise<Set<string>>>();

/** The encoders this ffmpeg was built with (asked once per binary). Empty when ffmpeg cannot be run. */
export function ffmpegEncoders(path: string): Promise<Set<string>> {
  let list = encoderLists.get(path);
  if (!list) {
    list = new Promise<Set<string>>((resolve) => {
      execFile(path, ['-hide_banner', '-encoders'], { maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
        const names = new Set<string>();
        if (!error) {
          for (const line of stdout.split('\n')) {
            const match = line.match(/^\s*[VAS][A-Z.]{5}\s+(\S+)/);
            if (match) {
              names.add(match[1]);
            }
          }
        }
        resolve(names);
      });
    });
    encoderLists.set(path, list);
  }
  return list;
}

export interface FfmpegOptions {
  path: string;
  args: string[];
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur] [live]`. */
  label: string;
  /** Extra input pipes after stdin/stdout/stderr: ffmpeg reads them as `pipe:3`, `pipe:4`, … */
  extraInputs?: number;
}

export interface FfmpegExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Whether we stopped it ourselves. */
  expected: boolean;
}

/**
 * One ffmpeg process: its pipes, the tail of what it wrote to stderr (the reason, when
 * it fails), and a stop that lets it finish its output before it is killed.
 */
export class FfmpegProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  /** Resolves when the process is gone; never rejects. */
  readonly exited: Promise<FfmpegExit>;

  private readonly process: ChildProcess;
  private readonly stderrTail: string[] = [];
  private stopping = false;
  private gone = false;
  private killTimer?: NodeJS.Timeout;

  constructor(private readonly options: FfmpegOptions) {
    const { path, args, log, label } = options;
    log.debug(`${label} ${path} ${args.map(redact).join(' ')}`);

    const extra = Array.from({ length: options.extraInputs ?? 0 }, () => 'pipe' as const);
    this.process = spawn(path, args, { env: process.env, stdio: ['pipe', 'pipe', 'pipe', ...extra] });
    this.stdin = this.process.stdin!;
    this.stdout = this.process.stdout!;

    // A pipe that closes under a write (ffmpeg went away) is how every stop looks: never fatal.
    for (const stream of this.process.stdio) {
      stream?.on('error', () => undefined);
    }

    let partial = '';
    this.process.stderr!.on('data', (chunk: Buffer) => {
      const lines = (partial + chunk.toString('utf8')).split(/\r?\n|\r/);
      partial = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) {
          this.stderrTail.push(line.trim());
          if (this.stderrTail.length > 12) {
            this.stderrTail.shift();
          }
        }
      }
    });

    this.exited = new Promise<FfmpegExit>((resolve) => {
      let settled = false;
      const settle = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.gone = true;
        if (this.killTimer) {
          clearTimeout(this.killTimer);
        }
        const expected = this.stopping;
        if (spawnError) {
          log.error(`${label} ffmpeg could not start (${path}): ${spawnError.message}`);
        } else if (!expected && code !== 0) {
          log.error(`${label} ffmpeg exited with ${signal ?? `code ${code}`}: ${this.lastError() || 'no output'}`);
        } else {
          log.debug(`${label} ffmpeg ended (${signal ?? `code ${code}`}).`);
        }
        resolve({ code, signal, expected });
      };
      this.process.once('error', (error) => settle(null, null, error));
      this.process.once('close', (code, signal) => settle(code, signal));
    });
  }

  /** An extra input pipe: 3 is the first (`pipe:3`). */
  input(fd: number): Writable {
    const stream = this.process.stdio[fd];
    if (!stream) {
      throw new Error(`ffmpeg has no pipe:${fd}`);
    }
    return stream as Writable;
  }

  get running(): boolean {
    return !this.gone;
  }

  /** The last lines ffmpeg wrote to stderr. */
  lastError(): string {
    return this.stderrTail.slice(-3).join(' | ');
  }

  /**
   * Stops ffmpeg. Closing its inputs lets it flush what it has (the last fragment of a
   * recording); if it has not gone within `graceMs`, it is killed.
   */
  stop(graceMs = 2000): void {
    if (this.gone || this.stopping) {
      return;
    }
    this.stopping = true;
    for (let fd = 0; fd < this.process.stdio.length; fd++) {
      if (fd === 0 || fd > 2) {
        (this.process.stdio[fd] as Writable | null)?.end();
      }
    }
    if (graceMs <= 0) {
      this.process.kill('SIGKILL');
      return;
    }
    this.killTimer = setTimeout(() => this.process.kill('SIGKILL'), graceMs);
    this.killTimer.unref();
  }

  /** Stops ffmpeg at once, dropping whatever it had not written yet. */
  kill(): void {
    this.stop(0);
  }
}

/** Keeps credentials and SRTP keys out of the log. */
function redact(arg: string): string {
  if (/^Authorization:/i.test(arg)) {
    return '"Authorization: ***"';
  }
  if (/^[A-Za-z0-9+/]{40}$/.test(arg)) {
    return '***';
  }
  return /[\s'"]/.test(arg) ? JSON.stringify(arg) : arg.replace(/\/\/[^/@\s]+@/, '//***@');
}
