const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Characteristic, Service } = require('hap-nodejs');
const { CONTROL_BINDERS } = require('../dist/binding/ControlBinders');

function bind(service, animation, selected) {
  const calls = [];
  const platform = {
    Service, Characteristic,
    config: { Advanced: { PositionOnlyJalousies: selected } },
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

test('removes cached tilt for a selected screen and restores it when deselected', async () => {
  const service = new Service.WindowCovering('Screen');
  const first = bind(service, 0, 'screen-b');
  checkTilt(service, true);
  first.dispose();

  const next = bind(service, 0, 'screen-b, SCREEN-A ');
  checkTilt(service, false);
  assert.deepEqual(next.calls, []);
  assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 75);
  await service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(30);
  assert.deepEqual(next.calls, [70]);
  next.dispose();

  const last = bind(service, 0, undefined);
  checkTilt(service, true);
  last.dispose();
});

test('omitting tilt leaves awning position direction intact', async () => {
  const service = new Service.WindowCovering('Awning');
  const { calls, dispose } = bind(service, 6, 'screen-a');
  checkTilt(service, false);
  assert.equal(await service.getCharacteristic(Characteristic.CurrentPosition).handleGetRequest(), 25);
  await service.getCharacteristic(Characteristic.TargetPosition).handleSetRequest(30);
  assert.deepEqual(calls, [30]);
  dispose();
});
