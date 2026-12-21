# Daikin P1P2MQTT for Homey

A native, local Homey Pro app for Arnold Niessen's [P1P2MQTT bridge](https://github.com/Arnold-n/P1P2MQTT). The bridge reads the Daikin P1/P2 bus, publishes over MQTT and accepts commands; this app runs the MQTT broker inside Homey (or, later, connects to an existing one) and turns the bridge into a Homey device you can read and control, with Flow cards.

## Goals

1. **Control.** Change the supply (leaving water) temperature setpoint (`target_temperature.lwt`, absolute mode) or the heating curve shift (`target_lwt_offset`, weather dependent mode), from the device and from Flows. The app reads the active mode from `S/0/Program_WD_Abs` and only offers the setpoint that applies. A change only counts as done when the Daikin reports the new setting back. The room thermostat device sets the desired room temperature when the Daikin is room-thermostat controlled (`C/9/RT`).
2. **Insight.** See what the compressor and gas boiler do, follow supply, return and outside temperatures, tell assisting heating apart from hot water, and start Flows on those transitions.

Control has rules the app enforces rather than hides:

- The bridge must run as auxiliary controller (`L1`). Arnold's confirmation for this installation assumes a Daikin LAN adapter or Home Hub is already connected; check that first.
- The bridge has a write budget that protects the Daikin's memory. The app never raises or resets it, merges quick slider changes into one write, and never retries on its own.
- There is no acknowledgement on the bus. The app waits for the Daikin to report the new setting (not the slowly changing measured temperature) and otherwise reports a timeout.
- No installer parameters, control mode changes, forced defrost or gas/electric switching in v1.

> **Status: development version 0.1.0, not published.** The app id `nl.home-click.p1p2mqtt`, the GitHub URLs and the app name are **provisional**. Ownership, organisation and naming are open decisions (see `context/P1P2MQTT-Homey-handoff.md` §14) and must be settled before anything is registered or published. An app id cannot be changed later.

First target: one Daikin Altherma hybrid (EHYHBH05AAV32: 5 kW heat pump with gas boiler) on a Homey Pro (Early 2023).

## What works (packages A and B)

| | Status | Proven with |
| --- | --- | --- |
| Topic and payload parser, E-series mapping | done | unit tests, synthetic fixtures |
| Embedded MQTT broker (Aedes) with login and topic ACL | done | integration tests with real MQTT clients |
| Simulator that behaves like the bridge's MQTT client | done | integration test, manual run |
| Pairing: a heat pump device and a room thermostat device per bridge, sharing one installation and one command path | done | unit tests of bindings and command hub, validator; **not yet run on a Homey** |
| Readings: temperatures, counters, water pressure and flow, error codes, backup heater, pump, DHW valve, estimated heat output, COP | done | unit tests, synthetic fixtures |
| Flow: compressor/boiler started/stopped, is active | done | unit tests of the decision logic; **not yet run on a Homey** |
| Control: supply setpoint, curve shift, room setpoint, heating on/off, preset, hot water (setpoint, on/off, boost), quiet mode, gas price; one checked command path with coalescing, confirmation, timeout and write cost (package F) | done | unit tests, integration tests against the simulated bridge and Daikin; **no physical write yet** |
| External broker (package C) | not yet | |
| Physical bridge and Daikin | not yet | no captures exist; see "First hardware test" |

## Requirements and versions

| Tool | Version used | Notes |
| --- | --- | --- |
| Node.js | 22 (`engines`), developed on 26.13 | Homey runs Node 22 from firmware 12.9.0, so `compatibility` is `>=12.9.0` |
| Homey CLI | 4.6.4 (`homey` devDependency) | its own `engines` asks for Node >= 24 |
| TypeScript | 5.9.3 | CommonJS output in `.homeybuild/` |
| aedes | 0.51.3 (exact) | last CommonJS release; 1.x/2.x are ESM-only and 2.x needs Node >= 22.19 |
| mqtt (MQTT.js) | 5.18.0 (exact, dev only) | simulator and tests; becomes a runtime dependency with package C |

## Commands

```sh
npm ci
npm run typecheck
npm test                     # unit tests, no network, no Homey
npm run test:integration     # real broker on a random local port + MQTT.js clients
npm run lint
npm run check-locales
npm run build                # tsc
npm run validate:homey       # homey app validate --level publish (offline, no login)
npm run homey-validate       # --level verified, as CI runs it
npm run simulator -- --scenario hybrid --help
```

`npm run homey-run` installs the app on your Homey in development mode. It needs `homey login` and touches a real Homey, so run it yourself.

## Trying the chain without hardware

1. Run the app on a Homey (`npm run homey-run`) and start pairing *Daikin Altherma (P1P2MQTT)*. The first screen shows the Homey's address, the port (1883) and a generated user name and password. They are created once and reused after restarts.
2. From a computer on the same network, start the simulator with those values:

   ```sh
   P1P2_SIM_USERNAME=homey-xxxxxx P1P2_SIM_PASSWORD='…' \
     npm run simulator -- --scenario hybrid --host 192.168.1.50 --port 1883
   ```

   Without a Homey, test against a local broker the same way the integration tests do.
3. The pairing screen shows one connected client and the installation `P1P2MQTT/bridge0`. Select *Next* and add it.
4. Expected values on the device for the `hybrid` scenario: outside temperature, the water temperature after the heat pump (R1T), supply (R2T) and return (R4T), compressor and gas boiler state and the compressor start count. Room temperature, defrost, DHW demand and the boiler start count appear as soon as the bridge sends them.
5. The compressor goes from off to on during the scenario. That fires *Compressor started* once. The first values after connecting are a baseline and never fire a Flow.

Use `--device` and `--bridge` to simulate a second bridge, and `--speed 10` to play faster.

### Control in the simulator

The simulator also plays the bridge and the Daikin for setpoint writes (`simulator/bridge-responder.ts`). It publishes `A/8/Control_Function`, `S/0/Program_WD_Abs`, `S/0/Abs_Heating`, `S/0/Deviation_Heating` and `S/8/Write_Budget`, answers `E36` writes on `P1P2/W/<device>/<bridge>` after a delay, spends one write per change and reports the new setting back. It logs every command it receives with its retain flag.

| Flag | Effect |
| --- | --- |
| `--mode 0` / `--mode 1` | absolute supply temperature / weather dependent (default), so only the matching setpoint is accepted |
| `--no-control` | the bridge is not auxiliary controller (L1); writes are refused |
| `--budget 0` | no writes left; the bridge answers "No write budget left" |
| `--confirm-delay 10000` | the Daikin takes 10 seconds to report the change |
| `--behaviour ignore` / `reject` | the Daikin never reports, or reports the old value again; Homey must time out without a false confirmation |

## How it works

```
bridge (MQTT client) ──► Aedes broker in the app ──► topic parser ──► BridgeRegistry ──► Altherma device
                                                     (lib/protocol)    (lib/bridge)       (drivers/altherma)
```

- `lib/` has no Homey imports and is unit tested. `app.ts`, `drivers/altherma/driver.ts` and `device.ts` only wire it to Homey.
- One Homey device per bridge route (`P1P2/P/<device>/<bridge>/…`). The device's `data.id` is a local installation id; the route sits in the device store and in a persistent binding, so a bridge never becomes two devices.
- Retained values (a broker replay) only fill the overview. A Flow fires only on a live change against a live value in the same connection session.
- The broker accepts one generated login. Bridges may publish their data topics, but never on `P1P2/W` (commands), and may not subscribe to wildcards that would show them other bridges' commands.

The design, decisions and the work packages that follow are in [`docs/development/implementation-plan.md`](docs/development/implementation-plan.md). Agent and contributor rules are in [`AGENTS.md`](AGENTS.md).

## Privacy and network

Plain MQTT is unencrypted. Keep the bridge and Homey on a trusted local network and never forward the port. The app does not log passwords, and the broker password is shown only in the pairing screen.

## Credits and license

Built for the [P1P2MQTT](https://github.com/Arnold-n/P1P2MQTT) bridge by Arnold Niessen, who did the reverse engineering of the Daikin P1/P2 bus that makes this app possible. The MQTT topics, parameter names and command formats come from that project, which has its own license (CC BY-NC-ND 4.0 with exceptions, see its README). This app implements the MQTT interface independently: it contains no firmware code, documentation or images from P1P2MQTT and is not maintained by its author. It is a community project, not affiliated with Daikin.

This app is licensed under the [GNU General Public License v3.0](LICENSE).
