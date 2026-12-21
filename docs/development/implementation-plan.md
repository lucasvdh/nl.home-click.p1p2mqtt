# Implementation plan

Source: `context/P1P2MQTT-Homey-handoff.md` (21 December 2026). This plan maps the handoff's work packages to modules and records the design choices made while building packages A and B. Deviations from the handoff are listed with their reason.

## Module map

| Layer | Path | Homey import | Responsibility |
| --- | --- | --- | --- |
| Contracts | `lib/mqtt/transport.ts`, `lib/protocol/types.ts`, `lib/bridge/types.ts` | no | `Transport`, `Incoming`, `Route`, parsed messages, samples, route events |
| Protocol | `lib/protocol/topic-parser.ts` | no | Topic and payload validation, channel classification (P/S/Z/R/W/meter/discovery) |
| Protocol | `lib/protocol/payload.ts` | no | Strict number/boolean/text decoding (`"0"` is false, empty is cleared, never `Boolean("0")`) |
| Protocol | `lib/protocol/e-series.ts` | no | Versioned E-series mapping: wire key to domain field, with the firmware/fixture it rests on |
| Protocol | `lib/protocol/discovery.ts` | no | Declarative reading of Home Assistant discovery configs; no templates are executed |
| MQTT | `lib/mqtt/broker-acl.ts` | no | Pure allow/deny decisions for CONNECT, PUBLISH and SUBSCRIBE |
| MQTT | `lib/mqtt/credentials.ts` | no | Random persistent broker credentials, constant-time comparison |
| MQTT | `lib/mqtt/embedded-broker.ts` | no | Aedes on `node:net`, implements `Transport` |
| Bridge | `lib/bridge/registry.ts` | no | Candidates per route, sessions, samples, snapshot and subscribe, conflict detection |
| Bridge | `lib/bridge/bindings.ts` | no | Installation id to route, persisted through an injected store |
| Homey | `app.ts`, `drivers/altherma/*` | yes | Wiring only: settings, pairing, capabilities, Flow |
| Tooling | `simulator/` | no (dev only) | MQTT.js client that plays JSONL scenarios |

## Work packages

| Package | Status | Notes |
| --- | --- | --- |
| A · Basis | this PR | SDK v3, TypeScript, Compose, lockfile, scripts, pure parser, versioned synthetic fixtures |
| B · First chain | this PR | Embedded Aedes broker, simulator process, pairing, one device, temperatures, a counter, one trigger |
| C · External broker | next | MQTT.js adapter behind the same `Transport`; run the integration suite against Mosquitto |
| D · Physical read | needs hardware | Homey Pro test, anonymised v1.4 captures into `tests/fixtures/captured/` |
| E · Flows | after D | Heating-state derivation, assist timer, diagnostics, Insights |
| F · Control | after E | `CommandService` with one proven setpoint, simulator first |
| G · Extensions | later | Energy, counter analysis, public docs |

## Decisions and deviations

- **App id `nl.home-click.p1p2mqtt`** (chosen by the maintainer on 21 December 2026, replacing the earlier `com.p1p2mqtt`). The repository folder is still `com.p1p2mqtt`. Confirm it with Arnold before registration (handoff §14): an app id is permanent.
- **Embedded broker only in B.** The external mode (C) plugs in behind `Transport`; app settings already store `mode` so the migration path exists.
- **One shared broker credential in embedded mode.** Every bridge logs in with the same generated user. The broker ACL denies every bridge publication on `P1P2/W/#`, so a bridge cannot command another. Per-installation credentials need confirmation of the firmware's subscribe filters first (handoff §4); until then the app shows a visible note when more than one bridge is connected.
- **Sessions.** A route's session number increments when a new broker connection starts publishing that route. Retained replays only fill a snapshot (`quality: "snapshot"`); triggers need two live samples in the same session.
- **No commands in B.** `Transport.sendCommand` exists and is tested at transport level, but no capability or Flow card writes. Control stays off until package F.
- **aedes pinned at 0.51.3.** Every aedes 1.x and 2.x release is ESM-only (2.x declares Node >=22.19), and the exact Node 22 minor on Homey 12.9.0 is unknown. 0.51.3 is the last CommonJS release with the same hook API. The broker stays behind `Transport`, so a later upgrade only touches `lib/mqtt/embedded-broker.ts`. MQTT.js 5.18.0 is a dev dependency for the simulator and tests until package C.
- **Refused publications disconnect the bridge.** aedes 0.51 (MQTT 3.1.1) can only refuse a PUBLISH by closing the connection. The ACL therefore only refuses what the firmware never publishes (`P1P2/W`, meter input, `$SYS`, wildcards). A refused SUBSCRIBE gets return code 128 and the connection stays open.
- **Retained messages live in memory.** The bridge's retained `P1P2/M` state blocks and discovery configs survive a bridge reconnect while the app runs, not an app restart. Check in package D whether the bridge needs them after a Homey restart.

## Control (package F, built before the hardware test)

- **Setpoints.** `lwtAbsolute` (`E36` param 0x06, feedback `S/0/Abs_Heating`, modes 0/2) and `lwtDeviation` (param 0x08, feedback `S/0/Deviation_Heating`, modes 1/3, -10..+10 K step 1). Encoding matches Arnold's HA templates and documented examples. Supply temperature limits: see below. Room setpoint is left out: the firmware does not publish whether room-thermostat control is active.
- **Supply temperature limits (floor heating safety).** Two maxima apply and the stricter wins: the installer's [9-00] on the Daikin (`F/*/9_00_A31122_Temp_Heating_Main_Max`, 37..80) and the device setting *Maximum supply temperature* (`lwt_max`, default 45 °C). The minimum follows [9-01]. A curve shift is refused (`above_max`) when the reported supply target (`S/1/LWT_Setpoint`) minus the current shift plus the new shift would exceed the maximum; lowering is always allowed. When the target or shift is unknown the Daikin's own [9-00] clamp is the only guard. The slider range follows via `setCapabilityOptions`, only on change.
- **Preconditions, checked on request and again right before sending:** control allowed in the device settings, bridge online, no route conflict, `A/8/Control_Function` = 1, `S/0/Program_WD_Abs` known and matching, value within range and step, `S/8/Write_Budget` not 0. An equal confirmed value in the current session is not sent.
- **One outstanding write per installation.** Changes within 2 s are merged (last value wins, earlier requests end as `superseded`). A change while one awaits confirmation is refused as `busy`. No automatic retry.
- **Confirmation** is a live report of the setting (never the measured temperature) in the same session within 60 s. A reconnect, an offline bridge or a timeout fails the write and keeps the last confirmed value.
- **UI versus Flows.** Capability listeners answer at once after the precheck, because Homey's listener timeout is undocumented; a write that is later refused or not confirmed puts the confirmed value back and sets a warning. Flow actions wait for the confirmation and fail with the reason.
- **Capabilities.** `target_temperature.lwt` (system sub-capability, paired with `measure_temperature.lwt` on the dial) instead of a custom capability, decided before the first release so no Flow breaks. `target_lwt_offset` stays custom (a delta in K). Setpoint capabilities are added once the mode matches and never removed.
- **To verify on hardware:** that `Control_Function`, `Write_Budget` and `Program_WD_Abs` arrive with these categories and sources, how fast the setting is reported back after a write, and the Daikin's min/max for the absolute setpoint.

## Ecosystem fit (research 21 December 2026)

- `heatpump` class stays for the main device. Voice assistants and the Matter bridge only expose class `thermostat` with `target_temperature` + `measure_temperature` (+ `thermostat_mode`); a supply-water setpoint must never sit in a bare `target_temperature`, or "set the heating to 21" would set the water to 21 °C.
- Later: a separate room thermostat device (class `thermostat`) once room-thermostat control is confirmed, and possibly a DHW tank device (class `waterheater`/`boiler` with `hot_water_mode`). System capabilities worth using then: `thermostat_mode` (restricted values), `hot_water_mode`, `heater_operation_mode` (`heat_pump`/`gas`), `alarm_freeze_risk` (12.11.0).
- Homey Energy only counts `measure_power`/`meter_power`; gas from the boiler cannot appear as device consumption (`meter_gas` only for whole-home meters). Power without an external meter needs `approximated: true` or stays out.

## Two devices per bridge (21 December 2026)

- **Roles.** A bridge is one installation with up to two devices: `altherma` (class `heatpump`: monitoring, supply setpoint, curve shift, hot water, quiet mode and gas price as device settings) and `thermostat` (class `thermostat`: `measure_temperature`, `target_temperature` as room setpoint, `thermostat_mode` limited to heat/off, `heating_preset`). Both use the same `data.id` (the installation id) and share the binding; `bindings_v1` entries gained `holders`, and entries without it migrate to `["heatpump"]`. The binding is released when the last device is deleted.
- **One command path per installation.** `CommandHub` in the App hands out one `CommandService` per route, so the two devices never have two writes outstanding. Each request carries the requesting device's policy (its own *Allow control* setting; the heat pump's maximum supply temperature). Changes of the same kind coalesce; another kind while one is queued or in flight is `busy`.
- **Commands** (`lib/protocol/e-series-commands.ts`), all from the firmware's HA templates: room setpoint `E360000` (needs `C/9/RT` = 1, range from [3-07]/[3-06], step 0.5), heating on/off `E35002F.. 350031.. 35002D..` (3 writes), preset `E3A0049`, quiet mode `E3A004C`, gas price `E3D001F` (x100, max 655.35 because the template writes four hex digits), DHW setpoint `E360003` (max [6-0E]), DHW on/off `E350040.. 35003E..` (2 writes), DHW boost `E350048.. 350046..` (2 writes). A command needs as much budget as it takes writes. DHW commands and capabilities appear only once the Daikin publishes `S/0/DHW_Setpoint`.
- **Room control flag.** The firmware assumes RT until it has seen C-07, which only arrives in L1. The thermostat shows "waiting" until `C/9/RT` is reported and "no room control" when it is 0.
- **Not built, by design:** schedules (the bridge cannot write the 0x3E schedule memory, and reading needs a non-default firmware build), installer field settings (E39, need a Daikin restart), `L99` restart, cooling, a second zone, Comfort/Eco preset temperatures (odd encoding, later), C2 counter requests (bus timing).
- **To verify on hardware:** the `C/9` and `F/*` topics, `S/0/Gas` unit and source, whether a written room setpoint survives the Daikin schedule while the preset is Schedule, error code bytes against the display code, and the Homey behaviour of `thermostat_mode` with restricted values and of voice assistants on the thermostat class.
- **License: GPL-3.0-only** (chosen by the maintainer on 21 December 2026, like the maintainer's other Homey apps). The app reimplements the bridge's MQTT interface and contains no P1P2MQTT code, so Arnold's CC BY-NC-ND 4.0 terms do not carry over; the README credits his project. Ask Arnold's agreement before publishing anyway, because the name P1P2MQTT is his project's.
- **Name "Daikin P1P2MQTT"** and tagline "Get more out of your Daikin, without the cloud" (maintainer, 21 December 2026). The brand makes it findable; P1P2MQTT sets it apart from the cloud-based Daikin apps and leaves room for the F-series (Sky Air, VRV) later. Altherma stays in the driver name.
