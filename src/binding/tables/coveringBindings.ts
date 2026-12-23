import type { GateControl, JalousieControl, WindowControl } from 'loxone-ts-client';
import type { BindingTable, CharacteristicBinding } from '../CharacteristicBinding';

// HAP PositionState enum values.
const DECREASING = 0;
const INCREASING = 1;
const STOPPED = 2;
// HAP CurrentDoorState / TargetDoorState enum values.
const DOOR_OPEN = 0;
const DOOR_CLOSED = 1;
const DOOR_OPENING = 2;
const DOOR_CLOSING = 3;
const DOOR_STOPPED = 4;

const clampPercent = (value: number): number => Math.max(0, Math.min(100, value));

// --- Jalousie → WindowCovering ----------------------------------------------
// Loxone position: 0 = up … 1 = down. HomeKit: 0 = closed … 100 = open.
// For blinds, shutters and curtains up is open, so the position is REVERSED.
// An awning is the other way round: up is retracted (closed) and down is
// extended (open), so its position is NOT reversed and moving down is opening.

/** Loxone `details.animation` of a Jalousie. */
const ANIMATION_BLINDS = 0;
const ANIMATION_AWNING = 6;

// shadePosition 0 (slats horizontal, open) … 1 (vertical, closed) → HomeKit tilt 0 … 90°.
// Loxone slats only turn one way, so the HAP default of −90 … 90 is narrowed to 0 … 90.
const TILT_PROPS = { minValue: 0, maxValue: 90 };
const jalousieTilt = (j: JalousieControl): number => Math.round(Math.max(0, Math.min(90, (j.slatsPosition ?? 0) * 90)));

/** `slats: false` leaves the tilt out of a blind: a screen that Loxone has down as one. */
export function jalousieBindings(animation: unknown, slats = true): BindingTable<JalousieControl> {
  const isAwning = animation === ANIMATION_AWNING;
  const toHomeKit = (j: JalousieControl): number => {
    const down = (j.position ?? 0) * 100;
    return clampPercent(isAwning ? down : 100 - down);
  };
  const opening = (j: JalousieControl): boolean => (isAwning ? j.isMovingDown : j.isMovingUp) === true;
  const closing = (j: JalousieControl): boolean => (isAwning ? j.isMovingUp : j.isMovingDown) === true;

  const rows: CharacteristicBinding<JalousieControl>[] = [
    { char: 'CurrentPosition', get: toHomeKit, subscribeTo: 'position' },
    {
      char: 'TargetPosition',
      get: toHomeKit, // Loxone reports the live position; current == target
      set: (j, value) => j.setPosition(isAwning ? Number(value) : 100 - Number(value)),
      subscribeTo: 'position',
    },
    {
      char: 'PositionState',
      get: (j) => (opening(j) ? INCREASING : closing(j) ? DECREASING : STOPPED),
      subscribeTo: ['up', 'down'],
    },
    { char: 'ObstructionDetected', get: () => false },
  ];

  // Slat tilt only applies to blinds; HomeKit shows the tilt control whenever
  // the characteristic exists, so add it only for blinds.
  if (animation === ANIMATION_BLINDS && slats) {
    rows.push(
      { char: 'CurrentHorizontalTiltAngle', get: jalousieTilt, subscribeTo: 'shadePosition', props: TILT_PROPS },
      {
        char: 'TargetHorizontalTiltAngle',
        get: jalousieTilt,
        set: (j, value) => j.setSlats(Math.max(0, Math.min(90, Number(value))) * 100 / 90),
        subscribeTo: 'shadePosition',
        props: TILT_PROPS,
      },
    );
  }
  return rows;
}

// --- Window → Window --------------------------------------------------------
// Loxone position: 0 = closed … 1 = open. HomeKit: 0 = closed … 100 = open (NOT reversed).

export const windowBindings: BindingTable<WindowControl> = [
  { char: 'CurrentPosition', get: (w) => Math.round((w.position ?? 0) * 100), subscribeTo: 'position' },
  {
    char: 'TargetPosition',
    // WindowControl has no typed targetPosition getter yet; read the raw state.
    get: (w) => Math.round((w.state('targetPosition')?.numericValue ?? 0) * 100),
    set: (w, value) => w.setPosition(Number(value)),
    subscribeTo: 'targetPosition',
  },
  {
    char: 'PositionState',
    get: (w) => (w.movement === -1 ? DECREASING : w.movement === 1 ? INCREASING : STOPPED),
    subscribeTo: 'direction',
  },
];

// --- Gate → GarageDoorOpener ------------------------------------------------
// Loxone position: 0 = closed … 1 = open; movement (`active`): -1 closing, 0 idle, 1 opening.

function gateCurrentDoorState(g: GateControl): number {
  if (g.movement === -1) {
    return DOOR_CLOSING;
  }
  if (g.movement === 1) {
    return DOOR_OPENING;
  }
  const position = g.position ?? 0;
  if (position <= 0) {
    return DOOR_CLOSED;
  }
  return position >= 1 ? DOOR_OPEN : DOOR_STOPPED;
}

function gateTargetDoorState(g: GateControl): number {
  if (g.movement === -1) {
    return DOOR_CLOSED;
  }
  if (g.movement === 1) {
    return DOOR_OPEN;
  }
  return (g.position ?? 0) <= 0 ? DOOR_CLOSED : DOOR_OPEN;
}

export const gateBindings: BindingTable<GateControl> = [
  { char: 'CurrentDoorState', get: gateCurrentDoorState, subscribeTo: ['active', 'position'] },
  {
    char: 'TargetDoorState',
    get: gateTargetDoorState,
    set: (g, value) => (Number(value) === DOOR_OPEN ? g.open() : g.close()),
    subscribeTo: ['active', 'position'],
  },
  { char: 'ObstructionDetected', get: () => false },
];
