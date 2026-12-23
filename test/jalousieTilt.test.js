const assert = require('node:assert/strict');
const { test } = require('node:test');
const hap = require('hap-nodejs');
const { LoxoneHomeKit } = require('../dist');
const { CONTROL_BINDERS } = require('../dist/binding/ControlBinders');

const { Characteristic, Service } = hap;

function bind(service, animation, controls) {
  const calls = [];
  const platform = {
    Service, Characteristic,
    config: { controls },
    log: { warn: (message) => assert.fail(message) },
  };
  const handle = {
    uuid: 'screen-a',
    control: { details: { animation } },
    position: 0.25,
    slatsPosition: 0.5,
    onState: () => () => {},
    setPosition: (value) => calls.push(value),
  };
  const [plan] = CONTROL_BINDERS.Jalousie(platform, handle);
  const dispose = plan.bindTo(service);
  return { calls, dispose };
}

function checkTilt(service, expected) {
  for (const ctor of [Characteristic.CurrentHorizontalTiltAngle, Characteristic.TargetHorizontalTiltAngle]) {
    assert.equal(service.characteristics.some((item) => item.UUID === ctor.UUID), expected);
  }
}

test('tilt: false takes the cached tilt off that screen only, and it comes back without the setting', async () => {
  const service = new Service.WindowCovering('Screen');
  bind(service, 0, { 'screen-b': { tilt: false } }).dispose();
  checkTilt(service, true);

  const next = bind(service, 0, { 'screen-a': { tilt: false } });
  checkTilt(service, false);
  assert.deepEqual(next.calls, []);
  assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 75);
  await service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(30);
  assert.deepEqual(next.calls, [70]);
  next.dispose();

  for (const controls of [undefined, null, {}, { 'screen-a': {} }, { 'screen-a': { tilt: true } }]) {
    bind(service, 0, controls).dispose();
    checkTilt(service, true);
  }
});

test('tilt: false leaves the direction of an awning as it is', async () => {
  const service = new Service.WindowCovering('Awning');
  const { calls, dispose } = bind(service, 6, { 'screen-a': { tilt: false } });
  checkTilt(service, false);
  assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 25);
  await service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(30);
  assert.deepEqual(calls, [30]);
  dispose();
});

test('blinds that become another type in Loxone Config lose their tilt', () => {
  const service = new Service.WindowCovering('Curtain');
  bind(service, 0).dispose();
  checkTilt(service, true);
  bind(service, 2).dispose();
  checkTilt(service, false);
});

test('a setting for a control the Miniserver does not have is reported once', () => {
  const warnings = [];
  const core = new LoxoneHomeKit({
    hap,
    log: { debug() {}, info() {}, warn: (message) => warnings.push(message), error() {} },
    config: { host: 'ms', username: 'u', password: 'p', controls: { known: { tilt: false }, typo: { tilt: false } } },
    storagePath: require('node:os').tmpdir(),
    accessories: { all: () => [] },
    onShutdown() {},
  });
  const coordinator = core.bindingCoordinator;
  coordinator.client = { items: () => [{ uuid: 'known', name: 'Log', type: 'Tracker' }], rooms: [], structure: {} };
  coordinator.publisher.finalize = () => undefined; // no mDNS from a test
  coordinator.rebuild(true);
  coordinator.rebuild(true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /"typo"/);
});
