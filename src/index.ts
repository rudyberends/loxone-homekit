/**
 * loxone-homekit — exposes a Loxone Miniserver to HomeKit.
 *
 * Create a {@link LoxoneHomeKit} with a {@link HomeKitHost} (HAP, log, config, storage and
 * the main bridge's accessories), call `start()` once the host's accessory cache is
 * restored and `stop()` on shutdown. homebridge-loxone-proxy is one such host.
 */
export { LoxoneHomeKit } from './LoxoneHomeKit';
export type {
  AccessoryStore,
  Hap,
  HomeKitAccessory,
  HomeKitHost,
  HostLogger,
  LoxoneHomeKitConfig,
} from './HomeKitHost';
export type { ExposedAccessory, HomeKitOverview, RoomBridgeInfo, SkippedControl, SkipReason } from './HomeKitOverview';
export { normalizeLoxoneConfig, validateLoxoneConnectionConfig } from './LoxoneConfig';
export type { LoxoneConnectionConfig, NormalizedLoxoneConfig, RoomFilterType } from './LoxoneConfig';
/** The file (in the host's storage path) listing each room bridge's pairing code. */
export { ROOM_BRIDGE_MANIFEST } from './binding/RoomBridgePublisher';
/** The Loxone control types that get a HomeKit accessory. */
export { MIGRATED_CONTROL_TYPES as SUPPORTED_CONTROL_TYPES } from './binding/ControlBinders';
