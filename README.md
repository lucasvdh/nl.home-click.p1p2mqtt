# Daikin P1P2MQTT for Homey

A local Homey Pro app for Arnold's [P1P2MQTT bridge](https://github.com/Arnold-n/P1P2MQTT), which connects to the P1/P2 bus of a Daikin Altherma (E-series). Read the heat pump and gas boiler, change setpoints, and use it all in Flows. No cloud.

> **Status:** in review for the Homey App Store. Tested on an Altherma hybrid; hot water control and other E-series models still need testers.

![Room thermostat, Altherma readings and a graph in Homey](docs/images/homey-control.png)

## What you get

- **Daikin Altherma** device: temperatures, compressor and boiler activity, water pressure, error codes, hot water, and the supply temperature or heating curve shift.
- **Daikin room thermostat** device (optional): room temperature and setpoint, heating on/off, preset.
- Flow cards for compressor and boiler starts and stops, error codes and every setting above.

## Requirements

- A P1P2MQTT bridge running as auxiliary controller (`L1`) for control. You can switch this on in the device settings. Reading works without it.
- An MQTT connection: the bridge connects to the broker built into the app, or the app reads along on your existing broker (for example Home Assistant's). You choose this when adding a device, and can change it later in the app settings. Devices and Flows stay. There you can also turn MQTT off, which frees port 1883 for another app.
- Homey Pro with firmware 12.9.0 or later.

![Adding a bridge in Homey](docs/images/homey-pairing.png)

Control is off until you allow it in the device settings. A change only counts as done when the Daikin reports it back. The app never retries a write on its own, because the bridge's write budget protects the Daikin's memory.

## Development

```sh
npm ci
npm run typecheck && npm run lint
npm test                    # unit tests
npm run test:integration    # real broker on a local port
npm run check-locales
npm run homey-validate      # validation at the verified level
```

Try it without hardware: run the app on a Homey (`npm run homey-run`), start pairing to see the broker details, then play a simulated bridge from your computer:

```sh
P1P2_SIM_USERNAME=… P1P2_SIM_PASSWORD=… \
  npm run simulator -- --scenario hybrid --host <homey-ip> --port 1883
```

`npm run simulator -- --help` lists options for simulating writes, refusals and timeouts.

Design and decisions: [`docs/development/implementation-plan.md`](docs/development/implementation-plan.md). Rules for contributors and agents: [`AGENTS.md`](AGENTS.md).

## Credits and license

Built on Arnold's P1P2MQTT bridge, which made this app possible. Not affiliated with Daikin.

Licensed under the [GNU General Public License v3.0](LICENSE).
