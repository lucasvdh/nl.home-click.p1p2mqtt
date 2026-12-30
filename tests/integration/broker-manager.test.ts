import assert from "node:assert/strict";
import { createServer } from "node:net";
import { afterEach, describe, it } from "node:test";

import Aedes from "aedes";

import { BridgeRegistry } from "../../lib/bridge/registry";
import type { RouteEvent } from "../../lib/bridge/types";
import type { BrokerConfig } from "../../lib/broker-config";
import { BrokerInputError, BrokerManager } from "../../lib/broker-manager";
import { BrokerError, NotConnectedError } from "../../lib/errors";
import type { Route } from "../../lib/mqtt/transport";
import { NODE_TIMERS } from "../../lib/timer-host";
import { connectClient, waitFor } from "../helpers/mqtt-client";

const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const LOGIN = { username: "P1P2", password: "P1P2" };
const OUTSIDE = "P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside";

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function otherBroker(port = 0): Promise<number> {
  const aedes = new Aedes();
  aedes.authenticate = (_client, username, password, done) => done(null, username === LOGIN.username && password?.toString() === LOGIN.password);
  const server = createServer(aedes.handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", resolve);
  });
  cleanups.push(async () => {
    await new Promise<void>((resolve) => aedes.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return (server.address() as { port: number }).port;
}

async function startManager(over: Partial<BrokerConfig> = {}) {
  const saved: BrokerConfig[] = [];
  const registry = new BridgeRegistry({ clock: Date.now });
  const options = { registry, save: (c: BrokerConfig) => void saved.push(c), clock: Date.now, timers: NODE_TIMERS, log: () => undefined };
  const manager = new BrokerManager(options, { mode: "embedded", port: 0, credentials: LOGIN, ...over });
  await manager.start();
  cleanups.push(() => manager.stop());
  return { manager, registry, saved };
}

async function bridge(port: number) {
  const client = await connectClient(port, { ...LOGIN, clientId: "P1P2MQTT_bridge0" });
  cleanups.push(() => void client.end(true));
  await client.publishAsync("P1P2/L/P1P2MQTT/bridge0", "online", { qos: 1, retain: true });
  return client;
}

const external = (port: number, over = {}) => ({ mode: "external" as const, input: { host: "127.0.0.1", port, ...LOGIN, ...over } });

describe("broker manager", () => {
  it("frees the port when turned off, so another broker on this Homey can use it", async () => {
    const { manager, registry, saved } = await startManager();
    const port = manager.embedded?.boundPort() ?? 0;
    await manager.switchTo({ mode: "off" });

    assert.equal(await otherBroker(port), port);
    assert.notEqual(registry.link, "online");
    assert.equal(saved.at(-1)?.mode, "off");
    assert.deepEqual(saved.at(-1)?.credentials, LOGIN);
    await assert.rejects(manager.sendCommand(ROUTE, new Uint8Array()), NotConnectedError);
  });

  it("stays off after a restart", async () => {
    const { manager } = await startManager({ mode: "off" });
    assert.equal(manager.embedded, undefined);
    assert.equal(manager.external, undefined);
    assert.equal(manager.error, undefined);
  });

  it("keeps feeding the same installation after moving from Homey's broker, via off, to another one and back", async () => {
    const { manager, registry } = await startManager();
    const events: RouteEvent[] = [];
    registry.subscribe(ROUTE, (e) => events.push(e));
    const outside = () => registry.snapshot(ROUTE)?.fields.outsideTemperature;

    await (await bridge(manager.embedded?.boundPort() ?? 0)).publishAsync(OUTSIDE, "5.0", { qos: 1 });
    await waitFor(() => outside()?.value === 5);

    await manager.switchTo({ mode: "off" });
    assert.equal(registry.snapshot(ROUTE)?.link, "offline");

    const port = await otherBroker();
    await manager.switchTo(external(port));
    await (await bridge(port)).publishAsync(OUTSIDE, "6.0", { qos: 1 });
    await waitFor(() => outside()?.value === 6);
    assert.equal(outside()?.quality, "live");

    await manager.switchTo({ mode: "embedded" });
    await (await bridge(manager.embedded?.boundPort() ?? 0)).publishAsync(OUTSIDE, "7.0", { qos: 1 });
    await waitFor(() => outside()?.value === 7);

    assert.equal(registry.listenerCount(), 1);
    assert.ok(events.every((e) => e.type !== "field" || !e.change.transition), "a value from another broker must not look like a change");
  });

  it("keeps the running broker when the new one can't be used", async () => {
    const { manager, saved } = await startManager();
    const port = await otherBroker();
    await assert.rejects(manager.switchTo(external(port, { password: "wrong" })), (e: unknown) => e instanceof BrokerError && e.code === "auth_failed");
    await assert.rejects(manager.switchTo(external(port, { host: "mqtt://x" })), (e: unknown) => e instanceof BrokerInputError && e.field === "host");
    assert.equal(manager.embedded?.listening, true);
    assert.equal(manager.config.mode, "embedded");
    assert.equal(saved.length, 0);
  });

  it("stays off when Homey's port turns out to be taken", async () => {
    const port = await otherBroker();
    const { manager, saved } = await startManager({ mode: "off", port });
    await assert.rejects(manager.switchTo({ mode: "embedded" }), (e: unknown) => e instanceof BrokerError && e.code === "port_in_use");
    assert.equal(manager.config.mode, "off");
    assert.equal(saved.length, 0);
  });

  it("forgets the password of the other broker when leaving it", async () => {
    const { manager, saved } = await startManager({ mode: "off" });
    const port = await otherBroker();
    await manager.switchTo(external(port));
    await manager.switchTo({ mode: "off" });
    assert.equal(saved.at(-1)?.external?.host, "127.0.0.1");
    assert.equal(saved.at(-1)?.external?.password, undefined);
  });
});
