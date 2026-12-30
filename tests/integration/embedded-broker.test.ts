import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { connect as rawConnect } from "node:net";
import { join } from "node:path";
import { after, afterEach, describe, it } from "node:test";

import type { MqttClient } from "mqtt";

import { BrokerError, NotConnectedError } from "../../lib/errors";
import { EmbeddedBroker } from "../../lib/mqtt/embedded-broker";
import type { Incoming, LinkEvent } from "../../lib/mqtt/transport";
import { playScenario } from "../../simulator/player";
import { loadScenario } from "../../simulator/scenario";
import { connectClient, sleep, waitFor } from "../helpers/mqtt-client";

const CREDENTIALS = { username: "homey-test01", password: "correct-horse-battery-st" };
const BRIDGE = { username: CREDENTIALS.username, password: CREDENTIALS.password };
const ROUTE = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const decode = (m: Incoming) => Buffer.from(m.payload).toString("utf8");

const brokers: EmbeddedBroker[] = [];
const clients: MqttClient[] = [];

async function startBroker(port = 0, logs: string[] = [], resendDelayMs = 20) {
  const broker = new EmbeddedBroker({
    port,
    host: "127.0.0.1",
    credentials: CREDENTIALS,
    clock: Date.now,
    log: (...args: unknown[]) => logs.push(args.map(String).join(" ")),
    closeTimeoutMs: 500,
    resendDelayMs,
  });
  brokers.push(broker);
  const messages: Incoming[] = [];
  const links: LinkEvent[] = [];
  broker.onMessage((m) => messages.push(m));
  broker.onLink((e) => links.push(e));
  await broker.start();
  return { broker, port: broker.boundPort() ?? 0, messages, links, logs };
}

async function bridgeClient(port: number, clientId = "P1P2MQTT_bridge0", route = ROUTE) {
  const client = await connectClient(port, {
    ...BRIDGE,
    clientId,
    will: { topic: `P1P2/L/${route.deviceName}/${route.bridgeName}`, payload: Buffer.from("offline"), qos: 1, retain: true },
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const c of clients.splice(0)) c.end(true);
  for (const b of brokers.splice(0)) await b.stop();
});

after(async () => {
  for (const b of brokers) await b.stop();
});

describe("EmbeddedBroker", () => {
  it("refuses a wrong password and never logs it", async () => {
    const { port, logs } = await startBroker();
    await assert.rejects(connectClient(port, { username: CREDENTIALS.username, password: "wrong-password-123", clientId: "x" }));
    await assert.rejects(connectClient(port, { clientId: "P1P2MQTT_bridge0" }));
    assert.ok(logs.some((l) => l.includes("login refused")));
    assert.ok(logs.every((l) => !l.includes("wrong-password-123") && !l.includes(CREDENTIALS.password)));
  });

  it("delivers authorized publications with retain flag, principal and connection id", async () => {
    const { port, messages, links, broker } = await startBroker();
    const client = await bridgeClient(port);
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/T/1/Temperature_Outside", "7.5", { retain: true });
    await client.publishAsync("P1P2/S/P1P2MQTT/bridge0", "status", { retain: false });
    await waitFor(() => messages.length >= 2, 3000, "two messages");

    const [temperature, status] = messages;
    assert.equal(decode(temperature), "7.5");
    assert.equal(temperature.retained, true);
    assert.equal(temperature.origin, "live-client");
    assert.equal(temperature.principal, CREDENTIALS.username);
    assert.match(temperature.connectionId ?? "", /^P1P2MQTT_bridge0#\d+$/);
    assert.equal(status.retained, false);
    assert.equal(broker.clientCount(), 1);
    assert.equal(broker.listening, true);
    assert.equal(links.filter((l) => l.state === "online" && l.route).length, 1);
  });

  it("neither delivers nor forwards a bridge's publication on P1P2/W", async () => {
    const { port, messages } = await startBroker();
    const listener = await bridgeClient(port, "listener", { deviceName: "Other", bridgeName: "bridge1" });
    const received: string[] = [];
    listener.on("message", (topic) => received.push(topic));
    await listener.subscribeAsync(["P1P2/W", "P1P2/W/Other/bridge1"], { qos: 1 });

    for (const topic of ["P1P2/W", "P1P2/W/Other/bridge1"]) {
      const attacker = await bridgeClient(port);
      const closed = new Promise<void>((resolve) => attacker.once("close", () => resolve()));
      attacker.publish(topic, "D0", { qos: 0 });
      // aedes 0.51 disconnects a client whose PUBLISH is refused; MQTT 3.1.1 has no other way to refuse it.
      await closed;
    }
    await sleep(100);
    assert.deepEqual(received, []);
    assert.ok(messages.every((m) => !m.topic.startsWith("P1P2/W")));
  });

  it("refuses P1P2/W/# but serves the bridge's own command topic, never retained", async () => {
    const { port, broker } = await startBroker();
    const client = await bridgeClient(port);
    // aedes 0.51 refuses a subscription with return code 128 in the SUBACK; the connection stays open.
    const refusal = await client.subscribeAsync(["P1P2/W/#", "P1P2/W/P1P2MQTT/bridge0"], { qos: 1 }).then(
      () => undefined,
      (err: { packet?: { granted?: number[] } }) => err,
    );
    assert.deepEqual(refusal?.packet?.granted, [128, 1]);
    assert.equal(client.connected, true);

    const received: Array<{ topic: string; payload: string; retain: boolean }> = [];
    client.on("message", (topic, payload, packet) => received.push({ topic, payload: payload.toString(), retain: packet.retain }));
    await broker.sendCommand(ROUTE, Buffer.from("E36 6 015E"));
    await waitFor(() => received.length === 1, 3000, "command");
    assert.deepEqual(received[0], { topic: "P1P2/W/P1P2MQTT/bridge0", payload: "E36 6 015E", retain: false });
  });

  it("sends a command only to the addressed route", async () => {
    const { port, broker } = await startBroker();
    const mine = await bridgeClient(port);
    const other = await bridgeClient(port, "Other_bridge1", { deviceName: "Other", bridgeName: "bridge1" });
    await mine.subscribeAsync(["P1P2/W", "P1P2/W/P1P2MQTT/bridge0"], { qos: 1 });
    await other.subscribeAsync(["P1P2/W", "P1P2/W/Other/bridge1"], { qos: 1 });
    const mineGot: string[] = [];
    const otherGot: string[] = [];
    mine.on("message", (t) => mineGot.push(t));
    other.on("message", (t) => otherGot.push(t));

    await broker.sendCommand(ROUTE, Buffer.from("S"));
    await waitFor(() => mineGot.length === 1, 3000, "command for mine");
    await sleep(100);
    assert.deepEqual(otherGot, []);
  });

  it("rejects commands with an invalid route", async () => {
    const { broker } = await startBroker();
    await assert.rejects(broker.sendCommand({ deviceName: "+", bridgeName: "bridge0" }, Buffer.from("S")));
    await assert.rejects(broker.sendCommand({ deviceName: "a/b", bridgeName: "bridge0" }, Buffer.from("S")));
  });

  it("publishes the bridge's will when its socket dies, and reports the route offline", async () => {
    const { port, messages, links } = await startBroker();
    const client = await bridgeClient(port);
    await client.publishAsync("P1P2/L/P1P2MQTT/bridge0", "online", { qos: 1, retain: true });
    await waitFor(() => messages.length === 1, 3000, "online");

    client.stream.destroy();
    await waitFor(() => messages.some((m) => decode(m) === "offline"), 3000, "will");
    const will = messages.find((m) => decode(m) === "offline");
    assert.equal(will?.topic, "P1P2/L/P1P2MQTT/bridge0");
    assert.equal(will?.origin, "live-client");
    assert.equal(will?.retained, true);
    await waitFor(() => links.some((l) => l.state === "offline" && l.route), 3000, "offline link");
  });

  it("gives a reconnect a new connection id and new route link events", async () => {
    const { port, messages, links } = await startBroker();
    const first = await bridgeClient(port);
    await first.publishAsync("P1P2/P/P1P2MQTT/bridge0/A/9/ESP_Uptime", "10");
    await waitFor(() => messages.length === 1, 3000, "first");
    await first.endAsync();

    const second = await bridgeClient(port);
    await second.publishAsync("P1P2/P/P1P2MQTT/bridge0/A/9/ESP_Uptime", "11");
    await waitFor(() => messages.length === 2, 3000, "second");

    assert.notEqual(messages[0].connectionId, messages[1].connectionId);
    const routeLinks = links.filter((l) => l.route).map((l) => `${l.state}:${l.connectionId}`);
    assert.deepEqual(routeLinks, [
      `online:${messages[0].connectionId}`,
      `offline:${messages[0].connectionId}`,
      `online:${messages[1].connectionId}`,
    ]);
  });

  it("reports a port conflict instead of picking another port", async () => {
    const { port } = await startBroker();
    const second = new EmbeddedBroker({ port, host: "127.0.0.1", credentials: CREDENTIALS, clock: Date.now });
    const links: LinkEvent[] = [];
    second.onLink((e) => links.push(e));
    await assert.rejects(second.start(), (err: unknown) => err instanceof BrokerError && err.code === "port_in_use");
    assert.equal(second.listening, false);
    assert.equal(second.boundPort(), undefined);
    assert.equal(links.at(-1)?.state, "offline");
    await second.stop();
  });

  it("stops with a connected client within the timeout, and stop is idempotent", async () => {
    const { broker, port, links } = await startBroker();
    await bridgeClient(port);
    const started = Date.now();
    await Promise.all([broker.stop(), broker.stop()]);
    await broker.stop();
    assert.ok(Date.now() - started < 2000);
    assert.equal(broker.listening, false);
    assert.equal(broker.clientCount(), 0);
    assert.equal(links.at(-1)?.state, "offline");
    await assert.rejects(broker.sendCommand(ROUTE, Buffer.from("S")), NotConnectedError);
  });

  it("survives ten start/stop cycles without leaking servers or clients", async () => {
    const broker = new EmbeddedBroker({ port: 0, host: "127.0.0.1", credentials: CREDENTIALS, clock: Date.now, closeTimeoutMs: 500 });
    brokers.push(broker);
    const handlesBefore = process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    for (let i = 0; i < 10; i++) {
      await broker.start();
      const client = await bridgeClient(broker.boundPort() ?? 0);
      await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/A/9/ESP_Uptime", String(i));
      await broker.stop();
      client.end(true);
    }
    await sleep(50);
    const handlesAfter = process.getActiveResourcesInfo().filter((r) => r === "TCPServerWrap").length;
    assert.ok(handlesAfter <= handlesBefore, `${handlesAfter} servers open, ${handlesBefore} before`);
    assert.equal(broker.clientCount(), 0);
  });

  it("keeps retained state blocks for a reconnecting bridge", async () => {
    const { port } = await startBroker();
    const first = await bridgeClient(port);
    await first.publishAsync("P1P2/M/P1P2MQTT/bridge0/A", "block", { qos: 0, retain: true });
    await first.endAsync();

    const second = await bridgeClient(port);
    const got: string[] = [];
    second.on("message", (t, p, packet) => got.push(`${t}=${p.toString()}:${packet.retain}`));
    await second.subscribeAsync("P1P2/M/P1P2MQTT/bridge0/#");
    await waitFor(() => got.length === 1, 3000, "retained block");
    assert.deepEqual(got, ["P1P2/M/P1P2MQTT/bridge0/A=block:true"]);
  });

  it("receives the hybrid scenario from the simulator player", async (t) => {
    const path = join(__dirname, "..", "..", "..", "tests", "fixtures", "synthetic", "hybrid-startup.jsonl");
    if (!existsSync(path)) {
      t.skip("hybrid-startup.jsonl not written yet");
      return;
    }
    const scenario = loadScenario(path);
    const { port, messages } = await startBroker();
    const client = await bridgeClient(port);
    const published: string[] = [];
    await playScenario(client, scenario, { speed: 1000, onPublished: (topic) => published.push(topic) }).done;
    await waitFor(() => messages.length >= published.length, 3000, "all scenario messages");
    assert.ok(published.length > 5);
    assert.deepEqual(
      messages.map((m) => m.topic),
      published,
    );
  });

  it("cuts a connection that announces an oversized packet before logging in (safety review #1)", async () => {
    const { port, broker } = await startBroker();
    const socket = rawConnect(port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    let closed = false;
    socket.on("close", () => (closed = true));
    socket.on("error", () => undefined);
    // CONNECT with a remaining length of 200 MB (varint 0x80 0x80 0xE8 0x5F), then a trickle of bytes.
    socket.write(Buffer.from([0x10, 0x80, 0x80, 0xe8, 0x5f, 0x00, 0x04]));
    await waitFor(() => closed, 2000, "socket closed");
    assert.equal(broker.listening, true);
  });

  it("sends commands with QoS 0, so a persistent session can never replay a write (safety review #4)", async () => {
    const { port, broker } = await startBroker();
    const client = await bridgeClient(port);
    const received: number[] = [];
    client.on("message", (_topic, _payload, packet) => received.push(packet.qos));
    await client.subscribeAsync(["P1P2/W", "P1P2/W/P1P2MQTT/bridge0"], { qos: 1 });
    await broker.sendCommand(ROUTE, new TextEncoder().encode("E3600080014"));
    await waitFor(() => received.length === 1, 2000, "command");
    assert.deepEqual(received, [0]);
  });

  it("asks a bridge once per connection to resend everything, so control works after an app restart", async () => {
    const { port, messages } = await startBroker();
    for (let connection = 0; connection < 2; connection++) {
      const client = await bridgeClient(port);
      const received: string[] = [];
      client.on("message", (topic, payload, packet) => received.push(`${topic}=${payload.toString()}:${packet.retain}`));
      await client.subscribeAsync("homeassistant/status");
      await client.subscribeAsync("homeassistant/status");
      await waitFor(() => received.length > 0, 2000, "resend request");
      await sleep(80);
      assert.deepEqual(received, ["homeassistant/status=online:false"]);
      await client.endAsync();
    }
    assert.deepEqual(messages, []);
  });

  it("does not disturb the other bridges when one reconnects", async () => {
    const { port } = await startBroker();
    const other = await bridgeClient(port, "Other_bridge1", { deviceName: "Other", bridgeName: "bridge1" });
    const received: string[] = [];
    other.on("message", (topic) => received.push(topic));
    await other.subscribeAsync("homeassistant/status");
    await waitFor(() => received.length === 1, 2000, "its own resend request");

    const client = await bridgeClient(port);
    await client.subscribeAsync("homeassistant/status");
    await sleep(80);
    assert.equal(received.length, 1);
  });

  it("sends no resend request without a subscription, nor after stopping", async () => {
    const { port, broker } = await startBroker(0, [], 60);
    const silent = await bridgeClient(port, "silent");
    const subscribed = await bridgeClient(port);
    const received: string[] = [];
    for (const client of [silent, subscribed]) client.on("message", (topic) => received.push(topic));
    await subscribed.subscribeAsync("homeassistant/status");
    await broker.stop();
    await sleep(100);
    assert.deepEqual(received, []);
  });
});
