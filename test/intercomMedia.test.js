const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const hap = require('hap-nodejs');
const { WebSocketServer } = require('ws');

const { JpegFrameSplitter, jpegSize } = require('../dist/intercom/media/jpegFrames');
const { Fmp4Segmenter } = require('../dist/intercom/media/fmp4');
const { MjpegSource, FramePump } = require('../dist/intercom/media/MjpegSource');
const { toPcm, PCM_RATE } = require('../dist/intercom/media/pcm');
const { ffmpegEncoders } = require('../dist/intercom/media/Ffmpeg');
const { RecordingDelegate, recordingArguments, videoFilter } = require('../dist/intercom/hksv/RecordingDelegate');
const { audioEncoderArguments } = require('../dist/intercom/hksv/StreamingDelegate');
const { IntercomSignaling } = require('../dist/intercom/webrtc/IntercomSignaling');
const { changedShare, isMotion } = require('../dist/intercom/services/CameraMotionSensor');

// The intercom's media path without an intercom: the pure parts on made-up bytes, and
// the pipeline (camera stream → prebuffer → HKSV fragments) against a local MJPEG
// server, with the real ffmpeg where there is one.

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

/** A minimal JPEG: SOI, an APP0 with `padding` bytes (which may contain FF D9), SOF0, SOS, entropy data, EOI. */
function jpeg({ width = 16, height = 8, padding = Buffer.alloc(0), scan = Buffer.from([0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56]) } = {}) {
  const segment = (marker, body) => Buffer.concat([Buffer.from([0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff]), body]);
  const sof = Buffer.alloc(15);
  sof.writeUInt8(8, 0);
  sof.writeUInt16BE(height, 1);
  sof.writeUInt16BE(width, 3);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    segment(0xe0, padding),
    segment(0xc0, sof),
    segment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    scan,
    Buffer.from([0xff, 0xd9]),
  ]);
}

function multipart(frames, { contentLength = true } = {}) {
  return Buffer.concat(frames.map((frame) => Buffer.concat([
    Buffer.from(`--athene\r\nContent-Type: image/jpeg\r\n${contentLength ? `Content-Length: ${frame.length}\r\n` : ''}\r\n`),
    frame,
    Buffer.from('\r\n'),
  ])));
}

test('the JPEG splitter finds every frame of a multipart stream, however it is cut into chunks', () => {
  const frames = [jpeg(), jpeg({ padding: Buffer.from([0xff, 0xd9, 0xff, 0xd8, 1, 2]) }), jpeg({ scan: Buffer.alloc(300, 7) })];
  for (const contentLength of [true, false]) {
    const body = multipart(frames, { contentLength });
    for (const size of [1, 7, 64, body.length]) {
      const splitter = new JpegFrameSplitter();
      const found = [];
      for (let at = 0; at < body.length; at += size) {
        found.push(...splitter.push(body.subarray(at, at + size)));
      }
      assert.equal(found.length, frames.length, `chunks of ${size}, Content-Length ${contentLength}`);
      found.forEach((frame, index) => assert.ok(frame.equals(frames[index]), `frame ${index} intact`));
    }
  }
});

test('the JPEG splitter does not trust a wrong Content-Length, and gets past noise', () => {
  const frame = jpeg();
  const lying = Buffer.concat([Buffer.from(`--b\r\nContent-Length: ${frame.length - 3}\r\n\r\n`), frame, Buffer.from('\r\n')]);
  const splitter = new JpegFrameSplitter();
  const found = splitter.push(Buffer.concat([Buffer.from([0xff, 0xd8, 0x00, 0x01]), lying, frame]));
  assert.equal(found.length, 2);
  assert.ok(found[0].equals(frame) && found[1].equals(frame));
  assert.deepEqual(jpegSize(frame), { width: 16, height: 8 });
});

function box(type, size) {
  const data = Buffer.alloc(size, 1);
  data.writeUInt32BE(size, 0);
  data.write(type, 4, 'latin1');
  return data;
}

test('fragmented MP4 is cut into the initialization segment and moof+mdat fragments', () => {
  const boxes = [box('ftyp', 24), box('moov', 700), box('moof', 100), box('mdat', 5000), box('moof', 90), box('mdat', 4000), box('mfra', 30)];
  const stream = Buffer.concat(boxes);
  const segmenter = new Fmp4Segmenter();
  const segments = [];
  for (let at = 0; at < stream.length; at += 333) {
    segments.push(...segmenter.push(stream.subarray(at, at + 333)));
  }
  assert.deepEqual(segments.map((segment) => [segment.kind, segment.data.length]), [['init', 724], ['fragment', 5100], ['fragment', 4090]]);
  assert.ok(segments[1].data.equals(Buffer.concat([boxes[2], boxes[3]])));
});

test('microphone audio is brought to 16 kHz mono, whatever the intercom delivers', () => {
  // The intercom's G.711 arrives as 8 kHz mono, 10 ms at a time.
  const eightK = Int16Array.from({ length: 80 }, (_, index) => index * 100);
  const upsampled = toPcm(eightK, 8000, 1);
  assert.equal(upsampled.length, 160 * 2, '10 ms at 16 kHz');
  assert.equal(upsampled.readInt16LE(0), 0);
  assert.equal(upsampled.readInt16LE(2), 50, 'interpolated between two samples');
  assert.equal(upsampled.readInt16LE(4), 100);

  const stereo = Int16Array.from([100, 300, -200, -400]);
  assert.deepEqual([...new Int16Array(toPcm(stereo, PCM_RATE, 2).buffer.slice(0, 4))], [200, -300]);
  assert.equal(toPcm(new Int16Array(480), 48000, 1).length, 160 * 2);
});

test('motion is a part of the picture that changed: not noise, and not the light going on', () => {
  const cells = 64 * 36;
  const still = Buffer.alloc(cells, 100);
  const noisy = Buffer.from(still.map((value, index) => value + (index % 3) * 4)); // every cell a little off
  assert.equal(isMotion(changedShare(still, noisy)), false, 'sensor noise and a change of JPEG quality');

  const somebody = Buffer.from(still);
  somebody.fill(30, 500, 560); // 60 of 2304 cells: a figure at the door
  assert.equal(isMotion(changedShare(still, somebody)), true);

  const lightsOn = Buffer.alloc(cells, 200);
  assert.equal(isMotion(changedShare(still, lightsOn)), false, 'the whole picture at once is the light');
  assert.equal(changedShare(still, still), 0);
});

const RECORDING = {
  prebufferLength: 4000,
  eventTriggerTypes: [hap.EventTriggerOption.MOTION],
  mediaContainerConfiguration: { type: hap.MediaContainerType.FRAGMENTED_MP4, fragmentLength: 4000 },
  videoCodec: {
    type: hap.VideoCodecType.H264,
    parameters: { profile: hap.H264Profile.HIGH, level: hap.H264Level.LEVEL4_0, bitRate: 2000, iFrameInterval: 4000 },
    resolution: [1280, 720, 30],
  },
  audioCodec: { type: hap.AudioRecordingCodecType.AAC_LC, audioChannels: 1, samplerate: hap.AudioRecordingSamplerate.KHZ_32, bitrate: 64 },
};

function option(args, name) {
  return args[args.indexOf(name) + 1];
}

test('an HKSV recording is encoded as HomeKit selected it', () => {
  const args = recordingArguments(RECORDING, 20, true, new Set(['libx264', 'libfdk_aac']), hap);
  assert.equal(option(args, '-framerate'), '20');
  assert.equal(option(args, '-profile:v'), 'high');
  assert.equal(option(args, '-level:v'), '4.0');
  assert.equal(option(args, '-b:v'), '2000k');
  // A fragment starts on a key frame and is no longer than selected: one key frame per 4 s, at 20 fps.
  assert.equal(option(args, '-g'), '80');
  assert.equal(option(args, '-force_key_frames'), 'expr:gte(t,n_forced*4)');
  assert.equal(option(args, '-codec:a'), 'libfdk_aac');
  assert.equal(option(args, '-profile:a'), 'aac_low');
  assert.equal(option(args, '-ar', args.indexOf('-codec:a')), '16000', 'the PCM input rate comes first');
  assert.equal(args[args.lastIndexOf('-ar') + 1], '32k');
  assert.ok(args.includes('pipe:3'), 'audio on its own pipe');
  assert.match(option(args, '-movflags'), /frag_keyframe\+empty_moov\+default_base_moof/);

  const withoutFdk = recordingArguments(RECORDING, 20, true, new Set(['libx264', 'aac']), hap);
  assert.equal(option(withoutFdk, '-codec:a'), 'aac', 'ffmpeg\'s own AAC-LC where libfdk_aac is missing');

  // HomeKit has recording audio off: no audio track at all.
  const silent = recordingArguments(RECORDING, 20, false, new Set(), hap);
  assert.ok(silent.includes('-an') && !silent.includes('pipe:3'));

  // A shorter key frame interval than the fragment wins.
  const shortGop = recordingArguments({ ...RECORDING, videoCodec: { ...RECORDING.videoCodec, parameters: { ...RECORDING.videoCodec.parameters, iFrameInterval: 2000 } } }, 25, false, new Set(), hap);
  assert.equal(option(shortGop, '-g'), '50');
  assert.match(videoFilter(1280, 720), /in_range=pc:out_range=tv/);
});

test('live audio is encoded as HomeKit asked, or not at all when this ffmpeg cannot', () => {
  const eld = { audio: { codec: hap.AudioStreamingCodecType.AAC_ELD, sample_rate: hap.AudioStreamingSamplerate.KHZ_16, channel: 1, max_bit_rate: 24, packet_time: 30 } };
  const args = audioEncoderArguments(eld, new Set(['libfdk_aac']), hap);
  assert.equal(option(args, '-profile:a'), 'aac_eld');
  assert.equal(option(args, '-ar'), '16k');
  assert.equal(audioEncoderArguments(eld, new Set(['aac']), hap), undefined, 'AAC-ELD needs libfdk_aac');

  const opus = { audio: { ...eld.audio, codec: hap.AudioStreamingCodecType.OPUS, sample_rate: hap.AudioStreamingSamplerate.KHZ_24, packet_time: 20 } };
  const opusArgs = audioEncoderArguments(opus, new Set(['libopus']), hap);
  assert.equal(option(opusArgs, '-codec:a'), 'libopus');
  assert.equal(option(opusArgs, '-ar'), '24k');
});

/** An MJPEG camera on localhost: `fps` frames a second to every client, and a count of its clients. */
async function mjpegCamera(frame, fps = 20) {
  const clients = new Set();
  let connections = 0;
  const server = http.createServer((request, response) => {
    if (request.headers.authorization !== `Basic ${Buffer.from('user:pass').toString('base64')}`) {
      response.writeHead(401).end();
      return;
    }
    connections++;
    response.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace;boundary=athene' });
    clients.add(response);
    response.on('close', () => clients.delete(response));
  });
  const timer = setInterval(() => clients.forEach((client) => client.write(multipart([frame]))), 1000 / fps);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/mjpg/video.mjpg`,
    auth: Buffer.from('user:pass').toString('base64'),
    clients,
    connections: () => connections,
    dropClients: () => clients.forEach((client) => client.destroy()),
    close: () => {
      clearInterval(timer);
      clients.forEach((client) => client.destroy());
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the camera has one connection, shared by all who need pictures, and it comes back when lost', async () => {
  const camera = await mjpegCamera(jpeg());
  const source = new MjpegSource({ log: silentLog, label: '[t]', location: camera, ffmpeg: () => 'ffmpeg' });
  try {
    assert.equal(camera.connections(), 0, 'nobody watches: not connected');

    const first = source.hold();
    const second = source.hold();
    const frame = await source.fresh(1000, 3000);
    assert.deepEqual(jpegSize(frame.jpeg), { width: 16, height: 8 });
    assert.equal(camera.connections(), 1, 'two holders, a snapshot: one connection');

    source.keepHistory(2000);
    await wait(700);
    assert.ok(source.history(0).length >= 8, 'the last seconds are kept (the prebuffer)');
    assert.ok(Math.abs(source.frameRate - 20) < 5, `frame rate measured (${source.frameRate.toFixed(1)})`);

    camera.dropClients();
    await wait(1200);
    assert.equal(camera.connections(), 2, 'reconnected after the stream was lost');
    assert.ok(source.latest(500), 'and pictures arrive again');

    first();
    second();
  } finally {
    source.dispose();
    await wait(100);
    assert.equal(camera.clients.size, 0, 'disposed: disconnected');
    await camera.close();
  }
});

test('wrong credentials are reported, not taken for a camera', async () => {
  const camera = await mjpegCamera(jpeg());
  const warnings = [];
  const log = { ...silentLog, warn: (message) => warnings.push(message) };
  const source = new MjpegSource({ log, label: '[t]', location: { url: camera.url, auth: '' }, ffmpeg: () => 'ffmpeg' });
  try {
    await assert.rejects(source.fresh(1000, 4500), /No picture/);
    assert.match(warnings[0], /HTTP 401 \(check the intercom user\)/, 'warned once it keeps failing');
  } finally {
    source.dispose();
    await camera.close();
  }
});

test('the frame pump gives an encoder a constant frame rate, starting in the prebuffer', async () => {
  const camera = await mjpegCamera(jpeg(), 10);
  const source = new MjpegSource({ log: silentLog, label: '[t]', location: camera, ffmpeg: () => 'ffmpeg' });
  const { PassThrough } = require('node:stream');
  const sink = new PassThrough();
  let bytes = 0;
  sink.on('data', (chunk) => (bytes += chunk.length));
  try {
    source.keepHistory(3000);
    const release = source.hold();
    await wait(1500);
    // 20 fps from a 10 fps camera, 1 s back: about 20 frames at once, then 20 a second.
    const pump = new FramePump({ source, sink, fps: 20, backlogMs: 1000 });
    const atStart = pump.frames;
    assert.ok(atStart >= 17 && atStart <= 22, `the prebuffer is written at once (${atStart} frames)`);
    await wait(1000);
    pump.stop();
    release();
    const live = pump.frames - atStart;
    assert.ok(live >= 17 && live <= 23, `then real time (${live} frames in a second)`);
    await wait(50);
    assert.equal(bytes, pump.frames * jpeg().length, 'whole JPEGs only');
  } finally {
    source.dispose();
    await camera.close();
  }
});

/** The ffmpeg the tests may run, when there is one that can encode H.264. */
async function testFfmpeg() {
  try {
    const path = require('@homebridge/camera-utils').defaultFfmpegPath;
    return path && (await ffmpegEncoders(path)).has('libx264') ? path : undefined;
  } catch {
    return undefined;
  }
}

test('HKSV: the prebuffer and what follows come out as an initialization segment and key-frame fragments', async (t) => {
  const ffmpeg = await testFfmpeg();
  if (!ffmpeg) {
    t.skip('no ffmpeg with libx264 here');
    return;
  }
  // A real picture: ffmpeg must be able to decode it.
  const { execFileSync } = require('node:child_process');
  const picture = execFileSync(ffmpeg, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=1', '-frames:v', '1', '-f', 'mjpeg', 'pipe:1']);
  const camera = await mjpegCamera(picture, 20);
  const source = new MjpegSource({ log: silentLog, label: '[t]', location: camera, ffmpeg: () => ffmpeg });
  const errors = [];
  const log = { ...silentLog, error: (message) => errors.push(message), warn: (message) => errors.push(message) };
  let audioActive = true;
  const delegate = new RecordingDelegate({ hap, log, label: '[t]', source, ffmpeg: () => ffmpeg, audioActive: () => audioActive });

  try {
    // Recording on without a configuration: nothing to prebuffer for yet.
    delegate.updateRecordingActive(true);
    assert.equal(delegate.prebuffering, false);
    const selected = { ...RECORDING, mediaContainerConfiguration: { ...RECORDING.mediaContainerConfiguration, fragmentLength: 1000 },
      videoCodec: { ...RECORDING.videoCodec, parameters: { ...RECORDING.videoCodec.parameters, iFrameInterval: 1000, bitRate: 300 }, resolution: [320, 180, 30] } };
    delegate.updateRecordingConfiguration(selected);
    assert.equal(delegate.prebuffering, true);
    await wait(2500);
    assert.equal(camera.connections(), 1);

    const started = Date.now();
    const packets = [];
    for await (const packet of delegate.handleRecordingStreamRequest(1)) {
      packets.push({ ...packet, at: Date.now() - started });
      if (packets.length === 5) {
        delegate.closeRecordingStream(1, 0); // HomeKit has enough: the generator returns without another packet
      }
    }
    assert.deepEqual(errors, []);
    assert.equal(packets.length, 5);
    assert.equal(packets[0].data.toString('latin1', 4, 8), 'ftyp', 'the initialization segment first');
    assert.ok(packets[0].data.includes(Buffer.from('moov')) && packets[0].data.includes(Buffer.from('mp4a')), 'with an audio track');
    for (const packet of packets.slice(1)) {
      assert.equal(packet.data.toString('latin1', 4, 8), 'moof', 'then fragments');
      assert.equal(packet.isLast, false);
    }
    // 2.5 s were prebuffered, in 1 s fragments: the first two are there at once, not a second apart.
    assert.ok(packets[2].at < 1500, `the prebuffer comes at once (second fragment after ${packets[2].at} ms)`);
    assert.equal(camera.connections(), 1, 'the recording read the shared stream');

    // HomeKit turns recording audio off: the next recording has no audio track.
    audioActive = false;
    for await (const packet of delegate.handleRecordingStreamRequest(2)) {
      assert.ok(!packet.data.includes(Buffer.from('mp4a')), 'no audio track');
      delegate.closeRecordingStream(2, 0);
    }

    delegate.updateRecordingActive(false);
    assert.equal(delegate.prebuffering, false, 'recording off: the prebuffer goes');
  } finally {
    delegate.dispose();
    source.dispose();
    await camera.close();
  }
});

test('HKSV: a camera that gives no picture ends the recording properly', async () => {
  const source = new MjpegSource({ log: silentLog, label: '[t]', location: { url: 'http://127.0.0.1:9/none', auth: '' }, ffmpeg: () => 'ffmpeg' });
  const delegate = new RecordingDelegate({ hap, log: silentLog, label: '[t]', source, ffmpeg: () => process.execPath, audioActive: () => false });
  try {
    delegate.updateRecordingConfiguration(RECORDING);
    delegate.updateRecordingActive(true);
    const packets = [];
    setTimeout(() => delegate.closeRecordingStream(3, undefined), 300); // the home hub's connection drops meanwhile
    for await (const packet of delegate.handleRecordingStreamRequest(3)) {
      packets.push(packet);
    }
    assert.deepEqual(packets, [], 'a closed stream gets nothing more');

    // No configuration selected: the stream is ended with a last packet that is not empty
    // (hap-nodejs before 2.3.1 sends nothing for an empty one).
    delegate.updateRecordingConfiguration(undefined);
    for await (const packet of delegate.handleRecordingStreamRequest(4)) {
      packets.push(packet);
    }
    assert.equal(packets.length, 1);
    assert.equal(packets[0].isLast, true);
    assert.equal(packets[0].data.length, 1);
  } finally {
    delegate.dispose();
    source.dispose();
  }
});

/** An intercom's signalling side: challenges, takes the login, says `ready`, answers `info`. */
async function signalingServer({ acceptLogin = true } = {}) {
  const { generateKeyPairSync } = require('node:crypto');
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const seen = { logins: [], requests: [], protocol: undefined };
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', handleProtocols: (protocols) => [...protocols][0] });
  server.on('connection', (socket) => {
    seen.protocol = socket.protocol;
    socket.send(JSON.stringify({ id: 0, jsonrpc: '2.0', method: 'authenticate',
      params: ['challenge-1', Buffer.from(jwk.n, 'base64url').toString('hex'), '10001'] }));
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.id === 0 && !message.method) {
        seen.logins.push(message);
        if (acceptLogin && message.result) {
          socket.send(JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'reachMode' }));
          socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'ready' }));
          socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'callState', params: [0] }));
        }
        return;
      }
      seen.requests.push(message);
      if (message.method === 'info') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { code: 200, message: 'Ok', data: { callState: 0 } } }));
      } else if (message.method === 'call') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { code: 503, message: 'Busy' } }));
      } else if (message.method === 'hangup') {
        socket.send(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { code: 200, message: 'Ok' } }));
      }
    });
  });
  await new Promise((resolve) => server.once('listening', resolve));
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('intercom signalling: answers the challenge, waits for ready, and takes a refusal for one', async () => {
  const intercom = await signalingServer();
  const notes = [];
  const signaling = new IntercomSignaling({
    log: silentLog, label: '[t]', baseUrl: intercom.baseUrl, username: 'homebridge', token: () => 'the-token',
    onNotification: (method, params) => notes.push([method, params]),
  });
  try {
    await signaling.connect();
    assert.equal(intercom.seen.protocol, 'webrtc-signaling');
    const [user, session, token] = intercom.seen.logins[0].result.data;
    assert.equal(user, 'homebridge');
    assert.equal(Buffer.from(session, 'base64').length, 256, 'the session key under the intercom\'s RSA key');
    assert.equal(Buffer.from(token, 'base64').length, 16, 'the token under AES-256-CBC');

    assert.deepEqual(await signaling.request('info'), { callState: 0 });
    // A refusal can come as a result with a code that is not 2xx.
    await assert.rejects(signaling.request('call', [{ type: 'offer', sdp: '' }, 'new', false]), /call: Busy \(503\)/);
    await wait(20);
    assert.deepEqual(notes, [['callState', [0]]]);
    const reachMode = intercom.seen.requests.find((message) => message.id === 1 && message.result);
    assert.deepEqual(reachMode.result.data, [2], 'reached on the local network');

    await signaling.close();
    assert.equal(intercom.seen.requests.at(-1).method, 'hangup', 'hangs up before it closes');
    assert.equal(signaling.connected, false);
  } finally {
    await intercom.close();
  }
});

test('intercom signalling: without a Miniserver token the login is refused, not skipped', async () => {
  const intercom = await signalingServer();
  const signaling = new IntercomSignaling({ log: silentLog, label: '[t]', baseUrl: intercom.baseUrl, username: 'homebridge', token: () => undefined });
  try {
    await assert.rejects(signaling.connect(), /login challenge: no Miniserver token/);
    await wait(50);
    assert.ok(intercom.seen.logins[0].error, 'the challenge is answered with an error, not an empty success');
    assert.equal(signaling.connected, false);
  } finally {
    await intercom.close();
  }
});
