import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { BridgeRegistry, candidateIdFor } from "../../../lib/bridge/registry";
import type { RouteEvent } from "../../../lib/bridge/types";
import type { Incoming, Origin, Route } from "../../../lib/mqtt/transport";
import { loadScenario } from "../../../simulator/scenario";

const FIXTURES = join(__dirname, "..", "..", "..", "..", "tests", "fixtures", "synthetic");
const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const P = "P1P2/P/P1P2MQTT/bridge0";

function harness() {
  let now = 1_000;
  const registry = new BridgeRegistry({ clock: () => now });
  const events: RouteEvent[] = [];
  registry.subscribe(ROUTE, (e) => events.push(e));
  const send = (
    topic: string,
    payload: string,
    opts: { origin?: Origin; retained?: boolean; connectionId?: string; at?: number } = {},
  ) => {
    now = opts.at ?? now + 1_000;
    const message: Incoming = {
      topic,
      payload: new TextEncoder().encode(payload),
      receivedAt: now,
      retained: opts.retained ?? false,
      origin: opts.origin ?? "live-client",
      connectionId: opts.origin === "broker-replay" ? undefined : (opts.connectionId ?? "c1"),
    };
    registry.ingest(message);
  };
  const triggers = () =>
    events.flatMap((e) => (e.type === "field" && e.change.transition ? [`${e.change.field}=${String(e.change.current.value)}`] : []));
  return { registry, events, send, triggers, advance: (ms: number) => (now += ms) };
}

describe("BridgeRegistry", () => {
  it("turns the three handoff §5 messages into exactly one candidate with three parameters", () => {
    const registry = new BridgeRegistry({ clock: () => 0 });
    const scenario = loadScenario(join(FIXTURES, "handoff-example.jsonl"));
    for (const event of scenario.events) {
      if (!("topic" in event)) continue;
      registry.ingest({
        topic: event.topic,
        payload: new TextEncoder().encode(event.payload),
        receivedAt: event.at,
        retained: event.retain ?? false,
        origin: "live-client",
        connectionId: "c1",
      });
    }
    const candidates = registry.candidates();
    assert.equal(candidates.length, 1);
    assert.deepEqual(candidates[0].route, ROUTE);
    assert.equal(candidates[0].parameterCount, 3);
    assert.equal(candidates[0].recognized, true);
  });

  it("refreshes the receive time of a repeated counter without reporting a change", () => {
    const h = harness();
    h.send(`${P}/C/1/Starts_Compressor`, "20713");
    const changesBefore = h.events.filter((e) => e.type === "field").length;
    h.send(`${P}/C/1/Starts_Compressor`, "20713", { at: 50_000 });
    assert.equal(h.events.filter((e) => e.type === "field").length, changesBefore);
    assert.equal(h.registry.snapshot(ROUTE)?.fields.startsCompressor?.receivedAt, 50_000);
  });

  it("ignores meter input and wrong prefixes as candidates", () => {
    const registry = new BridgeRegistry({ clock: () => 0 });
    const ingest = (topic: string) =>
      registry.ingest({ topic, payload: new TextEncoder().encode("1"), receivedAt: 0, retained: false, origin: "live-client" });
    ingest("P1P2/P/meter/U/9/Electricity_Power");
    ingest("P2P1/P/P1P2MQTT/bridge0/T/1/Temperature_Outside");
    ingest("P1P2/W/P1P2MQTT/bridge0");
    ingest("P1P2/R/P1P2MQTT/bridge0");
    assert.deepEqual(registry.candidates(), []);
  });

  it("uses the first value of a session as baseline and fires one transition per real change", () => {
    const h = harness();
    h.send(`${P}/S/1/Compressor`, "0");
    h.send(`${P}/S/1/Compressor`, "0");
    h.send(`${P}/S/1/Compressor`, "1");
    h.send(`${P}/S/1/Compressor`, "1");
    assert.deepEqual(h.triggers(), ["compressorActive=true"]);
  });

  it("never fires a transition from a retained broker replay (snapshot only)", () => {
    const h = harness();
    h.send(`${P}/S/1/Compressor`, "0", { origin: "broker-replay", retained: true });
    h.send(`${P}/S/1/Compressor`, "1", { origin: "broker-replay", retained: true });
    h.send(`${P}/S/1/Compressor`, "1");
    assert.deepEqual(h.triggers(), []);
    assert.equal(h.registry.snapshot(ROUTE)?.fields.compressorActive?.quality, "live");
  });

  it("starts a new session on reconnect, so a value that changed during the outage is a baseline", () => {
    const h = harness();
    h.send(`${P}/S/1/Compressor`, "0", { connectionId: "c1" });
    h.registry.handleLink({ state: "offline", route: ROUTE, connectionId: "c1" });
    h.send(`${P}/S/1/Compressor`, "1", { connectionId: "c2" });
    assert.deepEqual(h.triggers(), []);
    h.send(`${P}/S/1/Compressor`, "0", { connectionId: "c2" });
    assert.deepEqual(h.triggers(), ["compressorActive=false"]);
    assert.equal(h.registry.snapshot(ROUTE)?.session, 2);
  });

  it("keeps a short on/off pulse as two transitions", () => {
    const h = harness();
    h.send(`${P}/S/1/Gasboiler_Active`, "0");
    h.send(`${P}/S/1/Gasboiler_Active`, "1");
    h.send(`${P}/S/1/Gasboiler_Active`, "0");
    assert.deepEqual(h.triggers(), ["gasBoilerActive=true", "gasBoilerActive=false"]);
  });

  it("does not let an older sample overwrite a newer one", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5", { at: 10_000 });
    h.send(`${P}/T/1/Temperature_Outside`, "3.0", { at: 5_000 });
    assert.equal(h.registry.snapshot(ROUTE)?.fields.outsideTemperature?.value, 7.5);
  });

  it("treats an empty retained payload as cleared, never as zero", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5");
    h.send(`${P}/T/1/Temperature_Outside`, "", { retained: true });
    assert.equal(h.registry.snapshot(ROUTE)?.fields.outsideTemperature, undefined);
  });

  it("reads '0' as false and rejects garbage booleans", () => {
    const h = harness();
    h.send(`${P}/S/1/DHW_Demand`, "0");
    assert.equal(h.registry.snapshot(ROUTE)?.fields.dhwDemand?.value, false);
    h.send(`${P}/S/1/DHW_Demand`, "maybe");
    assert.equal(h.registry.snapshot(ROUTE)?.fields.dhwDemand?.value, false);
  });

  it("does not report the bridge offline after a long silence while the connection is up", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_R4T_Return_Water`, "30.0");
    h.advance(10 * 60_000);
    assert.equal(h.registry.snapshot(ROUTE)?.link, "online");
  });

  it("marks the route offline on the bridge's last will and online again on the next connection", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5", { connectionId: "c1" });
    h.send("P1P2/L/P1P2MQTT/bridge0", "offline", { connectionId: "c1" });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "offline");
    h.send("P1P2/L/P1P2MQTT/bridge0", "online", { connectionId: "c2" });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "online");
  });

  it("ignores a late last will of the previous connection once the bridge has reconnected", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5", { connectionId: "c1" });
    h.registry.handleLink({ state: "offline", route: ROUTE, connectionId: "c1" });
    h.send(`${P}/T/1/Temperature_Outside`, "7.6", { connectionId: "c2" });
    h.send("P1P2/L/P1P2MQTT/bridge0", "offline", { connectionId: "c1" });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "online");
    assert.equal(h.registry.snapshot(ROUTE)?.session, 2);
  });

  it("does not start a session from the last will that arrives after the disconnect", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5", { connectionId: "c1" });
    h.registry.handleLink({ state: "offline", route: ROUTE, connectionId: "c1" });
    h.send("P1P2/L/P1P2MQTT/bridge0", "offline", { connectionId: "c1", retained: true });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "offline");
    assert.equal(h.registry.snapshot(ROUTE)?.session, 1);
    h.send(`${P}/T/1/Temperature_Outside`, "7.6", { connectionId: "c2" });
    assert.equal(h.registry.snapshot(ROUTE)?.session, 2);
  });

  it("flags a conflict when two connections publish the same route", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5", { connectionId: "c1" });
    h.send(`${P}/T/1/Temperature_Outside`, "7.6", { connectionId: "c2" });
    assert.equal(h.registry.snapshot(ROUTE)?.conflict, true);
    assert.ok(h.events.some((e) => e.type === "conflict" && e.conflict));
  });

  it("keeps routes with the same parameter keys apart", () => {
    const h = harness();
    h.send(`${P}/S/1/Compressor`, "0");
    h.send("P1P2/P/P1P2MQTT/bridge1/S/1/Compressor", "1", { connectionId: "c9" });
    assert.equal(h.registry.snapshot(ROUTE)?.fields.compressorActive?.value, false);
    assert.equal(h.registry.snapshot({ deviceName: "P1P2MQTT", bridgeName: "bridge1" })?.fields.compressorActive?.value, true);
    assert.equal(h.registry.candidates().length, 2);
  });

  it("gives the same candidate id on every call", () => {
    assert.equal(candidateIdFor(ROUTE), candidateIdFor({ ...ROUTE }));
    assert.notEqual(candidateIdFor(ROUTE), candidateIdFor({ deviceName: "P1P2MQTT", bridgeName: "bridge1" }));
  });

  it("marks routes offline when the transport goes down and tells listeners", () => {
    const h = harness();
    h.send(`${P}/T/1/Temperature_Outside`, "7.5");
    h.registry.handleLink({ state: "offline", reason: "stopped" });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "offline");
    assert.ok(h.events.some((e) => e.type === "transport" && e.link === "offline"));
  });

  it("does not treat a replayed 'online' from an external broker as proof the bridge is online", () => {
    const h = harness();
    h.send("P1P2/L/P1P2MQTT/bridge0", "offline", { origin: "live-client", connectionId: undefined });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "offline");
    h.send("P1P2/L/P1P2MQTT/bridge0", "online", { origin: "broker-replay", retained: true });
    const snapshot = h.registry.snapshot(ROUTE);
    assert.equal(snapshot?.link, "unknown");
    assert.equal(snapshot?.session, 0);
    h.send("P1P2/L/P1P2MQTT/bridge0", "online", { origin: "live-client", connectionId: undefined });
    assert.equal(h.registry.snapshot(ROUTE)?.link, "online");
    assert.equal(h.registry.snapshot(ROUTE)?.session, 1);
  });

  it("bounds routes and unknown keys", () => {
    const registry = new BridgeRegistry({ clock: () => 0, maxRoutes: 2, maxUnknownKeys: 3 });
    for (let i = 0; i < 5; i++) {
      registry.ingest({
        topic: `P1P2/P/dev/br${i}/U/1/Unknown_${i}`,
        payload: new TextEncoder().encode("1"),
        receivedAt: 0,
        retained: false,
        origin: "live-client",
      });
    }
    for (let i = 0; i < 5; i++) {
      registry.ingest({
        topic: `P1P2/P/dev/br0/U/1/Other_${i}`,
        payload: new TextEncoder().encode("1"),
        receivedAt: 0,
        retained: false,
        origin: "live-client",
      });
    }
    assert.equal(registry.candidates().length, 2);
    assert.equal(registry.unmappedKeys().length, 3);
  });

  it("releases listeners on unsubscribe and dispose", () => {
    const registry = new BridgeRegistry({ clock: () => 0 });
    for (let i = 0; i < 10; i++) {
      const off = registry.subscribe(ROUTE, () => undefined);
      off();
    }
    assert.equal(registry.listenerCount(), 0);
    registry.subscribe(ROUTE, () => undefined);
    registry.dispose();
    assert.equal(registry.listenerCount(), 0);
  });

  it("keeps other listeners running when one throws", () => {
    const registry = new BridgeRegistry({ clock: () => 0 });
    let calls = 0;
    registry.subscribe(ROUTE, () => {
      throw new Error("boom");
    });
    registry.subscribe(ROUTE, () => calls++);
    registry.ingest({
      topic: `${P}/T/1/Temperature_Outside`,
      payload: new TextEncoder().encode("1.0"),
      receivedAt: 1,
      retained: false,
      origin: "live-client",
    });
    assert.ok(calls > 0);
  });
});
