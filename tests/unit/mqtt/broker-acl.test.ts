import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { canPublish, canSubscribe } from "../../../lib/mqtt/broker-acl";

describe("broker ACL: publish", () => {
  const cases: Array<[string, boolean]> = [
    ["P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", true],
    ["P1P2/S/P1P2MQTT/bridge0", true],
    ["P1P2/R/P1P2MQTT/bridge0", true],
    ["P1P2/L/P1P2MQTT/bridge0", true],
    ["P1P2/Z/P1P2MQTT/bridge0", true],
    ["P1P2/M/P1P2MQTT/bridge0/A", true],
    ["homeassistant/sensor/bridge0/x/config", true],
    ["P1P2/W", false],
    ["P1P2/W/P1P2MQTT/bridge0", false],
    ["P1P2/W/Other/bridge1", false],
    ["P1P2/P/meter/U/9/Electricity_Power", false],
    ["$SYS/broker/clients", false],
    ["P1P2/P/+/bridge0/T/1/x", false],
    ["P1P2/X/P1P2MQTT/bridge0", false],
    ["P1P2/P", false],
    ["other/topic", false],
    ["homeassistant", false],
    ["", false],
  ];
  for (const [topic, allowed] of cases) {
    it(`${allowed ? "allows" : "denies"} "${topic}"`, () => {
      assert.equal(canPublish("bridge", topic).allowed, allowed);
    });
  }

  it("gives a reason when it denies", () => {
    assert.match(canPublish("bridge", "P1P2/W").reason ?? "", /command/);
  });
});

describe("broker ACL: subscribe", () => {
  const cases: Array<[string, boolean]> = [
    ["P1P2/W", true],
    ["P1P2/W/P1P2MQTT/bridge0", true],
    ["homeassistant/status", true],
    ["P1P2/P/meter/U/9/Electricity_Power", true],
    ["P1P2/M/P1P2MQTT/bridge0/#", true],
    ["P1P2/M/P1P2MQTT/bridge0/A", true],
    ["P1P2/P/#", true],
    ["homeassistant/sensor/#", true],
    ["#", false],
    ["+/W/P1P2MQTT/bridge0", false],
    ["P1P2/#", false],
    ["P1P2/W/#", false],
    ["P1P2/W/+/+", false],
    ["P1P2/W/+/bridge0", false],
    ["P1P2/W/P1P2MQTT/#", false],
    ["P1P2/M/#", false],
    ["P1P2/M/+/bridge0/A", false],
    ["P1P2/P/meter/#", false],
    ["homeassistant/#", false],
    ["$SYS/#", false],
    ["other/#", false],
  ];
  for (const [filter, allowed] of cases) {
    it(`${allowed ? "allows" : "denies"} "${filter}"`, () => {
      assert.equal(canSubscribe("bridge", filter).allowed, allowed);
    });
  }
});
