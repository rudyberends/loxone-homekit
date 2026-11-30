import { AccessoryNameRegistry } from './AccessoryNameRegistry';
import { LoxoneBindingCoordinator } from './binding/LoxoneBindingCoordinator';
import type { Hap, HomeKitHost, HostLogger, LoxoneHomeKitConfig } from './HomeKitHost';
import type { HomeKitOverview } from './HomeKitOverview';
import { IntercomBinder, intercomSettings } from './intercom';

/**
 * The Loxone ⇄ HomeKit core: connects to the Miniserver via loxone-ts-client (the
 * {@link LoxoneBindingCoordinator}) and exposes every control to HomeKit through the
 * binding engine. It knows nothing of Homebridge: whoever runs it provides a
 * {@link HomeKitHost} (HAP, log, config, storage, the main bridge's accessories).
 */
export class LoxoneHomeKit {
  public readonly hap: Hap;
  public readonly Service: Hap['Service'];
  public readonly Characteristic: Hap['Characteristic'];
  public readonly log: HostLogger;
  public readonly config: LoxoneHomeKitConfig;
  /** Binds Intercoms/IntercomV2s; the intercom sees only the context it is given here. */
  public readonly intercom: IntercomBinder;

  private readonly nameRegistry = new AccessoryNameRegistry();
  private readonly bindingCoordinator: LoxoneBindingCoordinator;

  constructor(public readonly host: HomeKitHost) {
    this.hap = host.hap;
    this.Service = host.hap.Service;
    this.Characteristic = host.hap.Characteristic;
    this.log = host.log;
    this.config = host.config;
    this.bindingCoordinator = new LoxoneBindingCoordinator(this);
    this.intercom = new IntercomBinder({
      hap: host.hap,
      log: host.log,
      settings: intercomSettings(host.config),
      communicationToken: () => this.bindingCoordinator.token,
    });
  }

  /** Connects to the Miniserver and binds every control (call once the host's cache is restored). */
  start(): Promise<void> {
    return this.bindingCoordinator.start();
  }

  /**
   * Resolves once the accessories are complete. `start()` returns as soon as the controls are
   * bound, but some accessories exist only by a state the Miniserver sends a moment later (a
   * lighting controller's moods). A host that builds its accessories anew at every start (it
   * keeps no cache of them) waits for this before it publishes its main bridge: published
   * earlier, the bridge lacks those accessories, HomeKit takes them for removed, and they come
   * back without their room. The room bridges go live at this same moment.
   *
   * It resolves when the states are in, after half a minute if they never are, and also when
   * there is nothing to wait for (no connection, `stop()`); it never rejects. A host that
   * restores its accessories from a cache, as Homebridge does, has no need of it.
   */
  ready(): Promise<void> {
    return this.bindingCoordinator.ready;
  }

  /** Releases the Miniserver connection (websocket, keep-alive timers) and the room bridges. */
  stop(): Promise<void> {
    return this.bindingCoordinator.stop();
  }

  /** What HomeKit gets, per the last rebuild: rooms, accessories, left-out controls and room bridges. */
  overview(): HomeKitOverview {
    return this.bindingCoordinator.overview();
  }

  /** Clean + unique + HAP-safe + UUID-stable name builder. */
  generateUniqueName(room: string, base: string, uuid?: string, isSubItem = false, prefixRoom = true): string {
    return this.nameRegistry.generate(room, base, uuid, isSubItem, prefixRoom);
  }

  /** Miniserver temperature display unit (0 = Celsius, 1 = Fahrenheit), for the thermostat binding. */
  getTemperatureDisplayUnit(): number {
    return this.bindingCoordinator.temperatureUnit;
  }
}
