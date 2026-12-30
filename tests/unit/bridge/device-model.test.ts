import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { availabilityFor, bindingsFor, capabilityValue, errorCodeText, knownBoolean, sameAvailability, SETTING_MODELS, shouldAddCapability, triggerFor } from "../../../lib/bridge/device-model";
import type { DomainField } from "../../../lib/protocol/types";

const heatpump = (field: DomainField) => bindingsFor("heatpump", field)[0];
import type { FieldChange, InstallationSnapshot, Sample } from "../../../lib/bridge/types";

const ROUTE = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const sample = (value: boolean | number, quality: Sample<boolean>["quality"] = "live"): Sample<boolean | number> => ({
  value,
  receivedAt: 0,
  session: 1,
  quality,
});
const snapshot = (over: Partial<InstallationSnapshot> = {}): InstallationSnapshot => ({
  route: ROUTE,
  session: 1,
  link: "online",
  lastMessageAt: 0,
  fields: { outsideTemperature: sample(5) },
  conflict: false,
  ...over,
});

describe("triggerFor", () => {
  const change = (field: FieldChange["field"], value: boolean, transition: boolean): FieldChange => ({
    field,
    previous: sample(!value),
    current: sample(value),
    transition,
  });

  it("maps compressor and boiler transitions to start and stop cards", () => {
    assert.equal(triggerFor(change("compressorActive", true, true)), "compressor_started");
    assert.equal(triggerFor(change("compressorActive", false, true)), "compressor_stopped");
    assert.equal(triggerFor(change("gasBoilerActive", true, true)), "gasboiler_started");
    assert.equal(triggerFor(change("gasBoilerActive", false, true)), "gasboiler_stopped");
  });

  it("does not fire on a baseline or on fields without a card", () => {
    assert.equal(triggerFor(change("compressorActive", true, false)), undefined);
    assert.equal(triggerFor(change("defrostActive", true, true)), undefined);
  });
});

describe("availabilityFor", () => {
  it("is unavailable while the broker is not running", () => {
    assert.deepEqual(availabilityFor("offline", snapshot()), { available: false, reason: "transport" });
  });

  it("waits for the first data", () => {
    assert.deepEqual(availabilityFor("online", undefined), { available: false, reason: "waiting" });
    assert.deepEqual(availabilityFor("online", snapshot({ fields: {} })), { available: false, reason: "waiting" });
  });

  it("is unavailable when the bridge is offline", () => {
    assert.deepEqual(availabilityFor("online", snapshot({ link: "offline" })), { available: false, reason: "bridge_offline" });
  });

  it("stays available with a warning on a route conflict", () => {
    assert.deepEqual(availabilityFor("online", snapshot({ conflict: true })), { available: true, warning: "conflict" });
  });

  it("compares availability states", () => {
    assert.equal(sameAvailability(undefined, { available: true, warning: undefined }), false);
    assert.equal(sameAvailability({ available: true, warning: undefined }, { available: true, warning: undefined }), true);
    assert.equal(sameAvailability({ available: false, reason: "waiting" }, { available: false, reason: "transport" }), false);
  });
});

describe("knownBoolean", () => {
  it("returns undefined for missing data, so an inverted condition cannot pass", () => {
    assert.equal(knownBoolean(snapshot(), "dhwDemand"), undefined);
    assert.equal(knownBoolean(undefined, "dhwDemand"), undefined);
  });

  it("returns undefined while the bridge is offline", () => {
    assert.equal(knownBoolean(snapshot({ link: "offline", fields: { dhwDemand: sample(false) } }), "dhwDemand"), undefined);
  });

  it("returns a known value", () => {
    assert.equal(knownBoolean(snapshot({ fields: { dhwDemand: sample(false) } }), "dhwDemand"), false);
  });
});

describe("shouldAddCapability", () => {
  const withMode = (mode: number | undefined) =>
    snapshot({ fields: mode === undefined ? {} : { lwtSetpointMode: sample(mode) } });

  it("adds the curve shift only in weather dependent modes", () => {
    assert.equal(shouldAddCapability(heatpump("lwtDeviation"), withMode(1)), true);
    assert.equal(shouldAddCapability(heatpump("lwtDeviation"), withMode(3)), true);
    assert.equal(shouldAddCapability(heatpump("lwtDeviation"), withMode(0)), false);
  });

  it("adds the absolute supply setpoint only in absolute modes", () => {
    assert.equal(shouldAddCapability(heatpump("lwtAbsoluteHeating"), withMode(0)), true);
    assert.equal(shouldAddCapability(heatpump("lwtAbsoluteHeating"), withMode(1)), false);
  });

  it("waits for the mode before adding a setpoint, but adds sensors at once", () => {
    assert.equal(shouldAddCapability(heatpump("lwtDeviation"), withMode(undefined)), false);
    assert.equal(shouldAddCapability(heatpump("outsideTemperature"), withMode(undefined)), true);
    assert.equal(heatpump("espUptime"), undefined);
  });
});

describe("thermostat and DHW capabilities", () => {
  it("adds hot water controls only once the Daikin reports a DHW setpoint", () => {
    const dhw = heatpump("dhwSetpoint");
    assert.equal(shouldAddCapability(dhw, snapshot()), false);
    assert.equal(shouldAddCapability(dhw, snapshot({ fields: { dhwSetpoint: sample(48) } })), true);
  });

  it("maps heating on/off to thermostat_mode and refuses modes the Daikin cannot take", () => {
    const [mode] = bindingsFor("thermostat", "heatingOn");
    assert.equal(mode.toCapability?.(true), "heat");
    assert.equal(mode.toCapability?.(false), "off");
    assert.equal(mode.fromCapability?.("heat"), 1);
    assert.equal(mode.fromCapability?.("off"), 0);
    assert.equal(mode.fromCapability?.("cool"), undefined);
    assert.equal(mode.fromCapability?.("auto"), undefined);
  });

  it("maps the preset number to its name and back", () => {
    const [preset] = bindingsFor("thermostat", "presetMode");
    assert.equal(preset.toCapability?.(2), "comfort");
    assert.equal(preset.fromCapability?.("eco"), 1);
    assert.equal(preset.fromCapability?.("party"), undefined);
    assert.equal(shouldAddCapability(preset, snapshot({ fields: { roomControl: sample(0) } })), false);
    assert.equal(shouldAddCapability(preset, snapshot({ fields: { roomControl: sample(1) } })), true);
  });
});

describe("hot water tank sensor", () => {
  const tank = heatpump("dhwTankTemperature");
  const withTank = (value: number) => snapshot({ fields: { dhwTankTemperature: sample(value) } });

  it("shows no tank temperature when the tank sensor is not connected (bridge reports -40.8)", () => {
    for (const reading of [-40.7, -40.8]) {
      assert.equal(capabilityValue(tank, reading), null);
      assert.equal(shouldAddCapability(tank, withTank(reading)), false);
    }
  });

  it("shows the temperature of a connected tank sensor", () => {
    for (const reading of [0, 5.5, 48.25]) {
      assert.equal(capabilityValue(tank, reading), reading);
      assert.equal(shouldAddCapability(tank, withTank(reading)), true);
    }
  });

  it("still shows frost outside", () => {
    assert.equal(capabilityValue(heatpump("outsideTemperature"), -21), -21);
  });
});

describe("aux_control setting", () => {
  const binding = SETTING_MODELS.heatpump.find((b) => b.setting === "aux_control")!;

  it("shows the bridge's reported control function", () => {
    assert.equal(binding.toSetting(1), true);
    assert.equal(binding.toSetting(0), false);
    assert.equal(binding.toSetting("1"), undefined);
  });

  it("turns the checkbox into L1 or L0", () => {
    assert.equal(binding.fromSetting(true), 1);
    assert.equal(binding.fromSetting(false), 0);
    assert.equal(binding.fromSetting("true"), undefined);
  });

  it("belongs to the heat pump only", () => {
    assert.equal(binding.command, "auxControl");
    assert.ok(!SETTING_MODELS.thermostat.some((b) => b.setting === "aux_control"));
  });
});

describe("error code text", () => {
  it("shows a word instead of 0x00 0x00 0x00 when there is no error", () => {
    assert.equal(errorCodeText("0x00 0x00 0x00", "None"), "None");
  });

  it("keeps a real or incomplete code as reported", () => {
    assert.equal(errorCodeText("0x02 0x4D 0x2C", "None"), "0x02 0x4D 0x2C");
    assert.equal(errorCodeText("0x00 ? ?", "None"), "0x00 ? ?");
  });
});

describe("lwt_offset setting", () => {
  const binding = SETTING_MODELS.heatpump.find((b) => b.setting === "lwt_offset");

  it("follows the Daikin's curve shift and writes it through the same command", () => {
    assert.equal(binding?.field, "lwtDeviation");
    assert.equal(binding?.command, "lwtDeviation");
    assert.equal(binding?.toSetting(-2), -2);
    assert.equal(binding?.toSetting("x"), undefined);
    assert.equal(binding?.fromSetting(3), 3);
    assert.equal(binding?.fromSetting(null), undefined);
  });
});
