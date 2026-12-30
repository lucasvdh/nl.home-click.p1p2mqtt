import { errorCodeChange, errorCodeOf, errorCodeText, hasError, triggerFor } from "../../lib/bridge/device-model";
import type { FieldChange, FieldSamples } from "../../lib/bridge/types";
import { InstallationDevice } from "../../lib/installation-device";
import { DEFAULT_MAX_SUPPLY_C } from "../../lib/services/command-service";
import type { ControlPolicy } from "../../lib/services/command-types";

import type AlthermaDriver from "./driver";

class AlthermaDevice extends InstallationDevice {
  protected readonly role = "heatpump" as const;

  protected policy(): ControlPolicy {
    const max = Number(this.setting("lwt_max"));
    return { ...super.policy(), maxSupply: Number.isFinite(max) && max >= 25 ? max : DEFAULT_MAX_SUPPLY_C };
  }

  protected displayValue(capability: string, value: unknown): unknown {
    if (capability !== "error_code" || typeof value !== "string") return value;
    return errorCodeText(value, this.homey.__("error_code.none"));
  }

  requireError(): boolean {
    const snapshot = this.snapshot();
    const value = snapshot?.link === "offline" ? undefined : hasError(errorCodeOf(snapshot?.fields ?? {}));
    if (value === undefined) throw new Error(this.homey.__("error.value_unknown"));
    return value;
  }

  protected async onFieldChange(change: FieldChange, fields: FieldSamples): Promise<void> {
    const driver = this.driver as unknown as AlthermaDriver;
    const trigger = triggerFor(change);
    if (trigger) {
      this.log("[flow]", trigger);
      await driver.trigger(trigger, this);
    }
    const error = errorCodeChange(change, fields);
    if (error) {
      this.log("[flow] error_code_changed");
      await driver.triggerErrorCode(this, {
        error_code: error.current,
        previous_error_code: error.previous,
        has_error: hasError(error.current) ?? false,
      });
    }
  }
}

module.exports = AlthermaDevice;
export default AlthermaDevice;
