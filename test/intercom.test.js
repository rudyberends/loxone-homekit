const assert = require('node:assert/strict');
const test = require('node:test');
const hap = require('hap-nodejs');

const { IntercomBinder, intercomSettings } = require('../dist/intercom');

// The intercom binder against hap-nodejs' own Accessory, with fake Loxone handles.
// The camera itself (ffmpeg, HKSV) needs a real intercom; these tests cover the
// binding lifecycle around it.

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

function context(config = {}) {
  return {
    hap,
    log: silentLog,
    settings: intercomSettings(config),
    communicationToken: () => undefined,
    onShutdown: () => undefined,
  };
}

/** A fake typed handle: named states, with listeners that can be counted and fired. */
function handle({ uuid, type, name, states = {}, details = {}, extra = {} }) {
  const listeners = new Map();
  const values = { ...states };
  return {
    uuid,
    type,
    name,
    control: { details, stateNames: Object.keys(states), subControls: new Map() },
    ...extra,
    state: (state) => (state in values ? { booleanValue: Boolean(values[state]), value: values[state] } : undefined),
    onState(state, listener, options) {
      if (!(state in values)) {
        throw new Error(`no state ${state}`);
      }
      const set = listeners.get(state) ?? new Set();
      listeners.set(state, set);
      set.add(listener);
      if (options?.emitCurrent) {
        listener({});
      }
      return () => set.delete(listener);
    },
    listenerCount: (state) => listeners.get(state)?.size ?? 0,
    set(state, value) {
      values[state] = value;
      listeners.get(state)?.forEach((listener) => listener({}));
    },
  };
}

/** An IntercomV2 at a (documentation-range) address, and the client around it. */
function intercomV2(items, address = '192.0.2.10') {
  const control = handle({
    uuid: 'aaaa-0001',
    type: 'IntercomV2',
    name: 'Voordeur',
    states: { bell: false, address },
    details: { deviceUuid: 'aaaa-0000' },
    extra: { bell: false, address },
  });
  const client = { item: () => undefined, items: () => items };
  return { control, client };
}

function motionValue(accessory) {
  return accessory.getServiceById(hap.Service.MotionSensor, 'intercom-native-motion')
    .getCharacteristic(hap.Characteristic.MotionDetected).value;
}

test('IntercomV2 native motion is bound anew with each binding, and the old one let go', () => {
  const binder = new IntercomBinder(context());
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));

  const motionA = handle({ uuid: 'aaaa-0002', type: 'InfoOnlyDigital', name: 'Beweging', states: { active: false } });
  const first = intercomV2([motionA]);
  const disposeFirst = binder.bind(accessory, first.control, first.client, true);
  assert.equal(motionA.listenerCount('active'), 1);
  motionA.set('active', true);
  assert.equal(motionValue(accessory), true);

  // A Loxone Config change reloads the structure: every handle is new, and the coordinator re-binds.
  disposeFirst();
  const motionB = handle({ uuid: 'aaaa-0002', type: 'InfoOnlyDigital', name: 'Beweging', states: { active: true } });
  const second = intercomV2([motionB]);
  const disposeSecond = binder.bind(accessory, second.control, second.client, true);

  assert.equal(motionA.listenerCount('active'), 0, 'the stale handle is let go');
  assert.equal(motionB.listenerCount('active'), 1, 'the fresh handle drives the sensor');
  motionB.set('active', false);
  assert.equal(motionValue(accessory), false);

  disposeSecond();
  assert.equal(motionB.listenerCount('active'), 0);
});

/** The streaming delegate behind an accessory's camera controller (hap-nodejs internals, for inspection). */
function cameraDelegate(accessory) {
  return accessory.activeCameraController?.delegate;
}

test('an IntercomV2 that gets a new address keeps its camera and streams from there', () => {
  const binder = new IntercomBinder(context());
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const { control, client } = intercomV2([], '192.0.2.10');

  const dispose = binder.bind(accessory, control, client, true);
  const controller = accessory.activeCameraController;
  assert.ok(controller, 'a camera on the first address');
  assert.equal(cameraDelegate(accessory).streamUrl, 'http://192.0.2.10/mjpg/video.mjpg');

  // The intercom's DHCP lease changes: the `address` state brings the new one.
  control.address = '192.0.2.20';
  control.set('address', '192.0.2.20');
  assert.equal(accessory.activeCameraController, controller, 'the same controller (HKSV settings kept)');
  assert.equal(cameraDelegate(accessory).streamUrl, 'http://192.0.2.20/mjpg/video.mjpg');
  assert.equal(cameraDelegate(accessory).twoWayAudioContext.signalingBaseUrl, 'http://192.0.2.20');

  // A Loxone Config change re-binds with the address the fresh handle has.
  dispose();
  const rebound = intercomV2([], '192.0.2.30');
  binder.bind(accessory, rebound.control, rebound.client, true);
  assert.equal(accessory.activeCameraController, controller);
  assert.equal(cameraDelegate(accessory).streamUrl, 'http://192.0.2.30/mjpg/video.mjpg');
});
