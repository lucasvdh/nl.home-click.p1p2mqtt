import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { E_SERIES_MAPPING, fieldFor, refId } from "../../../lib/protocol/e-series";
import { DOMAIN_FIELDS } from "../../../lib/protocol/types";

describe("E-series mapping", () => {
  it("maps every domain field exactly once", () => {
    for (const field of DOMAIN_FIELDS) {
      assert.equal(E_SERIES_MAPPING.filter((m) => m.field === field).length, 1, field);
    }
  });

  it("never maps one wire key to two fields", () => {
    const ids = E_SERIES_MAPPING.flatMap((m) => m.refs.map(refId));
    assert.equal(new Set(ids).size, ids.length);
  });

  it("records the basis of every mapping", () => {
    for (const m of E_SERIES_MAPPING) assert.ok(m.basis.length > 0, m.field);
  });

  it("maps the handoff example keys", () => {
    assert.equal(fieldFor({ category: "C", source: "1", key: "Starts_Compressor" })?.field, "startsCompressor");
    assert.equal(fieldFor({ category: "A", source: "9", key: "ESP_Uptime" })?.field, "espUptime");
    assert.equal(fieldFor({ category: "T", source: "1", key: "Temperature_HP2Gas_Water" })?.field, "waterAfterHeatPump");
  });

  it("keeps the water temperature after the heat pump apart from the supply temperature", () => {
    assert.equal(fieldFor({ category: "T", source: "1", key: "Temperature_R1T_HP2Gas_Water" })?.field, "waterAfterHeatPump");
    assert.equal(fieldFor({ category: "T", source: "1", key: "Temperature_R2T_Leaving_Water" })?.field, "waterSupply");
    assert.equal(fieldFor({ category: "T", source: "1", key: "Temperature_R1T_Leaving_Water" }), undefined);
  });

  it("matches category and source, not only the key", () => {
    assert.equal(fieldFor({ category: "S", source: "0", key: "Compressor" }), undefined);
    assert.equal(fieldFor({ category: "T", source: "1", key: "Compressor" }), undefined);
    assert.equal(fieldFor({ category: "S", source: "1", key: "Compressor" })?.kind, "boolean");
  });

  it("maps the extra measurements to their firmware category and source", () => {
    const expected: [string, string, string, string][] = [
      ["M", "1", "Water_Pressure", "waterPressure"],
      ["M", "1", "Flow", "waterFlow"],
      ["M", "1", "ErrorCode1", "errorCode1"],
      ["M", "1", "ErrorCode2", "errorCode2"],
      ["M", "1", "ErrorSubCode", "errorSubCode"],
      ["S", "1", "BUH", "backupHeaterActive"],
      ["S", "1", "BUH_2", "backupHeater2Active"],
      ["S", "1", "Circulation_Pump", "circulationPumpActive"],
      ["S", "1", "Valve_DHW_Tank", "dhwValveActive"],
      ["S", "1", "Climate_Heating", "climateHeatingActive"],
      ["C", "9", "Production_Heatpump", "heatOutputHeatPump"],
      ["C", "9", "Production_Gasboiler", "heatOutputGasBoiler"],
      ["C", "9", "Consumption_Heatpump", "heatPumpPowerConsumption"],
      ["C", "9", "Gas_Consumed", "gasBoilerEnergyConsumed"],
      ["C", "9", "COP_Lifetime", "copLifetime"],
    ];
    for (const [category, source, key, field] of expected) assert.equal(fieldFor({ category, source, key })?.field, field, key);
  });

  it("reads error codes as text and keeps the heating request apart from the heating mode", () => {
    assert.equal(fieldFor({ category: "M", source: "1", key: "ErrorCode1" })?.kind, "text");
    assert.equal(fieldFor({ category: "S", source: "0", key: "Climate_Heating_Request" })?.field, "spaceHeatingActive");
    assert.equal(fieldFor({ category: "S", source: "0", key: "Climate_Heating" }), undefined);
  });
});
