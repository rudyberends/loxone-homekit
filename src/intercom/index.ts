/**
 * The intercom: Intercom and IntercomV2 as a HomeKit doorbell + camera (HKSV,
 * talkback). A bounded context of its own: the rest of the package imports only
 * from here, and the intercom imports from the rest only `HomeKitHost` (types)
 * and `AccessoryNameRegistry` (test/boundaries.test.js holds both directions).
 */
export { IntercomBinder } from './IntercomBinder';
export { intercomSettings } from './IntercomContext';
export type { IntercomContext, IntercomSettings } from './IntercomContext';
