import type { HostLogger } from '../../HomeKitHost';
import { PCM_RATE, toPcm } from '../media/pcm';
import { IntercomSignaling } from './IntercomSignaling';

// The parts of @roamhq/wrtc this uses (it is an optional peer dependency, loaded when a call starts).
interface RtcTrack { kind?: string; stop?: () => void }
interface RtcAudioData { samples: Int16Array; sampleRate: number; bitsPerSample?: number; channelCount: number; numberOfFrames?: number }
interface RtcAudioSource { createTrack(): RtcTrack; onData(data: RtcAudioData): void }
interface RtcAudioSink { ondata?: ((data: RtcAudioData) => void) | null; stop(): void }
interface RtcDescription { type: string; sdp?: string }
interface RtcCandidate { candidate?: string; sdpMid?: string | null; sdpMLineIndex?: number | null }
interface RtcPeerConnection {
  connectionState?: string;
  onicecandidate?: ((event: { candidate: RtcCandidate | null }) => void) | null;
  onconnectionstatechange?: (() => void) | null;
  ontrack?: ((event: { track?: RtcTrack }) => void) | null;
  addTransceiver(trackOrKind: RtcTrack | string, init?: { direction?: string }): unknown;
  createOffer(): Promise<RtcDescription>;
  setLocalDescription(description: RtcDescription): Promise<void>;
  setRemoteDescription(description: RtcDescription): Promise<void>;
  addIceCandidate(candidate: RtcCandidate): Promise<void>;
  close(): void;
}
interface Wrtc {
  RTCPeerConnection: new (configuration: Record<string, unknown>) => RtcPeerConnection;
  nonstandard?: {
    RTCAudioSource: new () => RtcAudioSource;
    RTCAudioSink: new (track: RtcTrack) => RtcAudioSink;
  };
}

function loadWrtc(): Wrtc {
  let wrtc: Wrtc;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    wrtc = require('@roamhq/wrtc') as Wrtc;
  } catch {
    throw new Error('intercom audio needs the optional dependency @roamhq/wrtc (npm install @roamhq/wrtc)');
  }
  if (!wrtc?.RTCPeerConnection || !wrtc.nonstandard?.RTCAudioSource || !wrtc.nonstandard.RTCAudioSink) {
    throw new Error('@roamhq/wrtc lacks RTCPeerConnection or its audio source/sink');
  }
  return wrtc;
}

export interface IntercomCallOptions {
  log: HostLogger;
  /** Leads each log line, e.g. `[Voordeur]`. */
  label: string;
  /** The intercom's own address: `http://192.168.1.201`. */
  baseUrl: string;
  username: string;
  token: () => string | undefined;
  /** What the intercom's microphone hears: PCM as in ../media/pcm, in real time. */
  onMicrophone: (pcm: Buffer) => void;
  /** The call ended by itself (the intercom hung up, the connection was lost). */
  onEnded: (reason: string) => void;
}

/** 10 ms, the frame the WebRTC audio source takes. */
const FRAME_BYTES = (PCM_RATE / 100) * 2;
/** Speaker audio waiting to be played: more than this is late, and the oldest goes. */
const MAX_QUEUED_FRAMES = 25;
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * One audio call to a Loxone Intercom (Gen 2) over WebRTC: its microphone in, its
 * speaker out.
 *
 * The order is the intercom's: a call is made first (`call … "new"`, here with the
 * video left inactive, so it takes none of the intercom's video slots), and audio is
 * then added to it (`call … "add_audio"`), one transceiver that both sends and
 * receives. The intercom answers with G.711 at 8 kHz; libwebrtc decodes and encodes
 * it, so both directions are PCM here.
 */
export class IntercomCall {
  private readonly signaling: IntercomSignaling;
  private peer?: RtcPeerConnection;
  private source?: RtcAudioSource;
  private sink?: RtcAudioSink;
  private track?: RtcTrack;
  private remoteCandidates: RtcCandidate[] = [];
  private remoteReady = false;

  private speakerQueue: Buffer[] = [];
  private speakerRest: Buffer = Buffer.alloc(0);
  private speakerTimer?: NodeJS.Timeout;
  private ended = false;

  constructor(private readonly options: IntercomCallOptions) {
    this.signaling = new IntercomSignaling({
      log: options.log,
      label: options.label,
      baseUrl: options.baseUrl,
      username: options.username,
      token: options.token,
      onRequest: (method, params) => this.onRequest(method, params),
      onNotification: (method) => {
        if (method === 'kick' || method === 'hangup') {
          this.end(`the intercom ended the call (${method})`);
        }
      },
      onClose: (reason) => this.end(`signalling closed (${reason})`),
    });
  }

  /** Sets the call up; resolves once audio flows both ways. */
  async start(): Promise<void> {
    const wrtc = loadWrtc();
    try {
      await this.signaling.connect();
      if (this.ended) {
        throw new Error('stopped');
      }

      // The intercom is on the local network: host candidates are all it takes.
      const peer = new wrtc.RTCPeerConnection({ iceServers: [] });
      this.peer = peer;
      const connected = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no media connection to the intercom')), CONNECT_TIMEOUT_MS);
        peer.onconnectionstatechange = () => {
          const state = peer.connectionState;
          if (state === 'connected') {
            clearTimeout(timer);
            resolve();
          } else if (state === 'failed' || state === 'closed') {
            clearTimeout(timer);
            reject(new Error(`media connection ${state}`));
            this.end(`media connection ${state}`);
          }
        };
      });
      connected.catch(() => undefined);

      peer.onicecandidate = (event) => this.sendCandidate(event.candidate);
      peer.ontrack = (event) => {
        if (event.track?.kind === 'audio') {
          this.listen(wrtc, event.track);
        }
      };

      peer.addTransceiver('video', { direction: 'inactive' });
      await this.negotiate('new', [false]);

      this.source = new wrtc.nonstandard!.RTCAudioSource();
      this.track = this.source.createTrack();
      peer.addTransceiver(this.track, { direction: 'sendrecv' });
      await this.negotiate('add_audio', [false, 0]);

      await connected;
      this.speakerTimer = setInterval(() => this.playFrame(), 10);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  /** Audio for the intercom's speaker: PCM as in ../media/pcm. */
  speak(pcm: Buffer): void {
    if (this.ended || !this.source) {
      return;
    }
    let data = this.speakerRest.length ? Buffer.concat([this.speakerRest, pcm]) : pcm;
    while (data.length >= FRAME_BYTES) {
      this.speakerQueue.push(data.subarray(0, FRAME_BYTES));
      data = data.subarray(FRAME_BYTES);
    }
    this.speakerRest = Buffer.from(data);
    if (this.speakerQueue.length > MAX_QUEUED_FRAMES) {
      this.speakerQueue.splice(0, this.speakerQueue.length - MAX_QUEUED_FRAMES);
    }
  }

  /** Hangs up. */
  async stop(): Promise<void> {
    this.ended = true;
    this.release();
    await this.signaling.close();
  }

  /** An offer for the call as it stands, the intercom's answer to it, and the candidates that waited for it. */
  private async negotiate(mode: 'new' | 'add_audio', rest: unknown[]): Promise<void> {
    const peer = this.peer!;
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    const answer = await this.signaling.request('call', [{ type: offer.type, sdp: offer.sdp ?? '' }, mode, ...rest]);
    if (this.ended) {
      throw new Error('stopped');
    }
    const description = answer as RtcDescription | undefined;
    if (!description || typeof description.sdp !== 'string' || typeof description.type !== 'string') {
      throw new Error(`the intercom gave no answer to "${mode}"`);
    }
    await peer.setRemoteDescription({ type: description.type, sdp: description.sdp });
    this.remoteReady = true;
    for (const candidate of this.remoteCandidates.splice(0)) {
      await this.addCandidate(candidate);
    }
  }

  private async onRequest(method: string, params: unknown[]): Promise<unknown> {
    if (method !== 'addIceCandidate') {
      throw new Error(`Method not found: ${method}`);
    }
    const [candidate, index, mid] = params;
    if (typeof candidate !== 'string' || !candidate) {
      return undefined;
    }
    const init: RtcCandidate = {
      candidate,
      sdpMLineIndex: typeof index === 'number' ? index : undefined,
      sdpMid: typeof mid === 'string' ? mid : undefined,
    };
    if (this.remoteReady) {
      await this.addCandidate(init);
    } else {
      this.remoteCandidates.push(init);
    }
    return undefined;
  }

  private async addCandidate(candidate: RtcCandidate): Promise<void> {
    try {
      await this.peer?.addIceCandidate(candidate);
    } catch (error) {
      // A candidate for a media section this call does not use (the inactive video), or IPv6 without a route.
      this.options.log.debug(`${this.options.label} Intercom candidate not taken: ${(error as Error).message}`);
    }
  }

  private sendCandidate(candidate: RtcCandidate | null): void {
    if (this.ended) {
      return;
    }
    if (!candidate) {
      this.signaling.notify('iceGatheringFinished');
      return;
    }
    const line = candidate.candidate;
    // The intercom refuses IPv6 candidates ("Failed to add ice candidate"); it is reached over IPv4.
    if (!line || / [0-9a-f]*:[0-9a-f:]+ \d+ typ /i.test(line)) {
      return;
    }
    this.signaling.request('addIceCandidate', [line, candidate.sdpMLineIndex ?? 0, candidate.sdpMid ?? '0']).catch((error: Error) => {
      this.options.log.debug(`${this.options.label} ${error.message}`);
    });
  }

  private listen(wrtc: Wrtc, track: RtcTrack): void {
    this.sink?.stop();
    const sink = new wrtc.nonstandard!.RTCAudioSink(track);
    sink.ondata = (data) => {
      if (this.ended || !data.samples.length) {
        return;
      }
      try {
        this.options.onMicrophone(toPcm(data.samples, data.sampleRate, data.channelCount));
      } catch (error) {
        this.options.log.debug(`${this.options.label} Microphone audio not handled: ${(error as Error).message}`);
      }
    };
    this.sink = sink;
  }

  /**
   * One 10 ms frame to the speaker per tick: the audio source takes exactly that, at the
   * pace it is played. With nothing to say the frame is silence: an intercom that gets no
   * audio from its caller for some eight seconds stops sending its own and drops the call.
   */
  private playFrame(): void {
    const source = this.source;
    if (!source) {
      return;
    }
    // Two when the queue has grown: a timer that fires late must not turn into delay at the door.
    const count = this.speakerQueue.length > 6 ? 2 : 1;
    for (let played = 0; played < count; played++) {
      const frame = this.speakerQueue.shift();
      const samples = new Int16Array(FRAME_BYTES / 2);
      if (frame) {
        Buffer.from(samples.buffer).set(frame);
      }
      try {
        source.onData({ samples, sampleRate: PCM_RATE, bitsPerSample: 16, channelCount: 1, numberOfFrames: samples.length });
      } catch (error) {
        this.options.log.debug(`${this.options.label} Speaker audio not taken: ${(error as Error).message}`);
      }
    }
  }

  private end(reason: string): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    this.release();
    void this.signaling.close();
    this.options.onEnded(reason);
  }

  private release(): void {
    if (this.speakerTimer) {
      clearInterval(this.speakerTimer);
      this.speakerTimer = undefined;
    }
    this.speakerQueue = [];
    this.speakerRest = Buffer.alloc(0);
    try {
      if (this.sink) {
        this.sink.ondata = null;
        this.sink.stop();
      }
      this.track?.stop?.();
      if (this.peer) {
        this.peer.onicecandidate = null;
        this.peer.onconnectionstatechange = null;
        this.peer.ontrack = null;
        this.peer.close();
      }
    } catch (error) {
      this.options.log.debug(`${this.options.label} Closing the intercom call: ${(error as Error).message}`);
    }
    this.sink = undefined;
    this.source = undefined;
    this.track = undefined;
    this.peer = undefined;
  }
}
