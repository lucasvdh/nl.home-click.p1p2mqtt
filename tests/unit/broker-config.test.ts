import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loadOrCreateBrokerConfig } from "../../lib/broker-config";

const CREDS = { username: "homey-abc123", password: "p".repeat(24) };

describe("loadOrCreateBrokerConfig", () => {
  it("creates credentials once and stores them", () => {
    const saved: unknown[] = [];
    const config = loadOrCreateBrokerConfig(undefined, (c) => saved.push(c), () => CREDS);
    assert.equal(config.port, 1883);
    assert.deepEqual(config.credentials, CREDS);
    assert.equal(saved.length, 1);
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
