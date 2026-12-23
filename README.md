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
await homekit.ready();       // a host without such a cache: publish the main bridge after this
// …
await homekit.stop();
```

`start()` returns once the controls are bound. Some accessories exist only by a state the
Miniserver sends a moment later (the moods of a lighting controller); `ready()` resolves when
those are there too (or after half a minute, or when there is no connection), and never rejects.
A host that builds its accessories anew at every start publishes its main bridge after it, or
HomeKit sees those accessories missing, removes them, and puts them back without their room.
The room bridges go live at that same moment. Homebridge restores its accessories from a cache
and has no need of it.

The config takes the same options as homebridge-loxone-proxy (`config.schema.json` there):
the Miniserver connection, `Exclusions`, `rooms` (per room `excluded` or `bridge` for one HAP
bridge per room), aliases, and the HKSV options. Besides those:

| Option | Meaning |
| --- | --- |
| `roomBridgesByDefault` | Every room without a `bridge` setting gets its own HAP bridge. Pair each bridge once and put it in its room: its accessories follow. Central rooms stay on the main bridge. |
| `roomBridgeSecret` | Mixed into the room bridges' usernames and setup codes, so they cannot be worked out from the room names. Keep it: a new secret means new bridges to pair. |
| `excludedControls` | Loxone control UUIDs to leave out one by one; an accessory's `source` leaves out just that accessory (one lamp of a lighting controller, one mood). |
| `controls` | Settings per Loxone control UUID (the accessory's serial number in the Home app). `{ "<uuid>": { "tilt": false } }` leaves out the slat tilt of a Jalousie: for a screen that Loxone has down as blinds. |

## Intercom

An Intercom or IntercomV2 becomes a HomeKit video doorbell: the bell rings it, its door-release
outputs are switches, and its camera gives live view, snapshots and HomeKit Secure Video.

| Option | Meaning |
| --- | --- |
| `enableHKSV` | HomeKit Secure Video: recordings with a 4 s prebuffer, triggered by the intercom's motion sensor, or else by motion told from the camera's pictures (compared twice a second, over the whole picture; HomeKit's own activity zones and person detection then decide what it keeps and tells you). |
| `Advanced.EnableTwoWayAudio` | Sound. A Loxone Intercom (Gen 2): its microphone in live view and HomeKit's talk button to its speaker, over WebRTC. The intercom is in a call while somebody watches. Another camera: talkback through `Advanced.TwoWayAudioOutputArgs`. |
| `Advanced.RecordingAudio` | Recordings carry the door's sound (Gen 2, with the above on). Each recording then opens a call to the intercom. Off: a silent track. |
| `Advanced.FfmpegPath` | The ffmpeg to run, when not the one `@homebridge/camera-utils` brings. It needs `libx264`; live sound needs `libfdk_aac` (AAC-ELD) or `libopus`. |

The camera is read over one MJPEG connection, shared by everything that needs pictures, and
nothing is encoded while nobody watches and nothing is recorded: the HKSV prebuffer is kept as
JPEGs. See [ARCHITECTURE.md](ARCHITECTURE.md#intercom-boundary).

## Overview

`homekit.overview()` tells a host's UI what HomeKit gets, as of the last rebuild: the rooms, every
accessory (name, type, room, which bridge), the controls left out and why (`type`, `room`,
`control`, `unsupported`, `unclassified`), and per room bridge its setup code, QR payload
(`X-HM://…`) and whether it is paired.

## Dependencies

| Package | Kind | Why |
| --- | --- | --- |
| `hap-nodejs` | optional peer (`>=0.11`) | Types only; the HAP instance comes from the host (Homebridge 2's `@homebridge/hap-nodejs` works too). |
| `loxone-ts-client`, `ws` | dependency | Miniserver connection; intercom signalling. |
| `@homebridge/camera-utils` | optional peer | Intercom video (brings ffmpeg); loaded when a camera streams or records. |
| `@roamhq/wrtc` | optional peer | A Loxone Intercom (Gen 2)'s sound, both ways; loaded when its audio is first opened. |

## Architecture

See [ARCHITECTURE.md](ARCHITECTURE.md).

## License

Apache-2.0
