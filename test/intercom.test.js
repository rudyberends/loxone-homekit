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

/** The camera the binder gave an accessory (the binder's internals, for inspection). */
function shown(binder, accessory) {
  return binder.cameras.cameras.get(accessory.UUID);
}

test('an IntercomV2 that gets a new address keeps its camera and streams from there', () => {
  const binder = new IntercomBinder(context({ Advanced: { EnableTwoWayAudio: true } }));
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const { control, client } = intercomV2([], '192.0.2.10');

  const dispose = binder.bind(accessory, control, client, true);
  const controller = accessory.activeCameraController;
  const { camera } = shown(binder, accessory);
  assert.ok(controller, 'a camera on the first address');
  assert.equal(camera.video.url, 'http://192.0.2.10/mjpg/video.mjpg');
  assert.ok(camera.audio, 'an IntercomV2 with two-way audio on has its own sound');

  // The intercom's DHCP lease changes: the `address` state brings the new one.
  control.address = '192.0.2.20';
  control.set('address', '192.0.2.20');
  assert.equal(accessory.activeCameraController, controller, 'the same controller (HKSV settings kept)');
  assert.equal(camera.video.url, 'http://192.0.2.20/mjpg/video.mjpg');
  assert.equal(camera.current.intercomUrl, 'http://192.0.2.20', 'and its audio is reached there too');

  // A Loxone Config change re-binds with the address the fresh handle has.
  dispose();
  const rebound = intercomV2([], '192.0.2.30');
  const disposeRebound = binder.bind(accessory, rebound.control, rebound.client, true);
  assert.equal(accessory.activeCameraController, controller);
  assert.equal(shown(binder, accessory).camera, camera);
  assert.equal(camera.video.url, 'http://192.0.2.30/mjpg/video.mjpg');
  disposeRebound(true);
});

test('the intercom is a video doorbell: the bell rings it, and HKSV records on its motion sensor', () => {
  const binder = new IntercomBinder(context({ enableHKSV: true }));
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const { control, client } = intercomV2([]);
  const dispose = binder.bind(accessory, control, client, true);
  const { camera, motion } = shown(binder, accessory);

  const doorbell = accessory.getService(hap.Service.Doorbell);
  assert.equal(doorbell.isPrimaryService, true, 'the Doorbell is the primary service');
  assert.ok(camera.controller instanceof hap.DoorbellController);

  const presses = [];
  const press = doorbell.getCharacteristic(hap.Characteristic.ProgrammableSwitchEvent);
  press.on('change', (change) => presses.push(change.newValue));
  control.bell = true;
  control.set('bell', true);
  assert.deepEqual(presses, [hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS]);
  // The state arrives again while the bell still rings: that is no second press.
  control.set('bell', true);
  assert.equal(presses.length, 1);
  control.bell = false;
  control.set('bell', false);
  control.bell = true;
  control.set('bell', true);
  assert.equal(presses.length, 2, 'the next press rings again');

  // The snapshot motion sensor is the one linked to the recording management: HomeKit records on it,
  // and switches it off with the camera (StatusActive).
  const sensor = accessory.getService(hap.Service.MotionSensor);
  assert.equal(motion.service, sensor);
  assert.equal(camera.controller.motionService, sensor);
  assert.ok(sensor.testCharacteristic(hap.Characteristic.StatusActive));
  assert.ok(camera.controller.recordingManagement.recordingManagementService.linkedServices.includes(sensor));
  assert.equal(motion.watching, true, 'the camera is on: the sensor watches the stream');

  // "Recording audio" is read where hap-nodejs keeps it; off until HomeKit turns it on.
  assert.equal(camera.recordingAudioActive(), false);
  camera.controller.recordingManagement.recordingManagementService
    .updateCharacteristic(hap.Characteristic.RecordingAudioActive, true);
  assert.equal(camera.recordingAudioActive(), true);

  dispose(true);
});

test('an IntercomV2 with a motion sensor of its own records on that one, and has no snapshot motion', () => {
  const binder = new IntercomBinder(context({ enableHKSV: true }));
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const native = handle({ uuid: 'aaaa-0002', type: 'InfoOnlyDigital', name: 'Beweging', states: { active: false } });
  const { control, client } = intercomV2([native]);
  const dispose = binder.bind(accessory, control, client, true);
  const { camera, motion } = shown(binder, accessory);

  assert.equal(motion, undefined);
  const sensor = accessory.getServiceById(hap.Service.MotionSensor, 'intercom-native-motion');
  assert.equal(camera.controller.motionService, sensor);
  assert.equal(accessory.services.filter((service) => service.UUID === hap.Service.MotionSensor.UUID).length, 1);
  dispose(true);
});

test('without HKSV and two-way audio the camera only streams: no recording, no sound, no motion sensor', () => {
  const binder = new IntercomBinder(context());
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const { control, client } = intercomV2([]);
  const dispose = binder.bind(accessory, control, client, true);
  const { camera, motion } = shown(binder, accessory);

  assert.equal(camera.recording, undefined);
  assert.equal(camera.audio, undefined);
  assert.equal(motion, undefined);
  assert.equal(accessory.getService(hap.Service.MotionSensor), undefined);
  assert.equal(camera.controller.recordingManagement, undefined);
  dispose(true);
});

test('a removed intercom stops its camera and snapshot motion; a re-bound one keeps them', () => {
  // HKSV on and no native motion: the camera gets a recording delegate and snapshot motion.
  const binder = new IntercomBinder(context({ enableHKSV: true }));
  const accessory = new hap.Accessory('Voordeur', hap.uuid.generate('aaaa-0001'));
  const first = intercomV2([]);

  const disposeFirst = binder.bind(accessory, first.control, first.client, true);
  const { camera, motion } = shown(binder, accessory);
  assert.ok(motion, 'snapshot motion is on');
  assert.ok(camera.recording, 'HKSV is on');

  // Re-bound (a rebuild): the camera and its motion run on.
  disposeFirst();
  const second = intercomV2([]);
  const disposeSecond = binder.bind(accessory, second.control, second.client, true);
  assert.equal(shown(binder, accessory).motion, motion);
  assert.equal(motion.watching, true);

  // Removed (pruned, or the host stopping): all of it stops.
  disposeSecond(true);
  assert.equal(shown(binder, accessory), undefined);
  assert.equal(motion.watching, false, 'the sensor let go of the stream');
  assert.equal(motion.activeTimer, undefined, 'no timer left');
  assert.equal(camera.video.disposed, true, 'the camera connection is closed');
  assert.equal(camera.streaming.disposed, true);
  assert.equal(camera.recording.disposed, true);
});

test('an intercom accessory made anew (moved to a room bridge) stops the old one\'s camera', () => {
  const binder = new IntercomBinder(context({ enableHKSV: true }));
  const uuid = hap.uuid.generate('aaaa-0001');
  const onMain = new hap.Accessory('Voordeur', uuid);
  const first = intercomV2([]);
  const disposeFirst = binder.bind(onMain, first.control, first.client, true);
  const old = shown(binder, onMain);

  disposeFirst();
  const onRoomBridge = new hap.Accessory('Voordeur', uuid);
  const second = intercomV2([]);
  const disposeSecond = binder.bind(onRoomBridge, second.control, second.client, true);

  assert.equal(old.motion.watching, false, 'the old accessory\'s motion stopped');
  assert.equal(old.camera.video.disposed, true, 'the old accessory\'s camera stopped');
  assert.equal(shown(binder, onRoomBridge).accessory, onRoomBridge);
  disposeSecond(true);
});
