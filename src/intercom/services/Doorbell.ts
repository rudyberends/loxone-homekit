import type { Service } from 'hap-nodejs';
import type { IntercomContext } from '../IntercomContext';
import type { HomeKitAccessory } from '../../HomeKitHost';

/**
 * The accessory's Doorbell service, its primary one (HomeKit shows a video doorbell
 * only then). `ring()` is a single press: called on the intercom's `bell` state, and
 * by snapshot motion where that is configured to ring.
 */
export class Doorbell {
  readonly service: Service;

  constructor(
    private readonly context: IntercomContext,
    private readonly accessory: HomeKitAccessory,
  ) {
    const { Service, Characteristic } = context.hap;
    this.service = accessory.getService(Service.Doorbell) ?? accessory.addService(Service.Doorbell);
    this.service.setPrimaryService(true);
    // A press is an event, not a state: read, it is "nothing pressed".
    this.service.getCharacteristic(Characteristic.ProgrammableSwitchEvent).onGet(() => null);
  }

  /** @param cause what rang it, for the log (`the bell`, `motion`). */
  ring(cause: string): void {
    this.context.log.info(`[${this.accessory.displayName}] The doorbell rings (${cause}).`);
    const event = this.context.hap.Characteristic.ProgrammableSwitchEvent;
    this.service.updateCharacteristic(event, event.SINGLE_PRESS);
  }
}
