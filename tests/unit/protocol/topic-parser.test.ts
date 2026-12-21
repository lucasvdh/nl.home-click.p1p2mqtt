import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_PAYLOAD_BYTES, parseMessage } from "../../../lib/protocol/topic-parser";

const bytes = (text: string) => new TextEncoder().encode(text);
const route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };

describe("parseMessage", () => {
  it("parses a parameter topic into route and ref", () => {
    assert.deepEqual(parseMessage("P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", bytes("7.5")), {
      kind: "parameter",
      route,
      ref: { category: "T", source: "1", key: "Temperature_Outside" },
      text: "7.5",
    });
  });

  it("supports custom device and bridge names", () => {
    const parsed = parseMessage("P1P2/P/Garage/br1/S/1/Compressor", bytes("1"));
    assert.equal(parsed.kind, "parameter");
    if (parsed.kind === "parameter") assert.deepEqual(parsed.route, { deviceName: "Garage", bridgeName: "br1" });
  });

  it("keeps an empty retained payload as an empty text", () => {
    const parsed = parseMessage("P1P2/P/P1P2MQTT/bridge0/S/1/Compressor", bytes(""));
    assert.equal(parsed.kind === "parameter" && parsed.text, "");
  });

  it("parses status with and without a suffix", () => {
    assert.deepEqual(parseMessage("P1P2/S/P1P2MQTT/bridge0", bytes("* hello")), {
      kind: "status",
      route,
      key: undefined,
      text: "* hello",
    });
    const withKey = parseMessage("P1P2/S/P1P2MQTT/bridge0/error", bytes("x"));
    assert.equal(withKey.kind === "status" && withKey.key, "error");
  });

  it("parses availability strictly", () => {
    const cases: Array<[string, boolean | undefined]> = [["online", true], ["offline", false], ["ONLINE", true], ["1", undefined], ["", undefined]];
    for (const [payload, online] of cases) {
      const parsed = parseMessage("P1P2/L/P1P2MQTT/bridge0", bytes(payload));
      assert.equal(parsed.kind, "availability");
      if (parsed.kind === "availability") assert.equal(parsed.online, online, payload);
    }
  });

  it("parses the address channel", () => {
    assert.deepEqual(parseMessage("P1P2/Z/P1P2MQTT/bridge0", bytes("192.0.2.10")), { kind: "address", route, text: "192.0.2.10" });
  });

  const ignoredCases: Array<[string, string, string | Uint8Array]> = [
    ["meter input", "P1P2/P/meter/U/9/Electricity_Power", "850"],
    ["meter input with odd length", "P1P2/P/meter/x", "1"],
    ["raw packets", "P1P2/R/P1P2MQTT/bridge0", "R 4000"],
    ["state blocks", "P1P2/M/P1P2MQTT/bridge0/A", "x"],
    ["general command channel", "P1P2/W", "D0"],
    ["addressed command channel", "P1P2/W/P1P2MQTT/bridge0", "D0"],
    ["unknown channel", "P1P2/Q/P1P2MQTT/bridge0", "x"],
    ["wrong prefix", "P1P3/P/P1P2MQTT/bridge0/T/1/X", "1"],
    ["other topic", "zigbee2mqtt/lamp", "{}"],
    ["wildcard +", "P1P2/P/+/bridge0/T/1/X", "1"],
    ["wildcard #", "P1P2/P/P1P2MQTT/#", "1"],
    ["too few segments", "P1P2/P/P1P2MQTT/bridge0/T/1", "1"],
    ["too many segments", "P1P2/P/P1P2MQTT/bridge0/T/1/X/Y", "1"],
    ["empty segment", "P1P2/P//bridge0/T/1/X", "1"],
    ["lowercase category", "P1P2/P/P1P2MQTT/bridge0/t/1/X", "1"],
    ["two-letter source", "P1P2/P/P1P2MQTT/bridge0/T/12/X", "1"],
    ["overlong device name", `P1P2/P/${"d".repeat(33)}/bridge0/T/1/X`, "1"],
    ["overlong key", `P1P2/P/P1P2MQTT/bridge0/T/1/${"k".repeat(65)}`, "1"],
    ["status with extra segments", "P1P2/S/P1P2MQTT/bridge0/a/b", "1"],
    ["availability without bridge", "P1P2/L/P1P2MQTT", "online"],
  ];
  for (const [name, topic, payload] of ignoredCases) {
    it(`ignores ${name}`, () => {
      const parsed = parseMessage(topic, typeof payload === "string" ? bytes(payload) : payload);
      assert.equal(parsed.kind, "ignored");
    });
  }

  it("names the reason for meter, raw, state blocks and commands", () => {
    const reason = (topic: string) => {
      const parsed = parseMessage(topic, bytes("1"));
      return parsed.kind === "ignored" ? parsed.reason : parsed.kind;
    };
    assert.equal(reason("P1P2/P/meter/U/9/Electricity_Power"), "meter_input");
    assert.equal(reason("P1P2/R/P1P2MQTT/bridge0"), "raw_packets");
    assert.equal(reason("P1P2/M/P1P2MQTT/bridge0/A"), "state_blocks");
    assert.equal(reason("P1P2/W/P1P2MQTT/bridge0"), "command_channel");
    assert.equal(reason("other/topic"), "not_p1p2");
  });

  it("rejects an oversize payload", () => {
    const parsed = parseMessage("P1P2/S/P1P2MQTT/bridge0", new Uint8Array(MAX_PAYLOAD_BYTES + 1).fill(65));
    assert.deepEqual(parsed, { kind: "ignored", reason: "payload_too_large" });
  });

  it("rejects invalid UTF-8", () => {
    const parsed = parseMessage("P1P2/P/P1P2MQTT/bridge0/T/1/X", new Uint8Array([0x32, 0xff, 0xfe]));
    assert.deepEqual(parsed, { kind: "ignored", reason: "invalid_utf8" });
  });

  it("does not mistake a payload that spells an ignore reason for a decode failure", () => {
    const parsed = parseMessage("P1P2/S/P1P2MQTT/bridge0", bytes("invalid_utf8"));
    assert.equal(parsed.kind, "status");
  });
});

describe("parseMessage: Home Assistant discovery", () => {
  const topic = "homeassistant/sensor/bridge0/P1P2MQTT_bridge0_T1_Temperature_Outside_1/config";

  it("accepts a config whose state topic belongs to a bridge", () => {
    const config = { name: "Outside", stat_t: "P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", unit_of_meas: "°C", dev_cla: "temperature" };
    const parsed = parseMessage(topic, bytes(JSON.stringify(config)));
    assert.equal(parsed.kind, "discovery");
    if (parsed.kind !== "discovery") return;
    assert.deepEqual(parsed.route, route);
    assert.equal(parsed.component, "sensor");
    assert.equal(parsed.objectId, "P1P2MQTT_bridge0_T1_Temperature_Outside_1");
    assert.deepEqual(parsed.config, {
      name: "Outside",
      stateTopic: "P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside",
      unit: "°C",
      deviceClass: "temperature",
    });
  });

  it("expands the ~ base topic abbreviation", () => {
    const config = { "~": "P1P2/P/P1P2MQTT/bridge0", state_topic: "~/S/1/Compressor" };
    const parsed = parseMessage(topic, bytes(JSON.stringify(config)));
    assert.equal(parsed.kind === "discovery" && parsed.config?.stateTopic, "P1P2/P/P1P2MQTT/bridge0/S/1/Compressor");
  });

  it("ignores configs of other integrations, meter topics and broken JSON", () => {
    const payloads = [
      JSON.stringify({ stat_t: "zigbee2mqtt/lamp" }),
      JSON.stringify({ stat_t: "P1P2/P/meter/U/9/Electricity_Power" }),
      JSON.stringify({ name: "no state topic" }),
      "{not json",
      "[]",
    ];
    for (const payload of payloads) {
      assert.deepEqual(parseMessage(topic, bytes(payload)), { kind: "ignored", reason: "not_bridge_discovery" }, payload);
    }
  });

  it("ignores a deleted config, which cannot be attributed to a bridge", () => {
    assert.deepEqual(parseMessage(topic, bytes("")), { kind: "ignored", reason: "not_bridge_discovery" });
  });

  it("ignores discovery topics that are not config topics", () => {
    assert.equal(parseMessage("homeassistant/status", bytes("online")).kind, "ignored");
    assert.equal(parseMessage("homeassistant/sensor/bridge0/x/state", bytes("1")).kind, "ignored");
  });

  it("never interprets templates", () => {
    const config = { stat_t: "P1P2/P/P1P2MQTT/bridge0/T/1/X", val_tpl: "{{ value | int }}", cmd_t: "P1P2/W", cmd_tpl: "{{'E36'}}" };
    const parsed = parseMessage(topic, bytes(JSON.stringify(config)));
    assert.equal(parsed.kind, "discovery");
    if (parsed.kind === "discovery") assert.deepEqual(Object.keys(parsed.config ?? {}), ["stateTopic"]);
  });
});
