import { constants, createCipheriv, publicEncrypt, randomBytes } from 'crypto';
import WebSocket, { RawData } from 'ws';
import type { HostLogger } from '../../HomeKitHost';
import { createRsaPublicKey } from './rsa';

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: unknown[];
  result?: { code?: number; message?: string; data?: unknown };
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface IntercomSignalingOptions {
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  /** The intercom's own address: `http://192.168.1.201`. */
  baseUrl: string;
  /** The Miniserver user the token belongs to. */
  username: string;
  /** The Miniserver communication token, asked for when the intercom challenges. */
  token: () => string | undefined;
  /** A request the intercom makes; what it returns is the answer's data. */
  onRequest?: (method: string, params: unknown[]) => unknown | Promise<unknown>;
  /** A notification from the intercom (`callState`, `kick`, `hangup`, …). */
  onNotification?: (method: string, params: unknown[]) => void;
  /** The connection ended without {@link IntercomSignaling.close} being called. */
  onClose?: (reason: string) => void;
}

const REQUEST_TIMEOUT_MS = 10_000;
const READY_TIMEOUT_MS = 10_000;
/** How long the intercom gets to answer `hangup` before the socket closes anyway. */
const HANGUP_TIMEOUT_MS = 800;

/**
 * The signalling channel of a Loxone Intercom (Gen 2): JSON-RPC 2.0 over a websocket on
 * the intercom itself (subprotocol `webrtc-signaling`), with requests in both directions.
 *
 * On connect the intercom challenges (`authenticate`: a challenge and its RSA public
 * key); the answer is the Miniserver user, an AES key and IV plus the challenge under
 * that RSA key, and the user's Miniserver token under the AES key. The intercom then
 * says `ready`, and only then takes calls.
 */
export class IntercomSignaling {
  private socket?: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private closed = false;
  private readySettled = false;
  /** Ends a connect that is still waiting for the intercom to get ready. */
  private failConnect?: (error: Error) => void;

  constructor(private readonly options: IntercomSignalingOptions) {}

  /** Connects and authenticates; resolves once the intercom is ready for calls. */
  connect(): Promise<void> {
    const { baseUrl } = this.options;
    const url = baseUrl.replace(/^http(s?):\/\//i, 'ws$1://');

    return new Promise<void>((resolve, reject) => {
      const settle = (error?: Error): void => {
        if (this.readySettled) {
          return;
        }
        this.readySettled = true;
        clearTimeout(timer);
        if (error) {
          this.shutdown();
          reject(error);
        } else {
          resolve();
        }
      };
      this.failConnect = (error) => settle(error);
      const refused = new Error('the intercom did not get ready (no challenge, or the login was refused)');
      const timer = setTimeout(() => settle(refused), READY_TIMEOUT_MS);

      let socket: WebSocket;
      try {
        socket = new WebSocket(url, 'webrtc-signaling', { handshakeTimeout: READY_TIMEOUT_MS });
      } catch (error) {
        settle(error as Error);
        return;
      }
      this.socket = socket;

      socket.on('message', (data: RawData) => {
        this.handleMessage(data, () => settle());
      });
      socket.on('error', (error: Error) => settle(error));
      socket.on('close', (code: number, reason: Buffer) => {
        const text = reason.toString('utf8') || `code ${code}`;
        settle(new Error(`signalling closed: ${text}`));
        const wasClosed = this.closed;
        this.shutdown();
        if (!wasClosed) {
          this.options.onClose?.(text);
        }
      });
    });
  }

  get connected(): boolean {
    return !this.closed && this.socket?.readyState === WebSocket.OPEN;
  }

  /** Asks the intercom something; resolves with the answer's data. */
  request(method: string, params?: unknown[], timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (!this.connected) {
        reject(new Error(`${method}: not connected to the intercom`));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from the intercom`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ jsonrpc: '2.0', method, id, ...(params ? { params } : {}) });
    });
  }

  /** Tells the intercom something that takes no answer. */
  notify(method: string, params?: unknown[]): void {
    if (this.connected) {
      this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
    }
  }

  /** Hangs up and closes. The intercom gets a moment to take the hangup first. */
  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    if (this.connected) {
      try {
        await this.request('hangup', undefined, HANGUP_TIMEOUT_MS);
      } catch {
        // It closes either way.
      }
    }
    this.shutdown();
  }

  private shutdown(): void {
    this.closed = true;
    this.failConnect?.(new Error('the signalling connection closed'));
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`${request.method}: the signalling connection closed`));
    }
    this.pending.clear();
    const socket = this.socket;
    this.socket = undefined;
    if (socket) {
      // Keep an error listener: a socket closed while connecting still reports one.
      socket.removeAllListeners('message');
      socket.removeAllListeners('close');
      try {
        socket.close();
      } catch {
        socket.terminate();
      }
    }
  }

  private handleMessage(data: RawData, ready: () => void): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(rawToString(data)) as JsonRpcMessage;
    } catch {
      this.options.log.debug(`${this.options.label} Signalling message that is not JSON, ignored.`);
      return;
    }

    if (typeof message.method === 'string') {
      const params = Array.isArray(message.params) ? message.params : [];
      if (typeof message.id === 'number') {
        void this.handleRequest(message.id, message.method, params);
      } else if (message.method === 'ready') {
        ready();
      } else {
        this.options.onNotification?.(message.method, params);
      }
      return;
    }

    if (typeof message.id === 'number') {
      const request = this.pending.get(message.id);
      if (!request) {
        return;
      }
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      // The intercom reports a failure as an `error`, or as a `result` with a code that is not 2xx.
      const code = message.result?.code;
      if (message.error) {
        request.reject(new Error(`${request.method}: ${message.error.message} (${message.error.code})`));
      } else if (typeof code === 'number' && (code < 200 || code > 299)) {
        request.reject(new Error(`${request.method}: ${message.result?.message ?? 'refused'} (${code})`));
      } else {
        request.resolve(message.result?.data);
      }
    }
  }

  private async handleRequest(id: number, method: string, params: unknown[]): Promise<void> {
    try {
      let data: unknown;
      if (method === 'authenticate') {
        data = this.answerChallenge(params);
      } else if (method === 'reachMode') {
        data = [2]; // reached directly, on the local network
      } else if (this.options.onRequest) {
        data = await this.options.onRequest(method, params);
      } else {
        throw new Error(`Method not found: ${method}`);
      }
      this.send({ jsonrpc: '2.0', id, result: { code: 200, message: 'Ok', ...(data !== undefined ? { data } : {}) } });
    } catch (error) {
      const message = (error as Error).message;
      this.send({ jsonrpc: '2.0', id, error: { code: method === 'authenticate' ? 401 : -32601, message } });
      if (method === 'authenticate') {
        // Without a login the intercom never gets ready: no point in waiting for it.
        this.failConnect?.(new Error(`could not answer the intercom's login challenge: ${message}`));
      }
    }
  }

  /** `[user, RSA(aesKeyHex:ivHex:challenge), AES-256-CBC(token)]`, both base64. */
  private answerChallenge(params: unknown[]): [string, string, string] {
    const [challenge, modulus, exponent, fullKey] = params.map((value) => (typeof value === 'string' && value ? value : undefined));
    if (!challenge) {
      throw new Error('the challenge is missing');
    }
    const token = this.options.token();
    if (!token) {
      throw new Error('no Miniserver token (not connected to the Miniserver?)');
    }

    const key = randomBytes(32);
    const iv = randomBytes(16);
    const cipher = createCipheriv('aes-256-cbc', key, iv);
    const encryptedToken = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]).toString('base64');

    const session = publicEncrypt(
      { key: createRsaPublicKey(modulus, exponent, fullKey), padding: constants.RSA_PKCS1_PADDING },
      Buffer.from(`${key.toString('hex')}:${iv.toString('hex')}:${challenge}`, 'utf8'),
    ).toString('base64');

    return [this.options.username, session, encryptedToken];
  }

  private send(message: JsonRpcMessage): void {
    try {
      this.socket?.send(JSON.stringify(message));
    } catch (error) {
      this.options.log.debug(`${this.options.label} Signalling send failed: ${(error as Error).message}`);
    }
  }
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  return Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data).toString('utf8');
}
