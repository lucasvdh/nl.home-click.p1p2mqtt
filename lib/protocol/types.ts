import type { Route } from "../mqtt/transport";

export interface ParameterRef {
  category: string;
  source: string;
  key: string;
}

export type IgnoreReason =
  | "not_p1p2"
  | "unsupported_channel"
  | "meter_input"
  | "raw_packets"
  | "state_blocks"
  | "command_channel"
  | "invalid_segment"
  | "payload_too_large"
  | "invalid_utf8"
  | "not_bridge_discovery";

export type ParsedMessage =
  | { kind: "parameter"; route: Route; ref: ParameterRef; text: string }
  | { kind: "status"; route: Route; key: string | undefined; text: string }
  | { kind: "address"; route: Route; text: string }
  | { kind: "availability"; route: Route; online: boolean | undefined; text: string }
  | { kind: "discovery"; route: Route; objectId: string; component: string; config: DiscoveryConfig | null }
  | { kind: "ignored"; reason: IgnoreReason };

export interface DiscoveryConfig {
  name?: string;
  stateTopic?: string;
  unit?: string;
  deviceClass?: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
}

export type NormalizedValue =
  | { type: "number"; value: number }
  | { type: "boolean"; value: boolean }
  | { type: "text"; value: string }
  | { type: "cleared" };

export type Normalized = { ok: true; value: NormalizedValue } | { ok: false; reason: string };

/** Domain fields the app understands. Ids are stable: they key the E-series mapping and the device state. */
export const DOMAIN_FIELDS = [
  "roomTemperature",
  "roomSetpoint",
  "outsideTemperature",
  "waterAfterHeatPump",
  "waterSupply",
  "waterReturn",
  "lwtSetpoint",
  "lwtDeviation",
  "compressorActive",
  "gasBoilerActive",
  "defrostActive",
  "dhwDemand",
  "spaceHeatingActive",
  "startsCompressor",
  "startsGasBoiler",
  "espUptime",
  "lwtAbsoluteHeating",
  "lwtSetpointMode",
  "controlFunction",
  "writeBudget",
  "writesRefusedBudget",
  "lwtHeatingMax",
  "lwtHeatingMin",
  "roomControl",
  "roomHeatingMax",
  "roomHeatingMin",
  "heatingOn",
  "presetMode",
  "quietMode",
  "gasPrice",
  "dhwSetpoint",
  "dhwSetpointMax",
  "dhwOn",
  "dhwBoost",
  "dhwTankTemperature",
  "waterPressure",
  "waterFlow",
  "errorCode1",
  "errorCode2",
  "errorSubCode",
  "backupHeaterActive",
  "backupHeater2Active",
  "circulationPumpActive",
  "dhwValveActive",
  "climateHeatingActive",
  "heatOutputHeatPump",
  "heatOutputGasBoiler",
  "heatPumpPowerConsumption",
  "gasBoilerEnergyConsumed",
  "copLifetime",
] as const;

export type DomainField = (typeof DOMAIN_FIELDS)[number];

export type FieldKind = "number" | "boolean" | "text";

export interface FieldMapping {
  field: DomainField;
  kind: FieldKind;
  unit?: "°C" | "K" | "count" | "s" | "bar" | "L/min" | "W" | "kWh";
  /** Wire keys this field is read from, as seen on firmware and fixtures listed in `basis`. */
  refs: ParameterRef[];
  basis: string;
}
