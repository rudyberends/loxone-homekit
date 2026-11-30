import type { Service } from 'hap-nodejs';
import type { IntercomContext } from '../IntercomContext';
import type { HomeKitAccessory } from '../../HomeKitHost';

/**
 * A standalone HomeKit Doorbell service. `triggerDoorbell()` fires a single-press
 * ProgrammableSwitchEvent (called by the intercom binder on the `bell` state and
 * by snapshot motion). Kept as camera-side glue — driven by the binding engine.
 */
export class Doorbell {
  service?: Service;
  private programmableSwitchEvent = 0;

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
  ) {
    this.service =
      this.accessory.getService(this.context.hap.Service.Doorbell) ??
      this.accessory.addService(this.context.hap.Service.Doorbell);
    this.service
      .getCharacteristic(this.context.hap.Characteristic.ProgrammableSwitchEvent)
      .onGet(() => this.programmableSwitchEvent);
  }

  triggerDoorbell(): void {
    this.context.log.info(`[${this.accessory.displayName}] 🔔 Doorbell event triggered`);
    this.programmableSwitchEvent = this.context.hap.Characteristic.ProgrammableSwitchEvent.SINGLE_PRESS;
    this.service?.updateCharacteristic(
      this.context.hap.Characteristic.ProgrammableSwitchEvent,
      this.programmableSwitchEvent,
    );
  }
}
