import type { FieldMapping, ParameterRef } from "./types";

export const E_SERIES_MAPPING_VERSION = "e-series-2026-12-21";

const SOURCE_BASIS = "P1P2MQTT 56fa520 (bridge v0.9.58rc34) source; synthetic fixture only, no capture yet";
const DOC_BASIS = "P1P2MQTT.md example (older key name); handoff §5 fixture; no capture yet";

function ref(category: string, source: string, key: string): ParameterRef {
  return { category, source, key };
}

// With the firmware's useR1T flag, R1T is published as Temperature_R1T_Leaving_Water and R2T is
// suppressed. That key measures before the boiler, so it is deliberately not mapped to waterSupply.
export const E_SERIES_MAPPING: readonly FieldMapping[] = [
  { field: "roomTemperature", kind: "number", unit: "°C", refs: [ref("T", "1", "Temperature_Room")], basis: SOURCE_BASIS },
  { field: "roomSetpoint", kind: "number", unit: "°C", refs: [ref("S", "0", "Room_Heating_Setpoint")], basis: SOURCE_BASIS },
  { field: "outsideTemperature", kind: "number", unit: "°C", refs: [ref("T", "1", "Temperature_Outside")], basis: SOURCE_BASIS },
  {
    field: "waterAfterHeatPump",
    kind: "number",
    unit: "°C",
    refs: [ref("T", "1", "Temperature_R1T_HP2Gas_Water"), ref("T", "1", "Temperature_HP2Gas_Water")],
    basis: `${SOURCE_BASIS}; Temperature_HP2Gas_Water: ${DOC_BASIS}`,
  },
  { field: "waterSupply", kind: "number", unit: "°C", refs: [ref("T", "1", "Temperature_R2T_Leaving_Water")], basis: SOURCE_BASIS },
  { field: "waterReturn", kind: "number", unit: "°C", refs: [ref("T", "1", "Temperature_R4T_Return_Water")], basis: SOURCE_BASIS },
  { field: "lwtSetpoint", kind: "number", unit: "°C", refs: [ref("S", "1", "LWT_Setpoint")], basis: SOURCE_BASIS },
  { field: "lwtDeviation", kind: "number", unit: "K", refs: [ref("S", "0", "Deviation_Heating")], basis: SOURCE_BASIS },
  { field: "compressorActive", kind: "boolean", refs: [ref("S", "1", "Compressor")], basis: SOURCE_BASIS },
  { field: "gasBoilerActive", kind: "boolean", refs: [ref("S", "1", "Gasboiler_Active")], basis: SOURCE_BASIS },
  { field: "defrostActive", kind: "boolean", refs: [ref("S", "1", "Defrost_Active")], basis: SOURCE_BASIS },
  { field: "dhwDemand", kind: "boolean", refs: [ref("S", "1", "DHW_Demand")], basis: SOURCE_BASIS },
  {
    field: "spaceHeatingActive",
    kind: "boolean",
    refs: [ref("S", "0", "Climate_Heating_Request")],
    basis: `${SOURCE_BASIS}; a heating request from the controller, not proof that heat is delivered`,
  },
  { field: "startsCompressor", kind: "number", unit: "count", refs: [ref("C", "1", "Starts_Compressor")], basis: SOURCE_BASIS },
  { field: "startsGasBoiler", kind: "number", unit: "count", refs: [ref("C", "1", "Starts_Gasboiler")], basis: SOURCE_BASIS },
  { field: "lwtAbsoluteHeating", kind: "number", unit: "°C", refs: [ref("S", "0", "Abs_Heating")], basis: `${SOURCE_BASIS}; setting written with E36 param 0x06` },
  // 0 absolute, 1 weather dependent, 2 absolute + schedule, 3 weather dependent + schedule.
  { field: "lwtSetpointMode", kind: "number", refs: [ref("S", "0", "Program_WD_Abs")], basis: SOURCE_BASIS },
  // 1 when the bridge acts as auxiliary controller (L1) and may write.
  { field: "controlFunction", kind: "number", refs: [ref("A", "8", "Control_Function")], basis: `${SOURCE_BASIS}; HA availability topic of every control entity` },
  { field: "writeBudget", kind: "number", unit: "count", refs: [ref("S", "8", "Write_Budget")], basis: `${SOURCE_BASIS}; P1P2_Pseudo.h packet 0x0F` },
  { field: "writesRefusedBudget", kind: "number", unit: "count", refs: [ref("A", "8", "Writes_Refused_Budget")], basis: `${SOURCE_BASIS}; P1P2_Pseudo.h packet 0x0F` },
  // Installer field settings [9-00] (37..80) and [9-01] (15..37); the source digit depends on the reporting packet.
  { field: "lwtHeatingMax", kind: "number", unit: "°C", refs: [ref("F", "*", "9_00_A31122_Temp_Heating_Main_Max")], basis: `${SOURCE_BASIS}; field setting 0x87` },
  { field: "lwtHeatingMin", kind: "number", unit: "°C", refs: [ref("F", "*", "9_01_A31121_Temp_Heating_Main_Min")], basis: `${SOURCE_BASIS}; field setting 0x88` },
  // 1 when the Daikin is room-thermostat controlled (C-07 RT or RT-ext); assumed 1 until C-07 was seen, which needs L1.
  { field: "roomControl", kind: "number", refs: [ref("C", "9", "RT")], basis: `${SOURCE_BASIS}; HA availability of Room_Heating` },
  { field: "roomHeatingMax", kind: "number", unit: "°C", refs: [ref("F", "*", "3_06_A3212_Temp_Range_Room_Heating_Max")], basis: SOURCE_BASIS },
  { field: "roomHeatingMin", kind: "number", unit: "°C", refs: [ref("F", "*", "3_07_A3211_Temp_Range_Room_Heating_Min")], basis: SOURCE_BASIS },
  { field: "heatingOn", kind: "boolean", refs: [ref("S", "0", "Altherma_On")], basis: SOURCE_BASIS },
  // 0 schedule, 1 eco, 2 comfort.
  { field: "presetMode", kind: "number", refs: [ref("C", "9", "Preset_Mode")], basis: SOURCE_BASIS },
  // 0 auto, 1 always off, 2 on.
  { field: "quietMode", kind: "number", refs: [ref("C", "9", "Quiet_Mode")], basis: SOURCE_BASIS },
  { field: "gasPrice", kind: "number", refs: [ref("S", "0", "Gas")], basis: SOURCE_BASIS },
  { field: "dhwSetpoint", kind: "number", unit: "°C", refs: [ref("S", "0", "DHW_Setpoint")], basis: `${SOURCE_BASIS}; only published when the Daikin has DHW` },
  { field: "dhwSetpointMax", kind: "number", unit: "°C", refs: [ref("F", "*", "6_0E_A45_DHW_Setpoint_Max")], basis: SOURCE_BASIS },
  { field: "dhwOn", kind: "boolean", refs: [ref("S", "1", "DHW")], basis: SOURCE_BASIS },
  { field: "dhwBoost", kind: "boolean", refs: [ref("S", "0", "DHW_Boost")], basis: SOURCE_BASIS },
  { field: "dhwTankTemperature", kind: "number", unit: "°C", refs: [ref("T", "1", "Temperature_R5T_DHW_Tank")], basis: SOURCE_BASIS },
  { field: "waterPressure", kind: "number", unit: "bar", refs: [ref("M", "1", "Water_Pressure")], basis: `${SOURCE_BASIS}; packet 0x13, only reported by a few systems` },
  { field: "waterFlow", kind: "number", unit: "L/min", refs: [ref("M", "1", "Flow")], basis: `${SOURCE_BASIS}; packet 0x13, some systems report 0.0` },
  // Published as hex text ("0x00"); the mapping to Daikin display codes (HJ-11, 89-2) is largely unknown.
  { field: "errorCode1", kind: "text", refs: [ref("M", "1", "ErrorCode1")], basis: `${SOURCE_BASIS}; packet 0x10 byte 12` },
  { field: "errorCode2", kind: "text", refs: [ref("M", "1", "ErrorCode2")], basis: `${SOURCE_BASIS}; packet 0x10 byte 13` },
  { field: "errorSubCode", kind: "text", refs: [ref("M", "1", "ErrorSubCode")], basis: `${SOURCE_BASIS}; packet 0x10 byte 14` },
  { field: "backupHeaterActive", kind: "boolean", refs: [ref("S", "1", "BUH")], basis: `${SOURCE_BASIS}; packet 0x10 byte 18 bit 1` },
  { field: "backupHeater2Active", kind: "boolean", refs: [ref("S", "1", "BUH_2")], basis: `${SOURCE_BASIS}; packet 0x10 byte 18 bit 5` },
  { field: "circulationPumpActive", kind: "boolean", refs: [ref("S", "1", "Circulation_Pump")], basis: `${SOURCE_BASIS}; packet 0x10 byte 18 bit 3` },
  { field: "dhwValveActive", kind: "boolean", refs: [ref("S", "1", "Valve_DHW_Tank")], basis: `${SOURCE_BASIS}; only published when the Daikin has DHW` },
  { field: "climateHeatingActive", kind: "boolean", refs: [ref("S", "1", "Climate_Heating")], basis: `${SOURCE_BASIS}; packet 0x10 byte 2 bit 0, heating mode of the climate` },
  // Bridge estimates from flow and water temperatures; Production_Gasboiler is suppressed with useR1T.
  { field: "heatOutputHeatPump", kind: "number", unit: "W", refs: [ref("C", "9", "Production_Heatpump")], basis: `${SOURCE_BASIS}; pseudo packet 0x0C` },
  { field: "heatOutputGasBoiler", kind: "number", unit: "W", refs: [ref("C", "9", "Production_Gasboiler")], basis: `${SOURCE_BASIS}; pseudo packet 0x0C` },
  // Echo of the external meter input P1P2/P/meter/U/9/Electricity_Power; 0 without that meter.
  { field: "heatPumpPowerConsumption", kind: "number", unit: "W", refs: [ref("C", "9", "Consumption_Heatpump")], basis: `${SOURCE_BASIS}; pseudo packet 0x0C` },
  // Echo of the external BUH/gas meter input (Wh, divided by 1000); 0 without that meter.
  { field: "gasBoilerEnergyConsumed", kind: "number", unit: "kWh", refs: [ref("C", "9", "Gas_Consumed")], basis: `${SOURCE_BASIS}; pseudo packet 0x0C` },
  // From the Daikin kWh counters, so 0 until counters were seen (C2 request or a thermostat that asks for them).
  { field: "copLifetime", kind: "number", refs: [ref("C", "9", "COP_Lifetime")], basis: `${SOURCE_BASIS}; pseudo packet 0x0B` },
  { field: "espUptime", kind: "number", unit: "s", refs: [ref("A", "9", "ESP_Uptime")], basis: `${SOURCE_BASIS}; handoff §5 fixture` },
];

export function refId(r: ParameterRef): string {
  return `${r.category}/${r.source}/${r.key}`;
}

const BY_REF = new Map<string, FieldMapping>(E_SERIES_MAPPING.flatMap((m) => m.refs.map((r) => [refId(r), m] as const)));

export function fieldFor(r: ParameterRef): FieldMapping | undefined {
  return BY_REF.get(refId(r)) ?? BY_REF.get(refId({ ...r, source: "*" }));
}
