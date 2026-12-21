import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type { MqttClient } from "mqtt";

import { triggerFor } from "../../lib/bridge/device-model";
import { BridgeRegistry } from "../../lib/bridge/registry";
import type { RouteEvent } from "../../lib/bridge/types";
import { EmbeddedBroker } from "../../lib/mqtt/embedded-broker";
import type { Route } from "../../lib/mqtt/transport";
import { playScenario } from "../../simulator/player";
import { loadScenario } from "../../simulator/scenario";
import { connectClient, sleep, waitFor } from "../helpers/mqtt-client";

const CREDENTIALS = { username: "homey-chain1", password: "chain-test-password-0001" };
const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const SECOND: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge1" };
const HYBRID = loadScenario(join(__dirname, "..", "..", "..", "tests", "fixtures", "synthetic", "hybrid-startup.jsonl"));

const brokers: EmbeddedBroker[] = [];
const clients: MqttClient[] = [];

async function startChain(port = 0, registry = new BridgeRegistry({ clock: Date.now })) {
  const broker = new EmbeddedBroker({ port, host: "127.0.0.1", credentials: CREDENTIALS, clock: Date.now, closeTimeoutMs: 500 });
  brokers.push(broker);
  registry.attach(broker);
  await broker.start();
  return { broker, registry, port: broker.boundPort() ?? 0 };
}

async function bridge(port: number, route: Route, options: { reconnectPeriod?: number } = {}) {
  const client = await connectClient(port, {
    ...CREDENTIALS,
    clientId: `${route.deviceName}_${route.bridgeName}`,
    will: { topic: `P1P2/L/${route.deviceName}/${route.bridgeName}`, payload: Buffer.from("offline"), qos: 1, retain: true },
    ...options,
  });
  clients.push(client);
  await client.subscribeAsync([`P1P2/W/${route.deviceName}/${route.bridgeName}`, "P1P2/W"], { qos: 1 });
  return client;
}

function triggersOf(registry: BridgeRegistry, route: Route): string[] {
  const fired: string[] = [];
  registry.subscribe(route, (e: RouteEvent) => {
    if (e.type !== "field") return;
    const trigger = triggerFor(e.change);
    if (trigger) fired.push(trigger);
  });
  return fired;
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.end(true);
  for (const b of brokers.splice(0)) await b.stop();
});

describe("chain: simulator → embedded broker → registry", () => {
  it("turns the hybrid scenario into one recognized installation with exactly one compressor start", async () => {
    const { registry, port } = await startChain();
    const fired = triggersOf(registry, ROUTE);
    const client = await bridge(port, ROUTE);
    await playScenario(client, HYBRID, { speed: 2000 }).done;
    await waitFor(() => registry.snapshot(ROUTE)?.fields.waterAfterHeatPump?.value === 32.75, 3000, "last scenario message");

    const candidates = registry.candidates();
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].recognized, true);
    assert.equal(candidates[0].conflict, false);
    const fields = registry.snapshot(ROUTE)?.fields;
    assert.equal(fields?.outsideTemperature?.value, 7.5);
    assert.equal(fields?.waterAfterHeatPump?.value, 32.75);
    assert.equal(fields?.waterSupply?.value, 33);
    assert.equal(fields?.waterReturn?.value, 27);
    assert.equal(fields?.compressorActive?.value, true);
    assert.equal(fields?.gasBoilerActive?.value, false);
    assert.equal(fields?.dhwDemand?.value, false);
    assert.deepEqual(fired, ["compressor_started"]);
  });

  it("treats the first values after a reconnect as a baseline, so no stop fires across sessions", async () => {
    const { registry, port } = await startChain();
    const fired = triggersOf(registry, ROUTE);
    const first = await bridge(port, ROUTE);
    await playScenario(first, HYBRID, { speed: 2000 }).done;
    await waitFor(() => fired.length === 1, 3000, "first start");
    first.end(true);
    await waitFor(() => registry.snapshot(ROUTE)?.link === "offline", 3000, "bridge offline");

    const second = await bridge(port, ROUTE);
    await playScenario(second, HYBRID, { speed: 2000 }).done;
    await waitFor(() => registry.snapshot(ROUTE)?.fields.startsCompressor?.value === 20714, 3000, "replayed counter");
    await sleep(50);
    assert.equal(registry.snapshot(ROUTE)?.session, 2);
    assert.equal(registry.candidates().length, 1);
    assert.deepEqual(fired, ["compressor_started", "compressor_started"]);
  });

  it("keeps two bridges with the same keys apart and sends a command only to the chosen one", async () => {
    const { registry, broker, port } = await startChain();
    const firedA = triggersOf(registry, ROUTE);
    const firedB = triggersOf(registry, SECOND);
    const a = await bridge(port, ROUTE);
    const b = await bridge(port, SECOND);
    const received: Record<string, string[]> = { a: [], b: [] };
    a.on("message", (topic) => received.a.push(topic));
    b.on("message", (topic) => received.b.push(topic));

    await playScenario(a, HYBRID, { speed: 2000 }).done;
    await b.publishAsync("P1P2/P/P1P2MQTT/bridge1/T/1/Temperature_Outside", "-2.0", { retain: true });
    await waitFor(() => registry.snapshot(SECOND)?.fields.outsideTemperature?.value === -2, 3000, "second bridge");
    assert.equal(registry.snapshot(ROUTE)?.fields.outsideTemperature?.value, 7.5);
    assert.deepEqual(firedA, ["compressor_started"]);
    assert.deepEqual(firedB, []);

    await broker.sendCommand(SECOND, new TextEncoder().encode("V"));
    await waitFor(() => received.b.length === 1, 3000, "command at bridge1");
    await sleep(50);
    assert.deepEqual(received.b, ["P1P2/W/P1P2MQTT/bridge1"]);
    assert.deepEqual(received.a, []);
  });

  it("survives an app restart on the same port without a new candidate or a fictitious start", async () => {
    const first = await startChain();
    const port = first.port;
    const client = await bridge(port, ROUTE, { reconnectPeriod: 100 });
    await playScenario(client, HYBRID, { speed: 2000 }).done;
    const reconnected = new Promise<void>((resolve) => client.once("connect", () => resolve()));
    await first.broker.stop();
    brokers.splice(brokers.indexOf(first.broker), 1);
    first.registry.dispose();

    const restarted = await startChain(port);
    const fired = triggersOf(restarted.registry, ROUTE);
    await reconnected;
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/S/1/Compressor", "1", { retain: true });
    await waitFor(() => restarted.registry.snapshot(ROUTE)?.fields.compressorActive !== undefined, 3000, "value after restart");
    assert.equal(restarted.registry.candidates().length, 1);
    assert.deepEqual(fired, []);
  });
});
