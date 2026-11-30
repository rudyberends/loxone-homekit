import type { ControlHandle, IntercomControl, IntercomSecuredDetails, IntercomV2Control, LoxoneClient } from 'loxone-ts-client';
import { sanitizeName } from '../AccessoryNameRegistry';
import type { HomeKitAccessory } from '../HomeKitHost';
import type { IntercomContext } from './IntercomContext';
import { CameraService, type CameraSource, type TwoWayAudioTemplateVars } from './services/Camera';
import { CameraMotionSensor } from './services/CameraMotionSensor';
import type { Service } from 'hap-nodejs';
import { Doorbell } from './services/Doorbell';

interface IntercomLike extends ControlHandle {
  bell?: boolean;
  securedDetails(): Promise<IntercomSecuredDetails | undefined>;
}

/**
 * Binds Intercoms and IntercomV2s onto their accessories. The core holds one and
 * reaches the intercom through it alone; the intercom reaches the core only
 * through its {@link IntercomContext}.
 */
export class IntercomBinder {
  private readonly cameras: IntercomCameras;

  constructor(private readonly context: IntercomContext) {
    this.cameras = new IntercomCameras(context);
  }

  /**
   * Binds an Intercom/IntercomV2 onto its accessory: a Doorbell (rung by the `bell`
   * state), the door-release sub-controls as switches, and the camera + HKSV
   * controller: made once per accessory, then pointed at the stream the typed
   * handle gives now, its `securedDetails()` (V1) or `address` (V2). Returns a
   * disposer; with `removed` set (the accessory is gone, or the host stops) it
   * stops the camera too.
   *
   * NOTE: the camera/HKSV path cannot be unit/CI-verified — verify against a real
   * intercom in a running Homebridge.
   */
  bind(
    accessory: HomeKitAccessory,
    control: IntercomControl | IntercomV2Control,
    client: LoxoneClient,
    isV2: boolean,
  ): (removed?: boolean) => void {
    return bindIntercom(this.context, this.cameras, accessory, control, client, isV2);
  }
}

function bindIntercom(
  context: IntercomContext,
  cameras: IntercomCameras,
  accessory: HomeKitAccessory,
  control: IntercomControl | IntercomV2Control,
  client: LoxoneClient,
  isV2: boolean,
): (removed?: boolean) => void {
  const disposers: Array<() => void> = [];
  const handle = control as IntercomLike;

  // --- Doorbell (primary service), rung by the `bell` state ---
  const doorbell = new Doorbell(context, accessory);
  // A press is the bell going from silent to ringing: the state can arrive again while it rings.
  let ringing = Boolean(handle.bell);
  try {
    disposers.push(
      handle.onState('bell', () => {
        const now = Boolean(handle.bell);
        if (now && !ringing) {
          doorbell.ring('the bell');
        }
        ringing = now;
      }, { emitCurrent: false }),
    );
  } catch (error) {
    context.log.warn(`[${control.name}] No bell state to subscribe (${(error as Error).message})`);
  }

  // --- Door-release sub-controls as switches ---
  for (const sub of control.control.subControls.values()) {
    const subHandle = client.item(sub);
    if (!subHandle) {
      continue;
    }
    disposers.push(bindDoorReleaseSwitch(context, accessory, subHandle));
  }

  // --- IntercomV2 native motion: bound anew with each binding, as its handle is per structure ---
  let nativeMotion: Service | undefined;
  if (isV2) {
    const native = bindNativeMotion(context, accessory, control as IntercomV2Control, client);
    if (native) {
      nativeMotion = native.service;
      disposers.push(native.dispose);
    }
  }

  // --- Camera + HKSV: made once per accessory, its source kept current with each binding ---
  let bound = true;
  const show = (source: CameraSource): void => {
    if (bound) {
      cameras.show(accessory, source, doorbell, nativeMotion);
    }
  };
  if (isV2) {
    disposers.push(watchV2Camera(context, control as IntercomV2Control, show));
  } else {
    void v1CameraSource(context, handle)
      .then((source) => source && show(source))
      .catch((error) => {
        context.log.warn(`[${control.name}] Camera configuration failed: ${(error as Error).message}`);
      });
  }

  return (removed) => {
    bound = false;
    disposers.forEach((dispose) => dispose());
    if (removed) {
      cameras.release(accessory);
    }
  };
}

function bindDoorReleaseSwitch(context: IntercomContext, accessory: HomeKitAccessory, sub: ControlHandle): () => void {
  const C = context.hap.Characteristic;
  const subtype = `intercom-sub:${sub.uuid}`;
  const name = sanitizeName(sub.name) || 'Output';
  const service =
    accessory.getServiceById(context.hap.Service.Switch, subtype) ??
    accessory.addService(context.hap.Service.Switch, name, subtype);
  service.addOptionalCharacteristic(C.ConfiguredName);
  service.setCharacteristic(C.ConfiguredName, name);

  const readOn = (): boolean => sub.state('active')?.booleanValue ?? false;
  const on = service.getCharacteristic(C.On);
  on.onGet(() => readOn());
  on.onSet(async (value) => {
    await sub.send(value ? 'On' : 'Off');
  });

  if (sub.state('active')) {
    return sub.onState('active', () => on.updateValue(readOn()), { emitCurrent: true });
  }
  return () => undefined;
}

interface ShownCamera {
  accessory: HomeKitAccessory;
  camera: CameraService;
  motion?: CameraMotionSensor;
}

/** The camera on each intercom accessory: made once, pointed at the current source on each binding. */
class IntercomCameras {
  private readonly cameras = new Map<string, ShownCamera>();

  constructor(private readonly context: IntercomContext) {}

  /**
   * Gives the accessory its camera at `source`, or points its existing camera there.
   * The camera controller stays: replacing it would reset the user's HKSV settings.
   *
   * HKSV records on a motion sensor: the intercom's own where it has one (`nativeMotion`),
   * else one that tells motion from the camera's pictures.
   */
  show(accessory: HomeKitAccessory, source: CameraSource, doorbell: Doorbell, nativeMotion: Service | undefined): void {
    const existing = this.cameras.get(accessory.UUID);
    if (existing?.accessory === accessory) {
      if (existing.camera.update(source)) {
        this.context.log.info(`[${accessory.displayName}] Camera moved to ${source.streamUrl}`);
      }
      return;
    }
    // A new accessory for the same control (moved to or from a room bridge): the old one's camera goes.
    if (existing) {
      this.release(existing.accessory);
    }

    const { settings } = this.context;
    // The snapshot sensor needs the camera's stream, and the camera needs the sensor's service: the service comes first.
    const snapshotMotion = settings.enableHKSV && !nativeMotion;
    const { MotionSensor } = this.context.hap.Service;
    const motionService = nativeMotion
      ?? (snapshotMotion ? accessory.getService(MotionSensor) ?? accessory.addService(MotionSensor) : undefined);

    const camera = new CameraService(this.context, accessory, source, { doorbell: doorbell.service, motion: motionService });
    const motion = snapshotMotion
      ? new CameraMotionSensor(this.context, accessory, camera.video, {
        onMotion: () => settings.motionTriggersDoorbell && doorbell.ring('motion, as configured'),
      })
      : undefined;
    this.cameras.set(accessory.UUID, { accessory, camera, motion });
  }

  /** Stops the accessory's camera and snapshot motion: streams, recordings, prebuffer and polling. */
  release(accessory: HomeKitAccessory): void {
    const shown = this.cameras.get(accessory.UUID);
    if (shown?.accessory !== accessory) {
      return;
    }
    this.cameras.delete(accessory.UUID);
    shown.motion?.dispose();
    shown.camera.dispose();
    this.context.log.debug(`[${accessory.displayName}] Camera stopped.`);
  }
}

/** An Intercom (V1/XL, or a third-party camera)'s stream, from its secured details. */
async function v1CameraSource(context: IntercomContext, handle: IntercomLike): Promise<CameraSource | undefined> {
  const secured = await handle.securedDetails();
  const videoInfo = secured?.videoInfo;
  if (!videoInfo) {
    context.log.debug(`[${handle.name}] No videoInfo in securedDetails; camera not configured.`);
    return undefined;
  }

  const user = typeof videoInfo.user === 'string' ? videoInfo.user : '';
  const pass = typeof videoInfo.pass === 'string' ? videoInfo.pass : '';
  const auth = Buffer.from(`${user}:${pass}`).toString('base64');
  const alertImage = typeof videoInfo.alertImage === 'string' ? videoInfo.alertImage : undefined;
  const apiStreamUrl = typeof videoInfo.streamUrl === 'string' ? videoInfo.streamUrl : undefined;

  let streamUrl: string | undefined;
  let snapshotUrl: string | undefined;

  const deviceType = handle.control.details['deviceType'];
  if (deviceType === 0) {
    // Third-party IP camera.
    streamUrl = apiStreamUrl;
    const host = alertImage ? undefined : extractHost(apiStreamUrl);
    snapshotUrl = alertImage ?? (host ? `http://${host}/jpg/image.jpg` : undefined);
  } else {
    // Loxone Intercom V1/XL: the alertImage host serves both MJPEG and snapshots.
    const host = extractHost(alertImage);
    if (host) {
      streamUrl = `http://${host}/mjpg/video.mjpg`;
      snapshotUrl = `http://${host}/jpg/image.jpg`;
    } else if (apiStreamUrl) {
      streamUrl = apiStreamUrl;
      snapshotUrl = alertImage;
    }
  }

  if (!streamUrl) {
    context.log.warn(`[${handle.name}] No usable stream URL for intercom.`);
    return undefined;
  }
  return { streamUrl, snapshotUrl, auth, twoWayVars: buildTwoWayVars(secured) };
}

/** Calls `show` with an IntercomV2's stream whenever its LAN address (the `address` state) arrives or changes. */
function watchV2Camera(
  context: IntercomContext,
  control: IntercomV2Control,
  show: (source: CameraSource) => void,
): () => void {
  try {
    return control.onState('address', () => {
      const address = normalizeAddress(control.address);
      if (!address) {
        return;
      }
      show({
        streamUrl: `http://${address}/mjpg/video.mjpg`,
        auth: Buffer.from(`${context.settings.username}:${context.settings.password}`, 'utf8').toString('base64'),
        intercomUrl: `http://${address}`,
      });
    }, { emitCurrent: true });
  } catch (error) {
    context.log.warn(`[${control.name}] No address state for IntercomV2 (${(error as Error).message})`);
    return () => undefined;
  }
}
/**
 * Best-effort native motion sensor for an IntercomV2 (a nearby motion control sharing
 * the device UUID prefix). Returns its service and disposer, or nothing when there is none.
 */
function bindNativeMotion(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  control: IntercomV2Control,
  client: LoxoneClient,
): { service: Service; dispose: () => void } | undefined {
  const deviceUuid = control.control.details['deviceUuid'];
  if (typeof deviceUuid !== 'string') {
    return undefined;
  }
  const prefix = deviceUuid.split('-')[0];
  const candidates = client.items({ includeSubControls: true }).filter(
    (item) =>
      item.uuid.startsWith(prefix) &&
      item.uuid !== control.uuid &&
      item.type !== control.type &&
      item.control.stateNames.length > 0,
  );
  if (candidates.length === 0) {
    return undefined;
  }

  const best = candidates.sort((a, b) => motionScore(b) - motionScore(a))[0];
  const C = context.hap.Characteristic;
  const motionName = sanitizeName(`${control.name} Motion`) || 'Motion';
  const service = accessory.getServiceById(context.hap.Service.MotionSensor, 'intercom-native-motion')
    ?? accessory.addService(context.hap.Service.MotionSensor, motionName, 'intercom-native-motion');
  const detected = service.getCharacteristic(C.MotionDetected);
  const read = (): boolean => best.state('active')?.booleanValue ?? false;
  detected.onGet(read);
  context.log.debug(`[${control.name}] Native IntercomV2 motion sensor bound (${best.name}).`);
  if (!best.state('active')) {
    return { service, dispose: () => undefined };
  }
  return { service, dispose: best.onState('active', () => detected.updateValue(read()), { emitCurrent: true }) };
}

function motionScore(item: ControlHandle): number {
  const label = `${item.type} ${item.name}`.toLowerCase();
  let score = 0;
  if (item.type === 'InfoOnlyDigital') {
    score += 10;
  }
  if (label.includes('motion') || label.includes('beweging') || label.includes('presence')) {
    score += 6;
  }
  if (label.includes('intercom') || label.includes('doorbell')) {
    score += 2;
  }
  return score;
}

function buildTwoWayVars(secured: IntercomSecuredDetails | undefined): TwoWayAudioTemplateVars | undefined {
  const audio = secured?.audioInfo;
  if (!audio) {
    return undefined;
  }
  const vars: TwoWayAudioTemplateVars = {};
  if (typeof audio.host === 'string') {
    vars.audio_host = audio.host;
  }
  if (typeof audio.user === 'string') {
    vars.audio_user = audio.user;
  }
  if (typeof audio.pass === 'string') {
    vars.audio_pass = audio.pass;
  }
  return vars;
}

function extractHost(input: string | undefined): string | undefined {
  if (!input) {
    return undefined;
  }
  try {
    return new URL(input).host;
  } catch {
    return input.match(/^(?:https?:\/\/)?([^/?#]+)/i)?.[1];
  }
}

function normalizeAddress(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      return new URL(trimmed).host;
    } catch {
      return undefined;
    }
  }
  return trimmed.split('/')[0];
}
