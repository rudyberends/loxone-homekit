# loxone-homekit

Exposes a Loxone system to HomeKit. This is the Loxone ⇄ HAP core behind
[homebridge-loxone-proxy](https://github.com/rudyberends/homebridge-loxone-proxy), usable
by any host that runs [hap-nodejs](https://github.com/homebridge/HAP-NodeJS): Homebridge,
or a process that publishes its own HAP bridge.

It connects with [`loxone-ts-client`](https://www.npmjs.com/package/loxone-ts-client),
reads the Structure File, and maps every supported control to a HomeKit accessory with
realtime two-way updates. The mapped control types are listed in the
[homebridge-loxone-proxy README](https://github.com/rudyberends/homebridge-loxone-proxy#mapped-items).

## Use

```ts
import * as hap from 'hap-nodejs';
import { LoxoneHomeKit, type HomeKitHost } from 'loxone-homekit';

const host: HomeKitHost = {
  hap,                       // the host's HAP instance
  log,                       // debug / info / warn / error
  config: { host: '192.168.1.77', username: 'homekit', password: '…', rooms: { Woonkamer: { bridge: true } } },
  storagePath: '/var/lib/my-host',
  accessories,               // the main bridge's accessories: all / create / register / unregister / hapAccessory
  onShutdown: (listener) => process.once('SIGTERM', listener),
};

const homekit = new LoxoneHomeKit(host);
await homekit.start();       // after the host restored its cached accessories
// …
await homekit.stop();
```

The config takes the same options as homebridge-loxone-proxy (`config.schema.json` there):
the Miniserver connection, `Exclusions`, `rooms` (per room `excluded` or `bridge` for one HAP
bridge per room), aliases, and the HKSV options. Besides those:

| Option | Meaning |
| --- | --- |
| `roomBridgesByDefault` | Every room without a `bridge` setting gets its own HAP bridge. Pair each bridge once and put it in its room: its accessories follow. Central rooms stay on the main bridge. |
| `roomBridgeSecret` | Mixed into the room bridges' usernames and setup codes, so they cannot be worked out from the room names. Keep it: a new secret means new bridges to pair. |
| `excludedControls` | Loxone control UUIDs to leave out one by one; an accessory's `source` leaves out just that accessory (one lamp of a lighting controller, one mood). |

## Overview

`homekit.overview()` tells a host's UI what HomeKit gets, as of the last rebuild: the rooms, every
accessory (name, type, room, which bridge), the controls left out and why (`type`, `room`,
`control`, `unsupported`, `unclassified`), and per room bridge its setup code, QR payload
(`X-HM://…`) and whether it is paired.

## Dependencies

| Package | Kind | Why |
| --- | --- | --- |
| `hap-nodejs` | optional peer (`>=0.11`) | Types only; the HAP instance comes from the host (Homebridge 2's `@homebridge/hap-nodejs` works too). |
| `loxone-ts-client`, `ws` | dependency | Miniserver connection; intercom talkback signalling. |
| `@homebridge/camera-utils` | optional peer | Intercom video (brings ffmpeg); loaded when a camera streams. |
| `@roamhq/wrtc` | optional peer | Intercom two-way audio; loaded when talkback starts. |

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md).

## License

Apache-2.0
