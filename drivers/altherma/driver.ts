import Homey from "homey";

import type { TriggerId } from "../../lib/bridge/device-model";
import { QUIET_MODES } from "../../lib/bridge/device-model";
import { registerPairing } from "../../lib/installation-pairing";
import type { CommandKind } from "../../lib/services/command-types";

import type AlthermaDevice from "./device";

const TRIGGER_IDS: TriggerId[] = ["compressor_started", "compressor_stopped", "gasboiler_started", "gasboiler_stopped"];

class AlthermaDriver extends Homey.Driver {
  private triggers = new Map<TriggerId, Homey.FlowCardTriggerDevice>();
  private errorTrigger!: Homey.FlowCardTriggerDevice;

  async onInit(): Promise<void> {
    for (const id of TRIGGER_IDS) this.triggers.set(id, this.homey.flow.getDeviceTriggerCard(id));
    this.errorTrigger = this.homey.flow.getDeviceTriggerCard("error_code_changed");

    const condition = (id: string, run: (device: AlthermaDevice) => boolean) =>
      this.homey.flow.getConditionCard(id).registerRunListener((args: { device: AlthermaDevice }) => run(args.device));
    condition("compressor_is_active", (d) => d.requireBoolean("compressorActive"));
    condition("gasboiler_is_active", (d) => d.requireBoolean("gasBoilerActive"));
    condition("control_available", (d) => d.controlStatus() === "ready");
    condition("has_error", (d) => d.requireError());

    const action = <A extends Record<string, unknown>>(id: string, kind: CommandKind, value: (args: A) => number) =>
      this.homey.flow.getActionCard(id).registerRunListener(async (args: A & { device: AlthermaDevice }) => {
        await args.device.requestCommand(kind, value(args));
      });
    action<{ temperature: number }>("set_lwt_setpoint", "lwtAbsolute", (a) => a.temperature);
    action<{ offset: number }>("set_lwt_offset", "lwtDeviation", (a) => a.offset);
    action<{ temperature: number }>("set_dhw_setpoint", "dhwSetpoint", (a) => a.temperature);
    action<{ state: string }>("set_dhw_boost", "dhwBoost", (a) => (a.state === "on" ? 1 : 0));
    action<{ mode: string }>("set_quiet_mode", "quietMode", (a) => QUIET_MODES.indexOf(a.mode as (typeof QUIET_MODES)[number]));
  }

  async trigger(id: TriggerId, device: AlthermaDevice): Promise<void> {
    await this.triggers.get(id)?.trigger(device, {}, {});
  }

  async triggerErrorCode(device: AlthermaDevice, tokens: { error_code: string; previous_error_code: string; has_error: boolean }): Promise<void> {
    await this.errorTrigger.trigger(device, tokens, {});
  }

  async onPair(session: Homey.Driver.PairSession): Promise<void> {
    registerPairing(this, session, (bridge) => `Altherma ${bridge}`);
  }
}

module.exports = AlthermaDriver;
export default AlthermaDriver;
