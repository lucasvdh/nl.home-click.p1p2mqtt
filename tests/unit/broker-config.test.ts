import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadOrCreateBrokerConfig, parseExternalInput } from "../../lib/broker-config";

const CREDS = { username: "homey-abc123", password: "p".repeat(24) };

describe("loadOrCreateBrokerConfig", () => {
  it("creates credentials once and stores them", () => {
    const saved: unknown[] = [];
    const config = loadOrCreateBrokerConfig(undefined, (c) => saved.push(c), () => CREDS);
    assert.equal(config.port, 1883);
    assert.deepEqual(config.credentials, CREDS);
    assert.equal(saved.length, 1);
  });

  it("starts with the login the bridge's portal fills in by default, so only the server address has to be typed", () => {
    const config = loadOrCreateBrokerConfig(undefined, () => undefined);
    assert.deepEqual(config.credentials, { username: "P1P2", password: "P1P2" });
  });

  it("keeps the generated login of an existing installation", () => {
    const stored = { mode: "embedded", port: 1883, credentials: CREDS };
    assert.deepEqual(loadOrCreateBrokerConfig(stored, () => assert.fail("must not save")).credentials, CREDS);
  });

  it("reuses stored credentials after a restart", () => {
    const stored = { mode: "embedded", port: 1884, credentials: CREDS };
    let saves = 0;
    const config = loadOrCreateBrokerConfig(stored, () => saves++, () => ({ username: "other", password: "x".repeat(24) }));
    assert.deepEqual(config, stored);
    assert.equal(saves, 0);
  });

  it("replaces a corrupt config", () => {
    const config = loadOrCreateBrokerConfig({ mode: "embedded", port: 99999, credentials: CREDS }, () => undefined, () => CREDS);
    assert.equal(config.port, 1883);
  });
});

describe("external broker settings", () => {
  const EXTERNAL = { host: "mqtt.local", port: 1883, username: "homey", password: "secret", tls: false, clientId: "homey-p1p2mqtt-1a2b3c4d" };

  it("keeps the external settings and the embedded credentials side by side", () => {
    const stored = { mode: "external", port: 1883, credentials: CREDS, external: EXTERNAL };
    assert.deepEqual(loadOrCreateBrokerConfig(stored, () => undefined), stored);
  });

  it("remembers that MQTT is off, with the login for when it is turned on again", () => {
    const stored = { mode: "off", port: 1883, credentials: CREDS };
    assert.deepEqual(loadOrCreateBrokerConfig(stored, () => assert.fail("must not save")), stored);
  });

  it("falls back to the embedded broker when the external settings are damaged", () => {
    const stored = { mode: "external", port: 1883, credentials: CREDS, external: { ...EXTERNAL, port: "x" } };
    const config = loadOrCreateBrokerConfig(stored, () => undefined);
    assert.equal(config.mode, "embedded");
    assert.deepEqual(config.credentials, CREDS);
  });

  it("accepts a host name or IP with a port given as text, and empty credentials", () => {
    const parsed = parseExternalInput({ host: " 192.168.1.10 ", port: "8883", username: "", tls: true }, "id");
    assert.deepEqual(parsed, { ok: true, value: { host: "192.168.1.10", port: 8883, username: undefined, password: undefined, tls: true, clientId: "id" } });
  });

  it("refuses a URL, a path or a bad port", () => {
    assert.deepEqual(parseExternalInput({ host: "mqtt://broker", port: 1883 }, "id"), { ok: false, error: "host" });
    assert.deepEqual(parseExternalInput({ host: "broker/x", port: 1883 }, "id"), { ok: false, error: "host" });
    assert.deepEqual(parseExternalInput({ host: "broker", port: 0 }, "id"), { ok: false, error: "port" });
    assert.deepEqual(parseExternalInput({ host: "broker", port: 1883, password: "x".repeat(300) }, "id"), { ok: false, error: "password" });
  });
});
