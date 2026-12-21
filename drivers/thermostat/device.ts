import { PRESETS } from "../../lib/bridge/device-model";
import { InstallationDevice } from "../../lib/installation-device";
import type { ControlStatus } from "../../lib/services/command-service";

class ThermostatDevice extends InstallationDevice {
  protected readonly role = "thermostat" as const;

  /** The firmware assumes room control until it has seen installer setting C-07, so only a reported 0 is trusted. */
  controlStatus(): ControlStatus | "no_room_control" {
    const status = super.controlStatus();
    if (status !== "ready") return status;
    const room = this.snapshot()?.fields.roomControl?.value;
    if (room === undefined) return "waiting";
    return room === 1 ? "ready" : "no_room_control";
  }

  async requestPreset(preset: string): Promise<void> {
    const index = PRESETS.indexOf(preset as (typeof PRESETS)[number]);
    if (index < 0) throw new Error(this.homey.__("command.error.not_supported"));
    await this.requestCommand("presetMode", index);
  }
}

module.exports = ThermostatDevice;
export default ThermostatDevice;
