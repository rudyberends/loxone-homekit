import type { ControlHandle, IntercomControl, IntercomSecuredDetails, IntercomV2Control, LoxoneClient } from 'loxone-ts-client';
import { sanitizeName } from '../AccessoryNameRegistry';
import type { HomeKitAccessory } from '../HomeKitHost';
import type { IntercomContext } from './IntercomContext';
import { CameraService, type TwoWayAudioContext, type TwoWayAudioTemplateVars } from './services/Camera';
import { CameraMotionSensor } from './services/CameraMotionSensor';
import { Doorbell } from './services/Doorbell';

/** Accessories whose camera controller has already been configured (configure once, not per rebuild). */
const camerasConfigured = new WeakSet<HomeKitAccessory>();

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
  constructor(private readonly context: IntercomContext) {}

  /**
   * Binds an Intercom/IntercomV2 onto its accessory: a Doorbell (rung by the `bell`
   * state), the door-release sub-controls as switches, and — once — the camera +
   * HKSV controller. The camera stream is derived from the typed handle's
   * `securedDetails()` (V1) or `address` (V2). Returns a disposer.
   *
   * NOTE: the camera/HKSV path cannot be unit/CI-verified — verify against a real
   * intercom in a running Homebridge.
   */
  bind(
    accessory: HomeKitAccessory,
    control: IntercomControl | IntercomV2Control,
    client: LoxoneClient,
    isV2: boolean,
  ): () => void {
    return bindIntercom(this.context, accessory, control, client, isV2);
  }
}

function bindIntercom(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  control: IntercomControl | IntercomV2Control,
  client: LoxoneClient,
  isV2: boolean,
): () => void {
  const disposers: Array<() => void> = [];
  const handle = control as IntercomLike;

  // --- Doorbell (primary service), rung by the `bell` state ---
  const doorbell = new Doorbell(context, accessory);
  try {
    disposers.push(
      handle.onState('bell', () => {
        if (handle.bell) {
          doorbell.triggerDoorbell();
        }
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
  let nativeMotion = false;
  if (isV2) {
    const disposeMotion = bindNativeMotion(context, accessory, control as IntercomV2Control, client);
    if (disposeMotion) {
      nativeMotion = true;
      disposers.push(disposeMotion);
    }
  }

  // --- Camera + HKSV (configure once per accessory) ---
  if (!camerasConfigured.has(accessory)) {
    const doorbellTrigger = { triggerDoorbell: () => doorbell.triggerDoorbell() };
    if (isV2) {
      disposers.push(configureV2Camera(context, accessory, control as IntercomV2Control, doorbellTrigger, nativeMotion));
    } else {
      void configureV1Camera(context, accessory, handle, doorbellTrigger).catch((error) => {
        context.log.warn(`[${control.name}] Camera configuration failed: ${(error as Error).message}`);
      });
    }
  }

  return () => disposers.forEach((dispose) => dispose());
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

async function configureV1Camera(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  handle: IntercomLike,
  doorbellTrigger: { triggerDoorbell: () => void },
): Promise<void> {
  const secured = await handle.securedDetails();
  const videoInfo = secured?.videoInfo;
  if (!videoInfo) {
    context.log.debug(`[${handle.name}] No videoInfo in securedDetails; camera not configured.`);
    return;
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
    return;
  }

  initializeCamera(context, accessory, streamUrl, snapshotUrl, auth, doorbellTrigger, buildTwoWayVars(secured), undefined);
}

function configureV2Camera(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  control: IntercomV2Control,
  doorbellTrigger: { triggerDoorbell: () => void },
  nativeMotion: boolean,
): () => void {
  // The V2 LAN IP arrives asynchronously via the `address` state.
  const handle = control as IntercomLike;
  try {
    return control.onState('address', () => {
      if (camerasConfigured.has(accessory)) {
        return;
      }
      const address = normalizeAddress((control as IntercomV2Control).address);
      if (!address) {
        return;
      }
      const auth = Buffer.from(`${context.settings.username}:${context.settings.password}`, 'utf8').toString('base64');
      const streamUrl = `http://${address}/mjpg/video.mjpg`;
      const twoWayContext: TwoWayAudioContext = { mode: 'loxone-intercom-v2', signalingBaseUrl: `http://${address}` };

      const useSnapshotMotion = context.settings.enableHKSV && !nativeMotion;
      initializeCamera(context, accessory, streamUrl, undefined, auth, doorbellTrigger, undefined, twoWayContext, useSnapshotMotion);
    }, { emitCurrent: true });
  } catch (error) {
    context.log.warn(`[${handle.name}] No address state for IntercomV2 (${(error as Error).message})`);
    return () => undefined;
  }
}

function initializeCamera(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  streamUrl: string,
  snapshotUrl: string | undefined,
  auth: string,
  doorbellTrigger: { triggerDoorbell: () => void },
  twoWayVars: TwoWayAudioTemplateVars | undefined,
  twoWayContext: TwoWayAudioContext | undefined,
  enableSnapshotMotion = context.settings.enableHKSV,
): void {
  if (camerasConfigured.has(accessory)) {
    return;
  }
  camerasConfigured.add(accessory);

  const camera = new CameraService(context, accessory, streamUrl, snapshotUrl, auth, twoWayVars, twoWayContext);
  if (enableSnapshotMotion) {
    // eslint-disable-next-line no-new -- registers its own polling + characteristics on the accessory
    new CameraMotionSensor(context, accessory, camera, doorbellTrigger);
    context.log.info(`[${accessory.displayName}] Camera + snapshot motion configured.`);
  } else {
    context.log.info(`[${accessory.displayName}] Camera configured: ${streamUrl}`);
  }
}

/**
 * Best-effort native motion sensor for an IntercomV2 (a nearby motion control sharing
 * the device UUID prefix). Returns its disposer, or nothing when there is none.
 */
function bindNativeMotion(
  context: IntercomContext,
  accessory: HomeKitAccessory,
  control: IntercomV2Control,
  client: LoxoneClient,
): (() => void) | undefined {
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
    return () => undefined;
  }
  return best.onState('active', () => detected.updateValue(read()), { emitCurrent: true });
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
