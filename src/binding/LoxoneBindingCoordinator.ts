import type { Service } from 'hap-nodejs';
import {
  LoxoneClient,
  type ControlHandle,
  type Logger as LoxoneLogger,
  type LoxoneClientOptions,
} from 'loxone-ts-client';
import type { HomeKitAccessory } from '../HomeKitHost';
import type { ExposedAccessory, HomeKitOverview, SkippedControl, SkipReason } from '../HomeKitOverview';
import type { LoxoneHomeKit } from '../LoxoneHomeKit';
import { sanitizeName } from '../AccessoryNameRegistry';
import {
  controlSettings,
  normalizeLoxoneConfig,
  validateLoxoneConnectionConfig,
  type LoxoneConnectionConfig,
  type NormalizedLoxoneConfig,
} from '../LoxoneConfig';
import { COMPOSITE_BINDERS, CONTROL_BINDERS, type Disposer, type PlannedAccessory, type ServiceBinding } from './ControlBinders';
import { RoomBridgePublisher } from './RoomBridgePublisher';

/** After this many failed connects `ready` resolves and the failures are no longer logged one by one. */
const MAX_CONNECT_ATTEMPTS = 6;
/** How long the Miniserver gets to report its states as settled before what there is is bound and published. */
const SETTLE_FALLBACK_MS = 30_000;
/** A rebuild that waits for a state is done again after this long, at most this many times. */
const PENDING_RETRY_MS = 2000;
const MAX_PENDING_RETRIES = 15;

/**
 * The core's engine: owns the loxone-ts-client connection, discovers every
 * control, and binds it to HomeKit through the {@link ./ControlBinders} registry
 * and the {@link ./BindingEngine}. It keeps the host's main-bridge accessories in
 * step, uses the core's name registry, and honours the room-filter / Exclusions
 * config; a typed control handle drives the characteristics directly.
 */
export class LoxoneBindingCoordinator {
  private client: LoxoneClient | undefined;
  private started = false;
  private rebuilding = false;
  /** Per-accessory disposer, so a rebuild can drop old subscriptions before re-binding. */
  private readonly disposers = new Map<string, Disposer>();
  /** Control types without a HomeKit mapping, logged once each (avoids per-rebuild spam). */
  private readonly loggedUnsupported = new Set<string>();
  /** UUIDs in the `controls` setting that the Miniserver does not have, logged once each. */
  private readonly loggedUnknown = new Set<string>();
  /** What the last rebuild exposed and left out (for the host's UI). */
  private exposed: ExposedAccessory[] = [];
  private skipped: SkippedControl[] = [];
  private settleFallback?: NodeJS.Timeout;
  private pendingRetry?: NodeJS.Timeout;
  private pendingRetries = 0;
  private stopped = false;
  private settle!: () => void;
  /**
   * Resolves when the accessories are complete: the Miniserver's states are in (or did not
   * come within half a minute), which is also when the room bridges go live. It resolves as
   * well when there is nothing to wait for (no connection, a stop), and never rejects.
   */
  readonly ready = new Promise<void>((resolve) => (this.settle = resolve));
  /** Publishes per-room HAP bridges for rooms configured with `bridge: true`; other rooms use the main bridge. */
  private readonly publisher = new RoomBridgePublisher(this.platform);

  constructor(private readonly platform: LoxoneHomeKit) {}

  /** The current Miniserver communication token (for authenticated side channels, e.g. intercom talkback). */
  get token(): string | undefined {
    return this.client?.token;
  }

  /** Miniserver temperature display unit (0 = Celsius, 1 = Fahrenheit), for the thermostat binding. */
  get temperatureUnit(): number {
    return Number(this.client?.structure?.msInfo?.tempUnit) || 0;
  }

  /** What HomeKit gets, per the last rebuild: rooms, accessories, left-out controls and room bridges. */
  overview(): HomeKitOverview {
    const rooms = (this.client?.rooms ?? []).map((room) => ({ name: room.name, central: room.typeName === 'central' }));
    return {
      connected: Boolean(this.client?.structure),
      rooms,
      accessories: [...this.exposed],
      skipped: [...this.skipped],
      bridges: this.publisher.bridges(),
    };
  }

  /**
   * Connects the client (with bounded retry) and binds all controls. The initial
   * bind doesn't prune (deferred accessories — moods, irrigation zones, the
   * camera — need state that arrives in the burst); the first `statesSettled`
   * rebuild prunes anything no longer present, and puts the room bridges live. Idempotent.
   */
  async start(): Promise<void> {
    if (this.started) {
      this.rebuild(true);
      return;
    }
    this.started = true;

    // Fail loud on bad config instead of silently retrying an unreachable connect.
    const errors = validateLoxoneConnectionConfig(this.platform.config as LoxoneConnectionConfig);
    if (errors.length > 0) {
      this.platform.log.error(`[BindingEngine] Invalid Loxone configuration: ${errors.join(', ')}`);
      this.settle();
      return;
    }

    const client = this.buildClient();
    this.client = client;
    // Re-bind (and prune) once the state burst settles, and again after each reconnect re-sync.
    client.on('statesSettled', () => this.rebuild(true));
    // A changed structure hands out new handles: the old ones get no more states. The rebuild
    // that takes them comes with `statesSettled`; should that not come, with the fallback.
    client.on('structureChanged', () => this.armSettleFallback());

    if (!(await this.connectWithRetry(client))) {
      return; // stopped while it was still trying
    }
    this.rebuild(false);
    this.armSettleFallback();
  }

  /**
   * `statesSettled` is the Miniserver being quiet for a moment after its states: on a busy
   * one that moment may not come. After half a minute without it the accessories are bound
   * to what there is (without pruning: the states may be incomplete) and the room bridges go
   * live, rather than not at all.
   */
  private armSettleFallback(): void {
    this.clearSettleFallback();
    this.settleFallback = setTimeout(() => {
      this.settleFallback = undefined;
      this.platform.log.debug('[BindingEngine] The Miniserver did not settle; binding what there is');
      this.rebuild(false);
      this.publishRoomBridges();
    }, SETTLE_FALLBACK_MS);
    this.settleFallback.unref();
  }

  private clearSettleFallback(): void {
    if (this.settleFallback) {
      clearTimeout(this.settleFallback);
      this.settleFallback = undefined;
    }
  }

  /**
   * `statesSettled` can also come before a state that arrives late (a mood list after the
   * tables). A rebuild that had to leave something open is done again shortly, a few times.
   */
  private retryWhenPending(pending: boolean): void {
    if (this.pendingRetry) {
      clearTimeout(this.pendingRetry);
      this.pendingRetry = undefined;
    }
    if (!pending) {
      this.pendingRetries = 0;
      return;
    }
    if (this.pendingRetries >= MAX_PENDING_RETRIES || this.stopped) {
      return;
    }
    this.pendingRetries++;
    this.pendingRetry = setTimeout(() => {
      this.pendingRetry = undefined;
      this.rebuild(true);
    }, PENDING_RETRY_MS);
    this.pendingRetry.unref();
  }

  private publishRoomBridges(): void {
    this.clearSettleFallback();
    this.publisher?.finalize();
    this.settle();
  }

  /** Releases the connection and all engine subscriptions (host shutdown). */
  async stop(): Promise<void> {
    this.stopped = true;
    this.settle();
    this.clearSettleFallback();
    if (this.pendingRetry) {
      clearTimeout(this.pendingRetry);
      this.pendingRetry = undefined;
    }
    this.disposers.forEach((dispose) => dispose(true));
    this.disposers.clear();
    await this.publisher?.dispose();
    const client = this.client;
    this.client = undefined;
    await client?.disconnect().catch(() => undefined);
  }

  private buildClient(): LoxoneClient {
    const { config } = this.platform;
    const options: LoxoneClientOptions = {
      useTls: Boolean(config.TLS),
      logger: this.loxoneLogger(),
    };
    return new LoxoneClient(this.buildHost(), config.username ?? '', config.password ?? '', options); // both checked in start()
  }

  /**
   * Connects, trying for as long as it takes: a host that starts before the Miniserver (after a
   * power cut, say) gets its accessories when the Miniserver is there. After the first attempts
   * `ready` resolves, so a host that waits for it is not held up. False when stopped meanwhile.
   */
  private async connectWithRetry(client: LoxoneClient): Promise<boolean> {
    for (let attempt = 1; !this.stopped; attempt++) {
      try {
        await client.connect();
        if (this.stopped) {
          await client.disconnect().catch(() => undefined);
          return false;
        }
        this.platform.log.info(`[BindingEngine] Connected to Miniserver at ${this.buildHost()}`);
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const delayMs = Math.min(30000, 2000 * 2 ** Math.min(attempt - 1, 4));
        const seconds = Math.round(delayMs / 1000);
        if (attempt < MAX_CONNECT_ATTEMPTS) {
          this.platform.log.warn(`[BindingEngine] Connect attempt ${attempt} failed: ${message}. Retrying in ${seconds}s`);
        } else if (attempt === MAX_CONNECT_ATTEMPTS) {
          this.platform.log.error(
            `[BindingEngine] Could not connect to the Miniserver (${message}); no accessories for now. Trying again every ${seconds}s`,
          );
          this.settle();
        } else {
          this.platform.log.debug(`[BindingEngine] Connect attempt ${attempt} failed: ${message}`);
        }
        await delay(delayMs);
      }
    }
    return false;
  }

  /** (Re)discovers all controls and (re)binds them to HomeKit; prunes the rest when `prune` is set. */
  private rebuild(prune: boolean): void {
    const client = this.client;
    if (!client || this.rebuilding) {
      return;
    }
    this.rebuilding = true;
    try {
      this.warnUnknownControls(client);
      const filter = normalizeLoxoneConfig(this.platform.config);
      const seen = new Set<string>();
      let incomplete = false;
      let pending = false;
      const exposed: ExposedAccessory[] = [];
      const skipped: SkippedControl[] = [];
      const skip = (handle: ControlHandle, reason: SkipReason) =>
        skipped.push({ control: handle.uuid, name: handle.name, type: handle.type, room: handle.roomName ?? 'Unassigned', reason });

      for (const handle of client.items()) {
        const filtered = this.filteredBy(handle, filter);
        if (filtered) {
          skip(handle, filtered);
          continue;
        }
        // Isolate each control: one binder throwing must not abort the whole rebuild.
        try {
          const plan = this.plan(handle, client, () => (pending = true));
          if (plan.length === 0) {
            skip(handle, CONTROL_BINDERS[handle.type] || COMPOSITE_BINDERS[handle.type] ? 'unclassified' : 'unsupported');
          }
          for (const planned of plan) {
            // One accessory of a control that gives several (a lamp of a lighting controller, a mood)
            // can be left out on its own, by the uuid it is built from.
            if (planned.uuidSource !== handle.uuid && filter.excludedControls.includes(planned.uuidSource)) {
              skipped.push({ control: planned.uuidSource, name: planned.name, type: planned.type, room: planned.room, reason: 'control' });
              continue;
            }
            const accessoryUuid = this.platform.hap.uuid.generate(planned.uuidSource);
            seen.add(accessoryUuid);

            const accessory = this.reconcile(accessoryUuid, planned);
            this.disposers.get(accessoryUuid)?.();
            this.disposers.set(accessoryUuid, this.applyBindings(accessory, planned));
            exposed.push({
              id: accessoryUuid,
              control: handle.uuid,
              source: planned.uuidSource,
              name: accessory.displayName,
              type: planned.type,
              room: planned.room,
              bridge: this.usesBridge(planned.room) ? planned.room : null,
            });
          }
        } catch (error) {
          incomplete = true;
          this.platform.log.warn(
            `[BindingEngine] Failed to bind ${handle.type} "${handle.name}": ${(error as Error).message}`,
          );
        }
      }

      // Prune only after a fully clean rebuild: a binding error leaves `seen`
      // incomplete, and pruning then would unregister still-valid accessories.
      if (prune && incomplete) {
        this.platform.log.warn('[BindingEngine] Skipping prune this round (a control failed to bind; live set incomplete)');
      } else if (prune && pending && this.pendingRetries < MAX_PENDING_RETRIES) {
        // A state a plan needs (a mood list) is not in yet: what it gives is unknown, not gone.
        // (Waited for long enough, it is taken for absent, and pruning goes ahead.)
        this.platform.log.debug('[BindingEngine] Skipping prune this round (waiting for a state)');
      } else if (prune) {
        this.prune(seen);
      }
      this.retryWhenPending(pending);

      // Publish any room bridge that gained its first accessory (no-op in single-bridge mode), but
      // only once the states are in. Some accessories exist only by a state (a lighting controller's
      // moods come from its mood list): a bridge published before that lacks them, HomeKit takes
      // them for removed, and when they appear a moment later they are new to it, without their room.
      if (prune) {
        this.publishRoomBridges();
      }
      this.exposed = exposed;
      this.skipped = skipped;
    } finally {
      this.rebuilding = false;
    }
  }

  /** A setting for a control that is not there does nothing: say so, it is likely a typo or a control since removed. */
  private warnUnknownControls(client: LoxoneClient): void {
    const known = new Set(client.items().map((handle) => handle.uuid));
    for (const uuid of Object.keys(controlSettings(this.platform.config))) {
      if (!known.has(uuid) && !this.loggedUnknown.has(uuid)) {
        this.loggedUnknown.add(uuid);
        this.platform.log.warn(`[BindingEngine] "controls" has a setting for "${uuid}", but the Miniserver has no such control`);
      }
    }
  }

  /** Expands a top-level control into the accessories it should produce (1 for most, several for composites). */
  private plan(handle: ControlHandle, client: LoxoneClient, pending: () => void): PlannedAccessory[] {
    const composite = COMPOSITE_BINDERS[handle.type];
    if (composite) {
      return composite(this.platform, handle, client, pending);
    }
    const binder = CONTROL_BINDERS[handle.type];
    if (!binder) {
      if (!this.loggedUnsupported.has(handle.type)) {
        this.loggedUnsupported.add(handle.type);
        this.platform.log.debug(`[BindingEngine] No HomeKit mapping for control type "${handle.type}" — skipping`);
      }
      return [];
    }
    const services = binder(this.platform, handle);
    if (services.length === 0) {
      return []; // the binder chose not to expose this control (e.g. an unclassified sensor)
    }
    return [{ uuidSource: handle.uuid, type: handle.type, name: handle.name, room: handle.roomName ?? 'Unassigned', services }];
  }

  /**
   * Why a control is left out, if it is: a single control (`excludedControls`), its type
   * (Exclusions) or its room (the per-room `rooms` config, legacy roomfilter as fallback).
   */
  private filteredBy(handle: ControlHandle, filter: NormalizedLoxoneConfig): SkipReason | null {
    if (filter.excludedControls.includes(handle.uuid)) {
      return 'control';
    }
    if (filter.excludedTypes.includes(handle.type)) {
      return 'type';
    }
    const rooms = this.roomSettings();
    if (Object.keys(rooms).length > 0) {
      // Per-room model: a room is hidden only when explicitly not exposed.
      return rooms[handle.roomName ?? 'Unassigned']?.excluded === true ? 'room' : null;
    }
    // Legacy fallback: the old global roomfilter list + mode.
    const room = (handle.roomName ?? '').toLowerCase();
    const roomMatched = filter.roomFilter.rooms.includes(room);
    return (filter.roomFilter.type === 'exclusion' ? roomMatched : !roomMatched) ? 'room' : null;
  }

  /** Per-room settings map from config (`{ "Woonkamer": { bridge: true }, "Garage": { excluded: true } }`). */
  private roomSettings(): Record<string, { excluded?: boolean; bridge?: boolean }> {
    const rooms = (this.platform.config as { rooms?: unknown }).rooms;
    return rooms && typeof rooms === 'object'
      ? (rooms as Record<string, { excluded?: boolean; bridge?: boolean }>)
      : {};
  }

  /**
   * Whether a room should get its own HAP bridge (vs. the host's main bridge): as set per room,
   * else `roomBridgesByDefault`.
   */
  private usesBridge(room: string): boolean {
    // Loxone "central" rooms hold whole-house functions, not a real room — always main bridge.
    const wanted = this.roomSettings()[room]?.bridge ?? this.platform.config.roomBridgesByDefault === true;
    return wanted && !this.isCentralRoom(room);
  }

  /** A Loxone "central" room (typeName 'central') groups whole-house functions, not a physical room. */
  private isCentralRoom(room: string): boolean {
    return (this.client?.rooms ?? []).some((view) => view.name === room && view.typeName === 'central');
  }

  /** Finds the cached accessory (or creates + registers it) and refreshes its AccessoryInformation. */
  private reconcile(accessoryUuid: string, planned: PlannedAccessory): HomeKitAccessory {
    const useBridge = this.usesBridge(planned.room);
    // On its own room bridge the HomeKit room provides context, so drop the room prefix; a central
    // room ("Centraal") is no real room, so its name tells HomeKit users nothing either.
    const prefixRoom = !useBridge && !this.isCentralRoom(planned.room);
    const displayName = this.platform.generateUniqueName(planned.room, planned.name, accessoryUuid, false, prefixRoom);
    const { accessory, isNew } = this.upsertAccessory(accessoryUuid, displayName, useBridge);
    if (isNew) {
      this.platform.log.debug(`[BindingEngine] Added accessory: ${displayName} (${planned.type})`);
    }
    accessory.context.planId = accessoryUuid;
    accessory.context.device = { type: planned.type, uuidAction: planned.uuidSource, name: planned.name, room: planned.room };
    this.updateAccessoryInformation(accessory, planned.room, planned.uuidSource, displayName);
    if (useBridge) {
      this.publisher.register(accessory, planned.room);
    }
    return accessory;
  }

  /**
   * Finds (or creates) the accessory for `id`, on the right bridge. Room-bridge
   * accessories are tracked by the publisher and NOT in the host's accessory store;
   * main-bridge accessories are registered on the host's main bridge as usual. When a
   * room flips to its own bridge, the stale main-bridge accessory is dropped first.
   */
  private upsertAccessory(id: string, displayName: string, useBridge: boolean): { accessory: HomeKitAccessory; isNew: boolean } {
    if (useBridge) {
      const tracked = this.publisher.get(id);
      if (tracked) {
        tracked.displayName = displayName;
        return { accessory: tracked, isNew: false };
      }
      // Room just got its own bridge — drop the stale copy from the main bridge.
      const stale = this.store.all().find((acc) => acc.UUID === id);
      if (stale) {
        this.store.unregister(stale);
      }
      return { accessory: this.store.create(displayName, id), isNew: true };
    }

    // The room lost its own bridge (or the control moved to a room without one): off that bridge.
    const bridged = this.publisher.get(id);
    if (bridged) {
      this.publisher.unregister(bridged);
    }
    const existing = this.store.all().find((acc) => acc.UUID === id);
    if (existing) {
      // Converge cached accessories on the freshly sanitized name (older entries
      // may hold names with characters HAP rejects).
      existing.displayName = displayName;
      return { accessory: existing, isNew: false };
    }
    const accessory = this.store.create(displayName, id);
    this.store.register(accessory);
    return { accessory, isNew: true };
  }

  private updateAccessoryInformation(accessory: HomeKitAccessory, room: string, serialNumber: string, displayName: string): void {
    const info = accessory.getService(this.platform.Service.AccessoryInformation);
    if (!info) {
      return;
    }
    info
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Loxone')
      .setCharacteristic(this.platform.Characteristic.Model, room)
      .setCharacteristic(this.platform.Characteristic.SerialNumber, serialNumber)
      .setCharacteristic(this.platform.Characteristic.Name, displayName);
  }

  /** Builds the planned service(s) on the accessory, binds each, prunes the rest. */
  private applyBindings(accessory: HomeKitAccessory, planned: PlannedAccessory): Disposer {
    const bindings = planned.services;
    const disposers: Disposer[] = [];
    const kept = new Set<Service>();

    for (const binding of bindings) {
      const service = this.resolveService(accessory, binding);
      kept.add(service);
      // Multiple services on one accessory are distinguished by ConfiguredName.
      // (No ServiceLabel — that makes HomeKit render the tile as a numbered button
      // group, which is wrong for e.g. mood/radio switches.)
      if (bindings.length > 1 && binding.name) {
        this.nameService(service, binding.name);
      }
      disposers.push(binding.bindTo(service));
    }

    // Imperative escape hatch (e.g. the intercom camera/HKSV controller, which
    // adds its own services outside the declarative model).
    if (planned.bindAccessory) {
      disposers.push(planned.bindAccessory(accessory));
    }

    // Accessories that add services outside the plan (cameras) opt out of pruning.
    if (planned.prune !== false) {
      this.pruneOtherServices(accessory, kept);
    }
    return (removed) => disposers.forEach((dispose) => dispose(removed));
  }

  /** Resolves (creating if needed) the HomeKit service for a binding, by subtype when present. */
  private resolveService(accessory: HomeKitAccessory, binding: ServiceBinding): Service {
    if (binding.subtype !== undefined) {
      // Providing the (displayName, subtype) ctor args satisfies the typed overload;
      // at runtime hap `new`s the concrete service subclass with those args.
      const serviceName = (binding.name && sanitizeName(binding.name)) || accessory.displayName;
      return (
        accessory.getServiceById(binding.kind, binding.subtype) ??
        accessory.addService(binding.kind, serviceName, binding.subtype)
      );
    }
    // hap's addService `new`s a bare constructor at runtime; the typed overload would
    // demand the abstract base ctor args, so route through the instance overload.
    return accessory.getService(binding.kind) ?? accessory.addService(binding.kind as unknown as Service);
  }

  private nameService(service: Service, name: string): void {
    const safe = sanitizeName(name);
    if (!safe) {
      return; // all-symbol name — leave HAP's default rather than set an invalid one
    }
    service.addOptionalCharacteristic(this.platform.Characteristic.ConfiguredName);
    service.setCharacteristic(this.platform.Characteristic.ConfiguredName, safe);
    service.setCharacteristic(this.platform.Characteristic.Name, safe);
  }

  /** Removes every accessory not produced in this rebuild — from both the main bridge and the room bridges. */
  private prune(seen: Set<string>): void {
    // Main-bridge accessories no longer present (incl. stale ones from older versions).
    for (const accessory of [...this.store.all()]) {
      if (seen.has(accessory.UUID)) {
        continue;
      }
      this.disposers.get(accessory.UUID)?.(true);
      this.disposers.delete(accessory.UUID);
      this.platform.log.info(`[BindingEngine] Removing accessory no longer present: ${accessory.displayName}`);
      this.store.unregister(accessory);
    }
    // Room-bridge accessories no longer present.
    for (const accessory of this.publisher.prune(seen)) {
      this.disposers.get(accessory.UUID)?.(true);
      this.disposers.delete(accessory.UUID);
      this.platform.log.info(`[BindingEngine] Removing accessory no longer present: ${accessory.displayName}`);
    }
  }

  /** Keeps the bound service(s) on an accessory; removes the rest (incl. a stale ServiceLabel from older builds). */
  private pruneOtherServices(accessory: HomeKitAccessory, kept: Set<Service>): void {
    const accessoryInfo = this.platform.Service.AccessoryInformation.UUID;
    for (const service of [...accessory.services]) {
      if (kept.has(service) || service.UUID === accessoryInfo) {
        continue;
      }
      accessory.removeService(service);
    }
  }

  /** The host's main-bridge accessories. */
  private get store() {
    return this.platform.host.accessories;
  }

  private buildHost(): string {
    const { host, port } = this.platform.config;
    if (!port || String(host).includes(':')) {
      return String(host);
    }
    return `${host}:${port}`;
  }

  /** Bridges loxone-ts-client's Logger onto the host's logger (lib info → debug to keep the log quiet). */
  private loxoneLogger(): LoxoneLogger {
    const log = this.platform.log;
    return {
      trace: (message) => log.debug(message),
      debug: (message) => log.debug(message),
      info: (message) => log.debug(message),
      warn: (message) => log.warn(message),
      error: (message) => log.error(message),
    };
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
