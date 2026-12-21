import assert from "node:assert/strict";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import Aedes from "aedes";
import type { MqttClient } from "mqtt";

import { BridgeRegistry } from "../../lib/bridge/registry";
import type { ExternalBrokerSettings } from "../../lib/broker-config";
import { BrokerError, NotConnectedError } from "../../lib/errors";
import { EmbeddedBroker } from "../../lib/mqtt/embedded-broker";
import { ExternalBroker, testExternalBroker } from "../../lib/mqtt/external-broker";
import type { Route } from "../../lib/mqtt/transport";
import { NODE_TIMERS } from "../../lib/timer-host";
import { playScenario } from "../../simulator/player";
import { loadScenario } from "../../simulator/scenario";
import { connectClient, sleep, waitFor } from "../helpers/mqtt-client";

const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const USER = { username: "ha-user", password: "ha-password-0001" };
const HYBRID = loadScenario(join(__dirname, "..", "..", "..", "tests", "fixtures", "synthetic", "hybrid-startup.jsonl"));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A plain broker like Mosquitto or the Home Assistant add-on: password auth, no topic restrictions. */
async function startPlainBroker(port = 0, opts: { refuseSubscribe?: boolean } = {}): Promise<{ port: number; stop: () => Promise<void> }> {
  const aedes = new Aedes();
  if (opts.refuseSubscribe) aedes.authorizeSubscribe = (_client, _sub, done) => done(null, null);
  aedes.authenticate = (_client, username, password, done) =>
    done(null, username === USER.username && password?.toString() === USER.password);
  const server: Server = createServer(aedes.handle);
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  const address = server.address();
  const bound = address && typeof address === "object" ? address.port : 0;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await new Promise<void>((resolve) => aedes.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(stop);
  return { port: bound, stop };
}

function settings(port: number, over: Partial<ExternalBrokerSettings> = {}): ExternalBrokerSettings {
  return { host: "127.0.0.1", port, tls: false, clientId: "homey-p1p2mqtt-test0001", ...USER, ...over };
}

async function startExternal(port: number, over: Partial<ExternalBrokerSettings> = {}) {
  const registry = new BridgeRegistry({ clock: Date.now });
  const transport = new ExternalBroker({
    settings: settings(port, over),
    clock: Date.now,
    timers: NODE_TIMERS,
    connectTimeoutMs: 1_000,
    backoffMinMs: 50,
    backoffMaxMs: 200,
  });
  registry.attach(transport);
  await transport.start();
  cleanups.push(async () => {
    await transport.stop();
    registry.dispose();
  });
  return { registry, transport };
}

async function bridge(port: number): Promise<MqttClient> {
  const client = await connectClient(port, {
    ...USER,
    clientId: "P1P2MQTT_bridge0",
    will: { topic: "P1P2/L/P1P2MQTT/bridge0", payload: Buffer.from("offline"), qos: 1, retain: true },
  });
  cleanups.push(() => void client.end(true));
  await client.subscribeAsync(["P1P2/W", "P1P2/W/P1P2MQTT/bridge0"], { qos: 1 });
  await client.publishAsync("P1P2/L/P1P2MQTT/bridge0", "online", { qos: 1, retain: true });
  return client;
}

describe("external broker (MQTT.js) against a plain broker", () => {
  it("passes the connection test with the right password and names the reason otherwise", async () => {
    const { port } = await startPlainBroker();
    await testExternalBroker(settings(port), 1_000);
    await assert.rejects(testExternalBroker(settings(port, { password: "wrong" }), 1_000), (err: unknown) => {
      assert.ok(err instanceof BrokerError);
      assert.equal(err.code, "auth_failed");
      return true;
    });
    const { port: closed, stop } = await startPlainBroker();
    await stop();
    await assert.rejects(testExternalBroker(settings(closed), 1_000), (err: unknown) => err instanceof BrokerError && err.code === "unreachable");
  });

  it("gives the same domain state as the embedded broker for the hybrid scenario", async () => {
    const plain = await startPlainBroker();
    const external = await startExternal(plain.port);
    const externalBridge = await bridge(plain.port);
    await playScenario(externalBridge, HYBRID, { speed: 2000 }).done;

    const credentials = { username: "homey-contract", password: "contract-password-0001" };
    const embedded = new EmbeddedBroker({ port: 0, host: "127.0.0.1", credentials, clock: Date.now, closeTimeoutMs: 500 });
    const embeddedRegistry = new BridgeRegistry({ clock: Date.now });
    embeddedRegistry.attach(embedded);
    await embedded.start();
    cleanups.push(async () => {
      await embedded.stop();
      embeddedRegistry.dispose();
    });
    const embeddedBridge = await connectClient(embedded.boundPort() ?? 0, { ...credentials, clientId: "P1P2MQTT_bridge0" });
    cleanups.push(() => void embeddedBridge.end(true));
    await playScenario(embeddedBridge, HYBRID, { speed: 2000 }).done;

    const values = (r: BridgeRegistry) =>
      Object.fromEntries(Object.entries(r.snapshot(ROUTE)?.fields ?? {}).map(([k, v]) => [k, v?.value]));
    const count = HYBRID.events.length;
    await waitFor(
      () => Object.keys(values(external.registry)).length > 20 && JSON.stringify(values(external.registry)) === JSON.stringify(values(embeddedRegistry)),
      3000,
      `identical state after ${count} events`,
    );
    assert.deepEqual(values(external.registry), values(embeddedRegistry));
    assert.equal(external.registry.snapshot(ROUTE)?.link, "online");
  });

  it("treats retained values after Homey connects as a snapshot, not as live", async () => {
    const plain = await startPlainBroker();
    const client = await bridge(plain.port);
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/S/1/Compressor", "1", { retain: true });
    const { registry } = await startExternal(plain.port);
    await waitFor(() => !!registry.snapshot(ROUTE)?.fields.compressorActive, 2000, "retained value");
    const snapshot = registry.snapshot(ROUTE);
    assert.equal(snapshot?.fields.compressorActive?.quality, "snapshot");
    assert.notEqual(snapshot?.link, "online");
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", "6.5");
    await waitFor(() => registry.snapshot(ROUTE)?.link === "online", 2000, "live message");
  });

  it("sends a command only to the addressed topic, unretained, and refuses while disconnected", async () => {
    const plain = await startPlainBroker();
    const client = await bridge(plain.port);
    const received: Array<{ topic: string; retain: boolean }> = [];
    client.on("message", (topic, _payload, packet) => received.push({ topic, retain: packet.retain }));
    const { transport } = await startExternal(plain.port);
    await transport.sendCommand(ROUTE, new TextEncoder().encode("E3600080014"));
    await waitFor(() => received.length === 1, 2000, "command");
    assert.deepEqual(received, [{ topic: "P1P2/W/P1P2MQTT/bridge0", retain: false }]);

    await plain.stop();
    await waitFor(() => !transport.connected, 2000, "disconnect");
    await assert.rejects(transport.sendCommand(ROUTE, new Uint8Array([0x45])), NotConnectedError);
  });

  it("reconnects with back-off and subscribes again after the broker restarts", async () => {
    const first = await startPlainBroker();
    const { registry, transport } = await startExternal(first.port);
    await first.stop();
    await waitFor(() => !transport.connected, 2000, "disconnect");
    assert.equal(registry.link, "offline");
    await sleep(100);
    await startPlainBroker(first.port);
    await waitFor(() => transport.connected, 5000, "reconnect");
    const client = await bridge(first.port);
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", "4.5");
    await waitFor(() => registry.snapshot(ROUTE)?.fields.outsideTemperature?.value === 4.5, 3000, "value after reconnect");
  });

  it("keeps retrying in the background when the broker is down at start", async () => {
    const { port, stop } = await startPlainBroker();
    await stop();
    const { transport } = await startExternal(port);
    assert.equal(transport.connected, false);
    assert.equal(transport.lastError, "unreachable");
    await startPlainBroker(port);
    await waitFor(() => transport.connected, 5000, "late connect");
  });

  it("does not report connected when the broker refuses the subscriptions (safety review #7)", async () => {
    const { port } = await startPlainBroker(0, { refuseSubscribe: true });
    const { transport } = await startExternal(port);
    await sleep(200);
    assert.equal(transport.connected, false);
    assert.equal(transport.lastError, "not_authorized");
  });
});
