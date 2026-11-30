const assert = require('node:assert/strict');
const test = require('node:test');
const hap = require('hap-nodejs');

const { LoxoneHomeKit } = require('../dist');

/** A Loxone Switch as loxone-ts-client hands it out, enough for the switch binder. */
function makeSwitch(uuid, name, roomName) {
  return {
    uuid,
    name,
    type: 'Switch',
    roomName,
    isOn: false,
    control: { details: {}, categoryIcon: '', defaultIcon: '' },
    onState: (_state, listener, options) => {
      if (options?.emitCurrent) listener();
      return () => undefined;
    },
    set: () => Promise.resolve(),
  };
}

/** The core on a host with an in-memory main bridge, wired to a fake Miniserver (no network). */
function makeCore(config, items, rooms, { settled = true } = {}) {
  const main = [];
  const host = {
    hap,
    log: { debug() {}, info() {}, warn() {}, error() {} },
    config: { host: 'ms', username: 'u', password: 'p', ...config },
    storagePath: require('node:os').tmpdir(),
    accessories: {
      all: () => main,
      create: (name, uuid) => Object.assign(new hap.Accessory(name, uuid), { context: {} }),
      register: (acc) => main.push(acc),
      unregister: (acc) => main.splice(main.indexOf(acc), 1),
      hapAccessory: (acc) => acc,
    },
    onShutdown() {},
  };
  const core = new LoxoneHomeKit(host);
  const coordinator = core.bindingCoordinator;
  coordinator.client = { items: () => items, rooms, structure: {} };
  coordinator.publisher.finalize = () => undefined; // no mDNS from a test
  if (settled) {
    coordinator.rebuild(true); // as after the Miniserver's states have settled
  }
  return { core, main };
}

const ROOMS = [
  { name: 'Woonkamer', typeName: 'room' },
  { name: 'Keuken', typeName: 'room' },
  { name: 'Centraal', typeName: 'central' },
];

const ITEMS = [
  makeSwitch('u-lamp', 'Lamp', 'Woonkamer'),
  makeSwitch('u-plug', 'Stekker', 'Keuken'),
  makeSwitch('u-all', 'Alles uit', 'Centraal'),
  makeSwitch('u-hidden', 'Verborgen', 'Woonkamer'),
  { uuid: 'u-tracker', name: 'Logboek', type: 'Tracker', roomName: 'Keuken' },
];

test('overview: exposed accessories, the controls left out and why, and the rooms', () => {
  const { core, main } = makeCore({ excludedControls: ['u-hidden'] }, ITEMS, ROOMS);
  const overview = core.overview();
  assert.equal(overview.connected, true);
  assert.deepEqual(overview.rooms, [
    { name: 'Woonkamer', central: false },
    { name: 'Keuken', central: false },
    { name: 'Centraal', central: true },
  ]);
  assert.deepEqual(
    overview.accessories.map((a) => [a.control, a.room, a.bridge]),
    [
      ['u-lamp', 'Woonkamer', null],
      ['u-plug', 'Keuken', null],
      ['u-all', 'Centraal', null],
    ],
  );
  assert.deepEqual(
    overview.skipped.map((s) => [s.control, s.reason]),
    [
      ['u-hidden', 'control'],
      ['u-tracker', 'unsupported'],
    ],
  );
  assert.equal(main.length, 3, 'all on the main bridge');
  assert.deepEqual(
    overview.accessories.map((a) => a.name),
    ['Woonkamer Lamp', 'Keuken Stekker', 'Alles uit'],
    'room names in front on the main bridge, except for a central room',
  );
});

test('overview: rooms on their own bridge by default, central rooms and opted-out rooms on the main one', () => {
  const { core, main } = makeCore(
    { roomBridgesByDefault: true, rooms: { Keuken: { bridge: false } }, Exclusions: 'Tracker' },
    ITEMS,
    ROOMS,
  );
  const overview = core.overview();
  assert.deepEqual(
    overview.accessories.map((a) => [a.control, a.bridge]),
    [
      ['u-lamp', 'Woonkamer'],
      ['u-plug', null],
      ['u-all', null],
      ['u-hidden', 'Woonkamer'],
    ],
  );
  assert.deepEqual(
    overview.skipped.map((s) => [s.control, s.reason]),
    [['u-tracker', 'type']],
  );
  assert.deepEqual(
    main.map((a) => a.displayName).sort(),
    overview.accessories.filter((a) => a.bridge === null).map((a) => a.name).sort(),
  );
  assert.deepEqual(
    overview.bridges.map((b) => [b.room, b.accessories, b.published]),
    [['Woonkamer', 2, false]],
  );
});

test('overview: an excluded room is left out with its reason', () => {
  const { core } = makeCore({ rooms: { Keuken: { excluded: true } } }, ITEMS, ROOMS);
  const skipped = core.overview().skipped.map((s) => [s.control, s.reason]);
  assert.deepEqual(skipped, [
    ['u-plug', 'room'],
    ['u-tracker', 'room'],
  ]);
});

test('overview: one accessory of a control that gives several is left out on its own, by its source', () => {
  const { COMPOSITE_BINDERS, CONTROL_BINDERS } = require('../dist/binding/ControlBinders');
  // A stand-in for a lighting controller: one control, a lamp accessory per circuit.
  COMPOSITE_BINDERS.TwoLamps = (platform, handle) =>
    ['a', 'b'].map((id) => {
      const lamp = makeSwitch(`${handle.uuid}/${id}`, `Lamp ${id}`, handle.roomName);
      return { uuidSource: lamp.uuid, type: 'Switch', name: lamp.name, room: handle.roomName, services: CONTROL_BINDERS.Switch(platform, lamp) };
    });
  try {
    const lc = { uuid: 'u-lc', name: 'Licht', type: 'TwoLamps', roomName: 'Woonkamer' };
    const { core } = makeCore({ excludedControls: ['u-lc/b'], roomBridgesByDefault: false }, [lc], ROOMS);
    const overview = core.overview();
    assert.deepEqual(
      overview.accessories.map((a) => [a.control, a.source]),
      [['u-lc', 'u-lc/a']],
    );
    assert.deepEqual(
      overview.skipped.map((s) => [s.control, s.name, s.room, s.reason]),
      [['u-lc/b', 'Lamp b', 'Woonkamer', 'control']],
    );
  } finally {
    delete COMPOSITE_BINDERS.TwoLamps;
  }
});

test('a room bridge goes live only once the states are in, so it has its moods from the first moment', () => {
  // A lighting controller's moods come from its mood list, a state: right after connect there is none yet.
  const controller = {
    uuid: 'u-lc',
    name: 'Verlichting',
    type: 'LightControllerV2',
    roomName: 'Woonkamer',
    moods: undefined,
    activeMoods: [],
    control: { details: {}, subControls: new Map() },
    onState: (_state, listener, options) => {
      if (options?.emitCurrent) listener();
      return () => undefined;
    },
  };
  const { core } = makeCore(
    { rooms: { Woonkamer: { bridge: true } }, options: { MoodSwitches: 'enabled' } },
    [makeSwitch('u-lamp', 'Lamp', 'Woonkamer'), controller],
    ROOMS,
  );
  const coordinator = core.bindingCoordinator;
  const published = [];
  coordinator.publisher.finalize = () => {
    published.push(coordinator.publisher.bridges().map((bridge) => `${bridge.room}: ${bridge.accessories}`));
  };

  // The first bind, before the states: the lamp is there, the moods are not. Nothing goes live.
  coordinator.rebuild(false);
  assert.deepEqual(published, []);

  // The states have settled: the moods are known, and the bridge goes live with both accessories.
  controller.moods = [{ id: 1, name: 'Helder' }, { id: 2, name: 'Avond' }];
  coordinator.rebuild(true);
  assert.deepEqual(published, [['Woonkamer: 2']]);
  assert.ok(core.overview().accessories.some((accessory) => accessory.name === 'Moods' && accessory.bridge === 'Woonkamer'));
});

test('ready() resolves when the states are in, not when the controls are bound', async () => {
  const { core } = makeCore({}, [makeSwitch('u-lamp', 'Lamp', 'Woonkamer')], ROOMS, { settled: false });
  const coordinator = core.bindingCoordinator;
  let ready = false;
  void core.ready().then(() => (ready = true));
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  coordinator.rebuild(false); // the first bind, before the states
  await tick();
  assert.equal(ready, false);

  coordinator.rebuild(true); // the states have settled
  await tick();
  assert.equal(ready, true);
});

test('ready() does not keep a host waiting when there is nothing to wait for', async () => {
  // A configuration that cannot connect: start() gives up at once, and ready() with it.
  const { core } = makeCore({}, [], ROOMS);
  const invalid = new LoxoneHomeKit({ ...core.host, config: {} });
  await invalid.start();
  await invalid.ready();

  // A stop before the states came.
  const stopped = makeCore({}, [], ROOMS, { settled: false }).core;
  stopped.bindingCoordinator.client = undefined;
  await stopped.stop();
  await stopped.ready();
});

/** The hap accessories on a room's bridge (the publisher's internals, for inspection). */
function onBridge(core, room) {
  return core.bindingCoordinator.publisher.byRoom.get(room)?.bridge.bridgedAccessories ?? [];
}

test('a control that moves between rooms moves with its bridge, and stays the accessory that is bound', () => {
  const lamp = makeSwitch('u-lamp', 'Lamp', 'Woonkamer');
  const config = { rooms: { Woonkamer: { bridge: true }, Keuken: { bridge: true } } };
  const { core, main } = makeCore(config, [lamp, makeSwitch('u-plug', 'Stekker', 'Keuken')], ROOMS);
  const coordinator = core.bindingCoordinator;
  const uuid = hap.uuid.generate('u-lamp');
  const first = coordinator.publisher.get(uuid);
  assert.ok(onBridge(core, 'Woonkamer').includes(first));

  // Moved to another room with a bridge of its own, in Loxone Config.
  lamp.roomName = 'Keuken';
  coordinator.rebuild(true);
  coordinator.rebuild(true); // and the rebuild after that (a reconnect)
  assert.equal(coordinator.publisher.get(uuid), first, 'still the same accessory');
  assert.deepEqual(onBridge(core, 'Keuken').filter((accessory) => accessory.UUID === uuid), [first]);
  assert.equal(onBridge(core, 'Woonkamer').some((accessory) => accessory.UUID === uuid), false);

  // Moved on to a room without a bridge of its own: on the main bridge, and off the room's.
  lamp.roomName = 'Garage';
  coordinator.rebuild(true);
  assert.equal(coordinator.publisher.get(uuid), undefined);
  assert.equal(onBridge(core, 'Keuken').some((accessory) => accessory.UUID === uuid), false);
  assert.equal(main.filter((accessory) => accessory.UUID === uuid).length, 1);
});

test('moods that are not known yet are not taken for gone', () => {
  const controller = {
    uuid: 'u-lc', name: 'Verlichting', type: 'LightControllerV2', roomName: 'Woonkamer',
    moods: [{ id: 1, name: 'Helder' }], activeMoods: [],
    control: { details: {}, subControls: new Map() },
    onState: (_state, listener, options) => {
      if (options?.emitCurrent) listener();
      return () => undefined;
    },
  };
  const { core, main } = makeCore({ options: { MoodSwitches: 'enabled' } }, [controller], ROOMS);
  const coordinator = core.bindingCoordinator;
  const moods = () => main.filter((accessory) => accessory.UUID === hap.uuid.generate('u-lc'));
  assert.equal(moods().length, 1);

  // A reconnect: the states "settle" before the mood list has arrived. The accessory stays.
  controller.moods = undefined;
  coordinator.rebuild(true);
  assert.equal(moods().length, 1, 'unknown is not absent');

  // The list arrives without the moods (they were removed in Loxone Config): now it goes.
  controller.moods = [];
  coordinator.rebuild(true);
  assert.equal(moods().length, 0);
});
