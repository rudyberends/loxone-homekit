const assert = require('node:assert/strict');
const test = require('node:test');
const crypto = require('node:crypto');

const { AccessoryNameRegistry, sanitizeName } = require('../dist/AccessoryNameRegistry');
const { normalizeLoxoneConfig, validateLoxoneConnectionConfig } = require('../dist/LoxoneConfig');
const rsa = require('../dist/intercom/webrtc/rsa');
const ffmpegArgs = require('../dist/intercom/hksv/ffmpegArgs');

// Supporting glue that survives the binding migration: the name registry, the
// config normaliser, and the HKSV camera helpers.

test('AccessoryNameRegistry sanitizes names and keeps duplicates unique', () => {
  const registry = new AccessoryNameRegistry();

  assert.equal(registry.generate('Living (A)', 'Lamp #1', 'uuid-1'), 'Living A Lamp 1');
  assert.equal(registry.generate('Living (A)', 'Lamp #1', 'uuid-2'), 'Living A Lamp 1 1');
  assert.equal(registry.generate('Living (A)', 'Lamp #1', 'uuid-1'), 'Living A Lamp 1');

  // Own-bridge rooms (prefixRoom=false): no room prefix, and a baked-in room prefix is stripped.
  assert.equal(registry.generate('Woonkamer', 'Tafellamp', 'b-1', false, false), 'Tafellamp');
  assert.equal(registry.generate('Woonkamer', 'Woonkamer Spots', 'b-2', false, false), 'Spots');
  // A control named exactly after its room keeps its name (e.g. the room controller).
  assert.equal(registry.generate('Woonkamer', 'Woonkamer', 'b-3', false, false), 'Woonkamer');

  // Renamed in Loxone Config (a reloaded structure): the control gets the new name, the old is free.
  assert.equal(registry.generate('Woonkamer', 'D03 Smartactor', 'r-1'), 'Woonkamer D03 Smartactor');
  assert.equal(registry.generate('Woonkamer', 'Trimless spots', 'r-1'), 'Woonkamer Trimless spots');
  assert.equal(registry.generate('Woonkamer', 'D03 Smartactor', 'r-2'), 'Woonkamer D03 Smartactor');
});

test('sanitizeName strips HAP-invalid characters so names start/end with a letter or number', () => {
  // The exact names HAP-NodeJS warned about.
  assert.equal(sanitizeName('Zone #4'), 'Zone 4');
  assert.equal(sanitizeName('Autopilot (N)'), 'Autopilot N');
  assert.equal(sanitizeName('Autopilot (D)'), 'Autopilot D');
  assert.equal(sanitizeName('InloopKast 100%'), 'InloopKast 100');
  // Keeps letters, numbers, spaces, apostrophes.
  assert.equal(sanitizeName("Kid's room 2"), "Kid's room 2");
  // All-symbol input degrades to '' (callers fall back).
  assert.equal(sanitizeName('###'), '');
});

test('normalizeLoxoneConfig trims exclusions and normalizes room filters', () => {
  const normalized = normalizeLoxoneConfig({
    Exclusions: ' Switch,Dimmer ,, ',
    roomfilter: { type: 'inclusion', list: ' Kitchen, Living ' },
  });

  assert.deepEqual(normalized.excludedTypes, ['Switch', 'Dimmer']);
  assert.deepEqual(normalized.roomFilter, { type: 'inclusion', rooms: ['kitchen', 'living'] });
});

test('validateLoxoneConnectionConfig reports missing credentials and invalid ports', () => {
  assert.deepEqual(validateLoxoneConnectionConfig({
    host: '192.168.1.10', username: 'homebridge', password: 'secret', port: 80,
  }), []);

  assert.deepEqual(validateLoxoneConnectionConfig({
    host: ' ', username: '', password: undefined, port: 70000,
  }), [
    'host is required',
    'username is required',
    'password is required',
    'port must be a number between 1 and 65535',
  ]);
});

test('rsa.createRsaPublicKey parses PEM, JWK components, and hex DER', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  const der = publicKey.export({ type: 'spki', format: 'der' });

  // OAEP round-trip: only verifies the parsed public key is usable. (PKCS1 private
  // decryption is disabled on modern Node — CVE-2023-46809 — and the real talkback
  // path only ever publicEncrypts, which is unaffected.)
  const roundTrip = (key) => {
    const enc = crypto.publicEncrypt({ key, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from('hello'));
    const dec = crypto.privateDecrypt({ key: privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, enc);
    return dec.toString('utf8');
  };

  assert.equal(roundTrip(rsa.createRsaPublicKey(undefined, undefined, pem)), 'hello', 'PEM text');
  assert.equal(roundTrip(rsa.createRsaPublicKey(jwk.n, jwk.e, undefined)), 'hello', 'JWK n/e components');
  assert.equal(roundTrip(rsa.createRsaPublicKey(undefined, undefined, der.toString('hex'))), 'hello', 'hex DER');

  // What the intercom sends: modulus and exponent as hex ("10001" is 65537), and the certificate that carries the key.
  const hexModulus = Buffer.from(jwk.n, 'base64url').toString('hex');
  const fromHex = rsa.createRsaPublicKey(hexModulus, '10001', undefined);
  assert.equal(fromHex.export({ format: 'jwk' }).e, 'AQAB', 'a hex exponent is not read as decimal');
  assert.equal(roundTrip(fromHex), 'hello', 'hex modulus and exponent');
  assert.equal(roundTrip(rsa.createRsaPublicKey('00', '10001', pem)), 'hello', 'the full key is preferred over the components');

  assert.throws(() => rsa.createRsaPublicKey(undefined, undefined, undefined));
});

test('ffmpegArgs tokenizer honours quotes and extractHost parses URLs', () => {
  assert.deepEqual(
    ffmpegArgs.tokenizeFfmpegArgs('-i rtsp://cam/stream -af "volume=2.0" -f s16le'),
    ['-i', 'rtsp://cam/stream', '-af', 'volume=2.0', '-f', 's16le'],
  );
  assert.deepEqual(ffmpegArgs.tokenizeFfmpegArgs("-x 'a b c'"), ['-x', 'a b c']);
  assert.deepEqual(ffmpegArgs.tokenizeFfmpegArgs(''), []);

  assert.equal(ffmpegArgs.extractHost('http://192.168.1.20:8080/mjpg/video.mjpg'), '192.168.1.20:8080');
  assert.equal(ffmpegArgs.extractHost('http://192.168.1.20:80/mjpg/video.mjpg'), '192.168.1.20');
  assert.equal(ffmpegArgs.extractHost('not a url'), null);
});
