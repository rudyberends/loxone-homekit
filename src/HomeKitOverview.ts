/** What the core exposes to HomeKit, and what it leaves out, as of its last rebuild. */
export interface HomeKitOverview {
  /** Connected to the Miniserver (its structure is known). */
  connected: boolean;
  /** The Miniserver's rooms; `central` ones hold whole-house functions and stay on the main bridge. */
  rooms: Array<{ name: string; central: boolean }>;
  /** Every accessory on a bridge. */
  accessories: ExposedAccessory[];
  /** Top-level controls that got no accessory, and why. */
  skipped: SkippedControl[];
  /** The per-room bridges (none when every room is on the host's main bridge). */
  bridges: RoomBridgeInfo[];
}

export interface ExposedAccessory {
  /** The HAP accessory id (a UUID derived from the Loxone control). */
  id: string;
  /** The top-level Loxone control it comes from (one control can give several accessories, e.g. moods). */
  control: string;
  /**
   * What leaves out just this accessory in `excludedControls`: the Loxone uuid it is built from (a lamp
   * of a lighting controller, a mood), or the control's own uuid when the control gives one accessory.
   */
  source: string;
  /** The name HomeKit shows. */
  name: string;
  /** The Loxone control type (`Switch`, `Jalousie`, `IRoomControllerV2`…). */
  type: string;
  room: string;
  /** The room bridge it is on; null for the host's main bridge. */
  bridge: string | null;
}

export type SkipReason = 'type' | 'room' | 'control' | 'unsupported' | 'unclassified';

export interface SkippedControl {
  /** The control left out, or, for one accessory of a control left out on its own, its `source`. */
  control: string;
  name: string;
  type: string;
  room: string;
  /**
   * `type`, `room`, `control`: left out by the config; `unsupported`: no HomeKit mapping for the
   * type; `unclassified`: mapped type, but nothing HomeKit can show (e.g. a sensor of unknown kind).
   */
  reason: SkipReason;
}

export interface RoomBridgeInfo {
  room: string;
  /** Advertised on the network. */
  published: boolean;
  /** A Home app has paired with it. */
  paired: boolean;
  /** `XXX-XX-XXX`. */
  pincode: string | null;
  /** `X-HM://…`, the pairing QR code's payload. */
  setupUri: string | null;
  accessories: number;
}
