import Homey from "homey";

import { registerPairing } from "../../lib/installation-pairing";

import type ThermostatDevice from "./device";

class ThermostatDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.homey.flow
      .getActionCard("set_heating_preset")
      .registerRunListener(async (args: { device: ThermostatDevice; preset: string }) => {
        await args.device.requestPreset(args.preset);
      });
  }

  async onPair(session: Homey.Driver.PairSession): Promise<void> {
    registerPairing(this, session, (bridge) => `${this.homey.__("pair.thermostat_name")} ${bridge}`);
  }
}

module.exports = ThermostatDriver;
export default ThermostatDriver;
