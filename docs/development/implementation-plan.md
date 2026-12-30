# Implementation plan

Maps `context/P1P2MQTT-Homey-handoff.md` to modules and records the design choices, with deviations from the handoff and their reason.

## Module map

| Layer | Path | Homey import | Responsibility |
| --- | --- | --- | --- |
| Contracts | `lib/mqtt/transport.ts`, `lib/protocol/types.ts`, `lib/bridge/types.ts` | no | `Transport`, `Incoming`, `Route`, parsed messages, samples, route events |
| Protocol | `lib/protocol/topic-parser.ts` | no | Topic and payload validation, channel classification (P/S/Z/R/W/meter/discovery) |
| Protocol | `lib/protocol/payload.ts` | no | Strict number/boolean/text decoding (`"0"` is false, empty is cleared, never `Boolean("0")`) |
| Protocol | `lib/protocol/e-series.ts` | no | Versioned E-series mapping: wire key to domain field, with the firmware/fixture it rests on |
| Protocol | `lib/protocol/e-series-commands.ts` | no | Command specs and encoding, from the firmware's HA templates |
| Protocol | `lib/protocol/discovery.ts` | no | Declarative reading of Home Assistant discovery configs; no templates are executed |
| MQTT | `lib/mqtt/broker-acl.ts`, `credentials.ts`, `packet-guard.ts` | no | ACL decisions, broker login, packet size limits |
| Broker | `lib/broker-manager.ts` | no | Starts, stops and switches the one active broker connection |
| MQTT | `lib/mqtt/embedded-broker.ts`, `external-broker.ts` | no | Aedes on `node:net`, or MQTT.js to an existing broker; both implement `Transport` |
| Bridge | `lib/bridge/registry.ts` | no | Candidates per route, sessions, samples, snapshot and subscribe, conflict detection |
| Bridge | `lib/bridge/bindings.ts` | no | Installation id to route and the device roles holding it |
| Bridge | `lib/bridge/device-model.ts` | no | Capabilities, settings and triggers per role, derived from domain fields |
| Services | `lib/services/command-service.ts`, `command-hub.ts` | no | One checked command path per installation |
| Homey | `app.ts`, `lib/installation-device.ts`, `lib/installation-pairing.ts`, `drivers/*` | yes | Wiring: broker mode, pairing, capabilities, settings, Flow |
| Tooling | `simulator/` | no (dev only) | MQTT.js client that plays JSONL scenarios and answers commands like the bridge |

## Work packages

| Package | Status | Notes |
| --- | --- | --- |
| A · Basis | done | SDK v3, TypeScript, Compose, scripts, parser, synthetic fixtures |
| B · First chain | done | Embedded broker, simulator, pairing, readings, triggers |
| C · External broker | done | Not yet run against a real Mosquitto or Home Assistant broker |
| D · Physical read | needs hardware | Homey Pro test, anonymised captures into `tests/fixtures/captured/` |
| E · Flows | partly | Triggers and conditions exist; heating-state derivation, assist timer and diagnostics open |
| F · Control | done against the simulator | No physical write yet |
| G · Extensions | open | Energy, counter analysis, public docs |

## Broker

- **Three modes.** Embedded (Aedes, default), an existing broker (MQTT.js), or off. Off runs and connects to nothing, so another MQTT app on the same Homey can take port 1883 before the user connects to it. `lib/broker-manager.ts` owns the switch; the settings page and the pairing screen both use it. Installations are keyed by the bridge's topic names, so devices and Flows survive a switch as long as the bridge keeps its names. Switching Homey before the bridge matters in external mode: control needs values the bridge sends live, and it sends everything when it restarts. The mode is app-wide; switching runs a connection test first and keeps the old broker on failure. Leaving external mode forgets its password.
- **External mode** subscribes only to `P1P2/P|L|S/#`, sends commands with QoS 0 and a clean session (no hidden resends), and treats the MQTT retain flag as "replay". It reports connected only after every subscription is granted. Route conflicts cannot be detected there, so enabling control doubles as the user's confirmation that routes are unique (handoff §6).
- **One shared credential in embedded mode.** Every bridge logs in with the same user. New installations use the firmware's factory login `P1P2`/`P1P2`, which the bridge's portal prefills, so only the server address has to be typed; installations from before keep their generated login. Someone on the LAN who knows it can publish false readings and read along, but cannot command the Daikin. The ACL denies every bridge publication on `P1P2/W/#`, so a bridge cannot command another. Per-installation credentials need confirmation of the firmware's subscribe filters first (handoff §4).
- **Hardening.** A packet guard refuses oversized packets before Aedes buffers them (4 KB before CONNECT, 64 KB after); `server.maxConnections` limits raw sockets. Commands go out with QoS 0.
- **Refused publications disconnect the bridge.** aedes 0.51 (MQTT 3.1.1) can only refuse a PUBLISH by closing the connection, so the ACL only refuses what the firmware never publishes (`P1P2/W`, meter input, `$SYS`, wildcards). A refused SUBSCRIBE gets return code 128 and the connection stays open.
- **Resend after a reconnect.** The firmware only publishes changes after a reconnect, so control function and write budget would stay unknown after an app restart. The embedded broker sends `homeassistant/status` = `online` (QoS 0, not retained) to a bridge 5 s after it subscribes to that topic, once per connection and only to that client. The bridge then resends all values and its discovery configs, like `D3`. It restarts nothing and costs no write budget. External mode never sends it, because other devices listen to that topic too. First seen on real hardware with v0.9.58rc34 on 2026-12-30.
- **Retained messages live in memory.** They survive a bridge reconnect while the app runs, not an app restart. Check in package D whether the bridge needs them after a Homey restart.
- **aedes pinned at 0.51.3.** Every aedes 1.x and 2.x release is ESM-only, and the exact Node 22 minor on Homey 12.9.0 is unknown. 0.51.3 is the last CommonJS release with the same hook API.

## Sessions and data quality

- A route's session number increments when a new broker connection starts publishing that route. Retained replays only fill a snapshot (`quality: "snapshot"`); triggers need two live samples in the same session. A replayed "online" never starts a session.

## Devices

- **Two roles per bridge.** `altherma` (class `heatpump`: monitoring, supply setpoint, curve shift, hot water, quiet mode and gas price as device settings) and `thermostat` (class `thermostat`: room temperature and setpoint, `thermostat_mode` limited to heat/off, `heating_preset`). Both use the installation id as `data.id` and share the binding, which is released when the last device is deleted.
- **Class `heatpump` for the main device.** Voice assistants and the Matter bridge expose class `thermostat` with `target_temperature`; a supply-water setpoint must never sit in a bare `target_temperature`, or "set the heating to 21" would set the water to 21 °C.
- **Capabilities.** `target_temperature.lwt` (system sub-capability) for the supply setpoint, custom `target_lwt_offset` (a delta in K), custom `water_pressure` in bar, custom `heat_output_*` in W (not `measure_power`, which Energy would count as consumption). Setpoint capabilities are added once the mode matches and never removed. DHW capabilities appear once the Daikin publishes `S/0/DHW_Setpoint`.
- **Curve shift is a sensor plus a device setting** (`lwt_offset`), not a slider: Homey shows a slider without a name, and a shift is set rarely. The capability and the Flow card are unchanged.
- **Unconnected tank sensor.** The Daikin reports about -40.8 °C without a tank sensor; `measure_temperature.dhw` is then empty and is not added to new devices.
- **Error code.** The capability shows "None" when all bytes are zero; the Flow tokens keep the raw bytes.
- **Room control flag.** The firmware assumes RT until it has seen C-07, which only arrives in L1. The thermostat shows "waiting" until `C/9/RT` is reported and "no room control" when it is 0.

## Control

- **Commands** (`lib/protocol/e-series-commands.ts`): supply setpoint `E360006` (modes 0/2), curve shift `E360008` (modes 1/3, -10..+10 K), room setpoint `E360000` (needs `C/9/RT` = 1, range [3-07]/[3-06], step 0.5), heating on/off `E35002F.. 350031.. 35002D..` (3 writes), preset `E3A0049`, quiet mode `E3A004C`, gas price `E3D001F` (x100, max 655.35), DHW setpoint `E360003` (max [6-0E]), DHW on/off (2 writes), DHW boost (2 writes).
- **Auxiliary control from Homey.** Deviation from the spec, which left L1 to Home Assistant or telnet: the `altherma` device setting *Bridge as auxiliary controller* (`aux_control`) sends `L1`/`L0` through the same command path and is confirmed by `A/8/Control_Function`. It needs *Allow control*, a live control function report and costs no write budget. Only a user's settings change sends it, never pairing or a reconnect; *Allow control* off still leaves the bridge's mode alone.
- **Supply temperature limits (floor heating safety).** The stricter of the installer's [9-00] and the device setting *Maximum supply temperature* (`lwt_max`, default 45 °C) applies; the minimum follows [9-01]. A curve shift is refused (`above_max`) when the predicted supply target would exceed the maximum; lowering is always allowed.
- **Preconditions, checked on request and again right before sending:** control allowed, bridge online, no route conflict, control function and write budget reported live by the bridge (not replayed), control function = 1, mode known and matching, value within range and step, budget at least the command's number of writes. An equal live value in the current session is not sent.
- **One outstanding write per installation.** `CommandHub` hands out one `CommandService` per route, shared by both devices. Changes of the same kind within 2 s are merged; another kind while one is queued or in flight is `busy`. No automatic retry.
- **Confirmation** is a live report of the setting (never the measured temperature) within 60 s. When the timeout passes and the last live report already equals the requested value, the outcome is "unchanged" rather than a failure.
- **UI versus Flows.** Capability listeners answer at once after the precheck; a write that is later refused or not confirmed puts the reported value back and sets a warning. Flow actions wait for the confirmation and fail with the reason.
- **Not built, by design:** schedules (the bridge cannot write the 0x3E schedule memory), installer field settings (E39, need a Daikin restart), `L99` restart, cooling, a second zone, Comfort/Eco preset temperatures, C2 counter requests (bus timing).

## To verify on hardware

- The categories and sources of `Control_Function`, `Write_Budget`, `Program_WD_Abs`, the `C/9` and `F/*` topics and `S/0/Gas`.
- How fast a setting is reported back after a write, and whether the bridge republishes unchanged values after a reconnect.
- Whether a written room setpoint survives the Daikin schedule while the preset is Schedule.
- Error code bytes against the display code.
- Homey behaviour of `thermostat_mode` with restricted values, of voice assistants on the thermostat class, and whether capabilities added after pairing get their manifest titles.

## License and name

- **GPL-3.0-only.** The app reimplements the bridge's MQTT interface and contains no P1P2MQTT code.
- **Name "Daikin P1P2MQTT".** The brand makes it findable; P1P2MQTT sets it apart from the cloud-based Daikin apps and leaves room for the F-series. Altherma stays in the driver name.
