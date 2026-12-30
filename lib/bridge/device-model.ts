import type { Link } from "../mqtt/transport";
import { COMMANDS } from "../protocol/e-series-commands";
import type { DomainField } from "../protocol/types";
import { availabilityOf } from "../services/command-service";
import type { CommandKind } from "../services/command-types";
import type { DeviceRole } from "./bindings";
import type { FieldChange, FieldSamples, FieldValue, InstallationSnapshot } from "./types";

export interface CapabilityBinding {
  capability: string;
  field: DomainField;
  /** Set when the capability is writable; the Daikin's report of `field` confirms the write. */
  command?: CommandKind;
  /** Capability present from pairing on, rather than added once the bridge sends the field. */
  static?: boolean;
  /** Null clears the capability: the Daikin has no such reading. */
  toCapability?: (value: FieldValue) => unknown;
  /** For a capability combined from several fields: recomputed when any of them changes. */
  combines?: readonly DomainField[];
  derive?: (fields: FieldSamples) => unknown;
  /** Returns undefined for a capability value the Daikin cannot take. */
  fromCapability?: (value: unknown) => number | undefined;
}

const booleanAsNumber = (value: unknown): number | undefined => (typeof value === "boolean" ? (value ? 1 : 0) : undefined);
const asNumber = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

export const PRESETS = ["schedule", "eco", "comfort"] as const;
/** Indexed by the Daikin's quiet mode value: 0 automatic, 1 always off, 2 on. */
export const QUIET_MODES = ["auto", "off", "on"] as const;

export const ERROR_FIELDS = ["errorCode1", "errorCode2", "errorSubCode"] as const satisfies readonly DomainField[];

/** The three error bytes as the bridge publishes them; the mapping to Daikin display codes is unknown. */
export function errorCodeOf(fields: FieldSamples): string | undefined {
  const parts = ERROR_FIELDS.map((f) => fields[f]?.value);
  if (parts.every((p) => p === undefined)) return undefined;
  return parts.map((p) => (p === undefined ? "?" : String(p))).join(" ");
}

/** Unknown encoding: every byte zero is taken as "no error". */
export function hasError(code: string | undefined): boolean | undefined {
  if (code === undefined || code.includes("?")) return undefined;
  return code.split(" ").some((p) => Number.parseInt(p, 16) !== 0);
}

export function errorCodeText(code: string, none: string): string {
  return hasError(code) === false ? none : code;
}

const POSITIVE = (value: FieldValue) => (typeof value === "number" && value > 0 ? value : undefined);

/** Without a tank sensor the Daikin reports about -40.8 °C (noted in the bridge firmware); tank water never gets near this. */
const TANK_SENSOR_MISSING_BELOW_C = -20;
const tankTemperature = (value: FieldValue) => (typeof value === "number" && value < TANK_SENSOR_MISSING_BELOW_C ? null : value);

export const CAPABILITY_MODELS: Record<DeviceRole, readonly CapabilityBinding[]> = {
  heatpump: [
    { capability: "measure_temperature", field: "roomTemperature" },
    { capability: "measure_temperature.outside", field: "outsideTemperature" },
    { capability: "measure_temperature.after_hp", field: "waterAfterHeatPump" },
    { capability: "measure_temperature.lwt", field: "waterSupply" },
    { capability: "measure_temperature.return", field: "waterReturn" },
    { capability: "compressor_active", field: "compressorActive" },
    { capability: "gasboiler_active", field: "gasBoilerActive" },
    { capability: "defrost_active", field: "defrostActive" },
    { capability: "dhw_demand", field: "dhwDemand" },
    { capability: "starts_compressor", field: "startsCompressor" },
    { capability: "starts_gasboiler", field: "startsGasBoiler" },
    { capability: "target_temperature.lwt", field: "lwtAbsoluteHeating", command: "lwtAbsolute", fromCapability: asNumber },
    { capability: "target_lwt_offset", field: "lwtDeviation", command: "lwtDeviation", fromCapability: asNumber },
    { capability: "measure_temperature.dhw", field: "dhwTankTemperature", toCapability: tankTemperature },
    { capability: "water_pressure", field: "waterPressure" },
    { capability: "measure_water.flow", field: "waterFlow" },
    { capability: "error_code", field: "errorCode1", combines: ERROR_FIELDS, derive: errorCodeOf },
    {
      capability: "backup_heater_active",
      field: "backupHeaterActive",
      combines: ["backupHeaterActive", "backupHeater2Active"],
      derive: (fields) => {
        const values = [fields.backupHeaterActive?.value, fields.backupHeater2Active?.value];
        if (values.every((v) => v === undefined)) return undefined;
        return values.some((v) => v === true);
      },
    },
    { capability: "circulation_pump_active", field: "circulationPumpActive" },
    { capability: "dhw_valve_active", field: "dhwValveActive" },
    { capability: "climate_heating_active", field: "climateHeatingActive" },
    { capability: "heat_output_heatpump", field: "heatOutputHeatPump" },
    { capability: "heat_output_gasboiler", field: "heatOutputGasBoiler" },
    { capability: "cop_lifetime", field: "copLifetime", toCapability: POSITIVE },
    { capability: "target_temperature.dhw", field: "dhwSetpoint", command: "dhwSetpoint", fromCapability: asNumber },
    { capability: "onoff.dhw", field: "dhwOn", command: "dhwOn", fromCapability: booleanAsNumber },
    { capability: "dhw_boost", field: "dhwBoost", command: "dhwBoost", fromCapability: booleanAsNumber },
  ],
  thermostat: [
    { capability: "measure_temperature", field: "roomTemperature", static: true },
    { capability: "target_temperature", field: "roomSetpoint", command: "roomHeating", static: true, fromCapability: asNumber },
    {
      capability: "thermostat_mode",
      field: "heatingOn",
      command: "heatingOn",
      static: true,
      toCapability: (value) => (value ? "heat" : "off"),
      fromCapability: (value) => (value === "heat" ? 1 : value === "off" ? 0 : undefined),
    },
    {
      capability: "heating_preset",
      field: "presetMode",
      command: "presetMode",
      toCapability: (value) => (typeof value === "number" ? PRESETS[value] : undefined),
      fromCapability: (value) => {
        const index = PRESETS.indexOf(value as (typeof PRESETS)[number]);
        return index >= 0 ? index : undefined;
      },
    },
  ],
};

/** Device settings that mirror a Daikin setting and write it when the user changes them. */
export interface SettingBinding {
  setting: string;
  field: DomainField;
  command: CommandKind;
  toSetting: (value: FieldValue) => string | number | boolean | undefined;
  fromSetting: (value: unknown) => number | undefined;
}

export const SETTING_MODELS: Record<DeviceRole, readonly SettingBinding[]> = {
  heatpump: [
    {
      setting: "lwt_offset",
      field: "lwtDeviation",
      command: "lwtDeviation",
      toSetting: (value) => (typeof value === "number" ? value : undefined),
      fromSetting: asNumber,
    },
    {
      setting: "aux_control",
      field: "controlFunction",
      command: "auxControl",
      toSetting: (value) => (typeof value === "number" ? value === 1 : undefined),
      fromSetting: (value) => (typeof value === "boolean" ? Number(value) : undefined),
    },
    {
      setting: "quiet_mode",
      field: "quietMode",
      command: "quietMode",
      toSetting: (value) => (typeof value === "number" ? QUIET_MODES[value] : undefined),
      fromSetting: (value) => {
        const index = QUIET_MODES.indexOf(value as (typeof QUIET_MODES)[number]);
        return index >= 0 ? index : undefined;
      },
    },
    {
      setting: "gas_price",
      field: "gasPrice",
      command: "gasPrice",
      toSetting: (value) => (typeof value === "number" ? value : undefined),
      fromSetting: (value) => (typeof value === "number" && value > 0 ? value : undefined),
    },
  ],
  thermostat: [],
};

export function bindingsFor(role: DeviceRole, field: DomainField): CapabilityBinding[] {
  return CAPABILITY_MODELS[role].filter((b) => b.field === field || b.combines?.includes(field));
}

export function capabilityValue(binding: CapabilityBinding, value: FieldValue, fields: FieldSamples = {}): unknown {
  if (binding.derive) return binding.derive(fields);
  return binding.toCapability ? binding.toCapability(value) : value;
}

/** A writable capability appears only once the Daikin is configured so that the command applies; it is never removed again. */
export function shouldAddCapability(binding: CapabilityBinding, snapshot: InstallationSnapshot | undefined): boolean {
  if (!binding.command) {
    const sample = snapshot?.fields[binding.field];
    return !sample || capabilityValue(binding, sample.value, snapshot.fields) !== null;
  }
  return !!snapshot && availabilityOf(COMMANDS[binding.command], snapshot) === undefined;
}

export type TriggerId = "compressor_started" | "compressor_stopped" | "gasboiler_started" | "gasboiler_stopped";

/** A live change of one error byte after a live value; the joined code before and after, for the trigger tokens. */
export function errorCodeChange(change: FieldChange, fields: FieldSamples): { previous: string; current: string } | undefined {
  if (!change.transition || !(ERROR_FIELDS as readonly DomainField[]).includes(change.field) || !change.previous) return undefined;
  const current = errorCodeOf(fields);
  const previous = errorCodeOf({ ...fields, [change.field]: change.previous });
  if (current === undefined || previous === undefined || current === previous) return undefined;
  return { previous, current };
}

const TRANSITION_TRIGGERS: Partial<Record<DomainField, { on: TriggerId; off: TriggerId }>> = {
  compressorActive: { on: "compressor_started", off: "compressor_stopped" },
  gasBoilerActive: { on: "gasboiler_started", off: "gasboiler_stopped" },
};

export function triggerFor(change: FieldChange): TriggerId | undefined {
  if (!change.transition || typeof change.current.value !== "boolean") return undefined;
  const triggers = TRANSITION_TRIGGERS[change.field];
  if (!triggers) return undefined;
  return change.current.value ? triggers.on : triggers.off;
}

export type Availability =
  | { available: true; warning: "conflict" | undefined }
  | { available: false; reason: "transport" | "bridge_offline" | "waiting" };

export function availabilityFor(transportLink: Link, snapshot: InstallationSnapshot | undefined): Availability {
  if (transportLink !== "online") return { available: false, reason: "transport" };
  if (!snapshot) return { available: false, reason: "waiting" };
  if (snapshot.link === "offline") return { available: false, reason: "bridge_offline" };
  if (Object.keys(snapshot.fields).length === 0) return { available: false, reason: "waiting" };
  return { available: true, warning: snapshot.conflict ? "conflict" : undefined };
}

export function sameAvailability(a: Availability | undefined, b: Availability): boolean {
  if (!a || a.available !== b.available) return false;
  return a.available ? a.warning === (b as typeof a).warning : a.reason === (b as typeof a).reason;
}

/** A condition on a value that isn't known must fail loudly, so an inverted Flow condition can't pass on missing data. */
export function knownBoolean(snapshot: InstallationSnapshot | undefined, field: DomainField): boolean | undefined {
  const sample = snapshot?.fields[field];
  if (!sample || typeof sample.value !== "boolean") return undefined;
  if (snapshot?.link === "offline") return undefined;
  return sample.value;
}
