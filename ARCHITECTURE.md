# Architecture

This package has one product boundary: Loxone <-> HomeKit. It is the core behind [homebridge-loxone-proxy](https://github.com/rudyberends/homebridge-loxone-proxy) and any other host that runs hap-nodejs. The architecture is optimized for that bridge and should stay boring, explicit, and testable.

## Layers

| Layer | Module(s) | Owns | Must not own |
| --- | --- | --- | --- |
| Host (outside this package) | e.g. homebridge-loxone-proxy's `LoxonePlatform` | Lifecycle and the accessory cache: implements `HomeKitHost` (on Homebridge's API, or on its own HAP bridge). | Loxone protocol details or item semantics. |
| Host boundary | `HomeKitHost` | What the core needs from whoever runs it: HAP (at runtime), log, config, a storage path, the main bridge's accessory store, a shutdown hook. | Any Homebridge type. |
| Core | `LoxoneHomeKit`, `index.ts` (public API) | Owns the name registry and the binding coordinator; exposes HAP `Service`/`Characteristic` from the host's HAP to the binders. | Homebridge specifics (cache, plugin registration). |
| Loxone transport | [`loxone-ts-client`](https://www.npmjs.com/package/loxone-ts-client) (external dependency) | All Miniserver communication: websocket, token auth, Structure File parsing, encrypted commands, state subscriptions, and the typed room/control model. | HomeKit concepts. |
| Binding coordinator | `LoxoneBindingCoordinator` | Connection orchestration, per-room control discovery, accessory planning, reconciliation (create/update/restore/remove), routing accessories to the main or a per-room bridge, room/type filtering, central-room handling. | HAP characteristic specifics — it delegates those. |
| Control routing | `ControlBinders` (`CONTROL_BINDERS`, `COMPOSITE_BINDERS`) | Mapping each Loxone control `type` to a `PlannedAccessory` (which HomeKit service(s) and which bindings). | Talking to the Miniserver. |
| Binding tables | `binding/tables/*Bindings.ts` | Declarative characteristic ⇄ state/command bindings per control family (lighting, covering, fan, sensor, thermostat, alarm, radio, switch, pushbutton, mood, contact, smoke). | Imperative service construction. |
| Binding engine | `BindingEngine.bindCharacteristics`, `CharacteristicBinding`, `ServiceResolver` | Applying a binding: wiring a HAP characteristic to a control's Loxone state (`handle.onState`) and command (`handle.send`). | Inventing command strings or reaching past the typed handle. |
| Complex binders | `binding/binders/*` | Imperative wiring for controls that are not a simple table: `nfcCodeTouch`, `irrigation`, `color`. | Generic command/state rules where a table suffices. |
| Per-room publishing | `RoomBridgePublisher` | One HAP `Bridge` per room, deterministic pairing identity, and the manifest the config UI reads. | Loxone semantics. |
| Naming | `AccessoryNameRegistry` | Clean, unique, HAP-safe, UUID-stable accessory names. | — |
| Intercom | `intercom/*` (entry: `intercom/index.ts`) | Intercom/IntercomV2 binding, camera streaming, HKSV recording + prebuffer, doorbell, motion, WebRTC audio. | The core: it sees only its `IntercomContext`. |

## Command And State Rules

- A control's HomeKit shape, its Loxone state UUIDs, and its commands live in the declarative binding tables (or in a binder, for complex controls).
- Bindings reach the Miniserver only through the typed `ControlHandle` from `loxone-ts-client`: read state via `handle.state(...)` / `handle.onState(...)`, send via `handle.send(...)`.
- The core has no hand-rolled command bus or state router; the library's typed handles own subscription and dispatch. Do not re-implement that layer.
- Binders and tables must not reach into the raw `loxone-ts-client` client/transport directly — go through the control handle.
- HomeKit service code must not talk to the transport directly.
- Nothing in this package imports `homebridge`. hap-nodejs is imported for types only (a peer dependency); HAP comes at runtime from `HomeKitHost.hap`, so services and characteristics belong to the host's HAP instance.
- The media path's heavy dependencies are optional peers: `@homebridge/camera-utils` (with ffmpeg) is loaded when a camera streams or records, `@roamhq/wrtc` when an intercom's audio is first opened.

## Transport Boundary

`loxone-ts-client` is a separately published, independently versioned npm package. It owns every Loxone protocol concern and exposes typed control handles, a room view, and Miniserver discovery. This package depends on it and adds only the HomeKit binding layer, which keeps the boundary clean:

- tests can run without a Miniserver;
- the binding coordinator stays independent of concrete protocol event shapes;
- transport behavior can evolve in `loxone-ts-client` without leaking into HomeKit mapping code.

## Intercom Boundary

Intercom and IntercomV2 are intentionally a separate bounded context. They include HKSV, WebRTC signaling, prebuffering, talkback, camera streams, and Miniserver token use — flows that are not the same as normal command/state accessories. They live in `intercom/`:

| Module | Owns |
| --- | --- |
| `intercom/index.ts` | The only entry point for the rest of the package. |
| `intercom/IntercomContext.ts` | What the intercom gets from the core: HAP, log, its settings, the Miniserver token. |
| `intercom/IntercomBinder.ts` | Binding an Intercom/IntercomV2 onto its accessory: doorbell, door-release switches, camera, motion. |
| `intercom/services/*` | The camera (the HomeKit doorbell controller and what it shares), the doorbell service, snapshot motion. |
| `intercom/media/*` | The one connection to the camera (`MjpegSource`), the constant-rate feed to an encoder (`FramePump`), the audio clock (`PcmClock`), ffmpeg processes, and the pure splitters for JPEG and fragmented MP4. |
| `intercom/hksv/*` | Live streaming and snapshots (`StreamingDelegate`), HKSV recording (`RecordingDelegate`). |
| `intercom/webrtc/*` | A Loxone Intercom (Gen 2)'s audio: signalling (`IntercomSignaling`), one call (`IntercomCall`), and the call shared by all who listen (`IntercomAudio`). |

### How the media flows

```text
intercom ──MJPEG/HTTP──▶ MjpegSource ──┬─▶ FramePump ─▶ ffmpeg (H.264/SRTP) ─▶ HomeKit live view   (per viewer)
   (one connection,        │ history   ├─▶ FramePump ─▶ ffmpeg (fMP4) ───────▶ HomeKit Secure Video (per event)
    while needed)          │ = prebuffer├─▶ snapshot (the latest JPEG)
                           │           └─▶ picture motion (a small ffmpeg, two pictures a second)
intercom ◀──WebRTC, G.711──▶ IntercomAudio ──mic PCM──▶ PcmClock ─▶ ffmpeg (AAC-ELD/Opus │ AAC-LC)
   (one call, while needed)        ▲──speaker PCM── ffmpeg ◀── HomeKit talkback
```

- **One connection, nothing encoded at rest.** The intercom sends JPEGs, so every picture is a key frame. The HKSV prebuffer is the last seconds of JPEGs in memory, not a running encoder: a recording encodes them and the live ones after them in one ffmpeg, with the configuration HomeKit selected, and the first fragment is there within a second or so. Live viewers, recordings, snapshots and snapshot motion all read the same connection, which is open only while one of them holds it.
- **The wall clock is the media clock.** `FramePump` writes frame `n` as the picture of `start + n / fps`, repeating or leaving out camera frames as needed; `PcmClock` pads silence where the microphone has none (the prebuffer, the call still connecting). Sound and picture therefore stay in step, and a fragment is exactly as long as its key frame interval.
- **HKSV by the contract.** The motion sensor is given to the controller (`sensors.motion`), which links it to the recording management and switches it with the camera; the Doorbell service is the accessory's primary one. A recording yields the initialization segment, then one `moof`+`mdat` per key frame interval; it ends when HomeKit closes it, and a stream that cannot go on is ended with a last packet that is not empty (hap-nodejs before 2.3.1 sends nothing for an empty one). Audio is in a recording only while HomeKit's "recording audio" is on: the door's sound when `Advanced.RecordingAudio` is set, else silence.
- **Motion from the pictures.** Where the intercom has no motion sensor of its own, a small ffmpeg decodes two pictures a second to a 64×36 grey grid, and two in a row that differ from the one before, in part of the grid, are motion. It runs while HomeKit has the camera on. It only starts a recording: HomeKit's own analysis (activity zones, people) decides what is kept and notified.
- **The intercom's audio is a call.** A Gen 2 has no listen-only mode: hearing its microphone means the call a Loxone app makes when its user taps the talk button (`call … "new"`, then `call … "add_audio"`; G.711 at 8 kHz both ways; `callState` 1 meanwhile). `IntercomAudio` therefore opens it only while a viewer watches (or a recording with sound runs), shares it between them, and makes it again when it drops. It sends silence when there is nothing to say: an intercom that gets no audio for some eight seconds ends the call. The signalling authenticates with the Miniserver token (`IntercomContext.communicationToken`); see `IntercomSignaling` for the handshake.

The rules, checked by `test/boundaries.test.js`:

- The rest of the package imports from `intercom/index.ts` only. The core holds one `IntercomBinder` (`LoxoneHomeKit.intercom`) and builds its `IntercomContext`.
- The intercom imports from the rest of the package only `HomeKitHost` (types) and `AccessoryNameRegistry`. It never sees `LoxoneHomeKit`, the binding coordinator or the binding tables.
- The intercom's Loxone side goes through `loxone-ts-client`'s typed handles (`securedDetails()`, `address`, sub-controls), like any binder.
- Subscriptions live as long as a binding; the camera lives as long as the accessory. A rebuild re-binds and points the existing camera at the current stream (its controller stays, or HomeKit would lose the HKSV settings); the camera stops when the coordinator disposes the binding with `removed` (the accessory is pruned, or the host stops).

Keeping the context narrow is what makes the intercom movable: should it ever need a package of its own, it moves as is.

## Release Rules

Versioning is owned by semantic-release. Use conventional commits:

| Commit | Release |
| --- | --- |
| `fix: ...` | patch |
| `feat: ...` | minor |
| `refactor!: ...` plus `BREAKING CHANGE: ...` footer | major |

Example of a breaking footer:

```text
refactor!: rebuild on a declarative binding engine over loxone-ts-client

BREAKING CHANGE: requires Node.js 22 and replaces lxcommunicator with loxone-ts-client.
```

Every push to `main` is released by semantic-release.
