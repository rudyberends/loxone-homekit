import type { SmokeAlarmControl } from 'loxone-ts-client';
import type { BindingTable } from '../CharacteristicBinding';

const WATER = 0x02;

const isActive = (a: SmokeAlarmControl): boolean => (a.level ?? 0) >= 1;
const hasCause = (a: SmokeAlarmControl, bit: number): boolean => ((a.alarmCause ?? 0) & bit) !== 0;

/**
 * A SmokeAlarm split across HomeKit sensors: smoke → SmokeSensor, water →
 * LeakSensor. `level >= 1` means an alarm; `alarmCause` is a bitmask of what
 * tripped (smoke, water, temperature, arc fault). A smoke-only device treats any alarm
 * as smoke; a combined device shows water on the leak sensor and everything else as smoke.
 */
export function smokeAlarmBindings(kind: 'smoke' | 'water', monitorsWater: boolean): BindingTable<SmokeAlarmControl> {
  if (kind === 'water') {
    return [{
      char: 'LeakDetected',
      get: (a) => isActive(a) && hasCause(a, WATER),
      subscribeTo: ['level', 'alarmCause'],
    }];
  }
  return [{
    char: 'SmokeDetected',
    // On a device that also watches for water, an alarm is smoke unless water is all that caused it:
    // heat and arc faults are fire too, and the cause may not have arrived with the alarm yet.
    get: (a) => (monitorsWater ? isActive(a) && (a.alarmCause ?? 0) !== WATER : isActive(a)),
    subscribeTo: ['level', 'alarmCause'],
  }];
}
