import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import type { MqttClient } from "mqtt";

import { BridgeRegistry } from "../../lib/bridge/registry";
import { EmbeddedBroker } from "../../lib/mqtt/embedded-broker";
import type { Route } from "../../lib/mqtt/transport";
import { CommandService } from "../../lib/services/command-service";
import { CommandError } from "../../lib/services/command-types";
import { NODE_TIMERS } from "../../lib/timer-host";
import { attachResponder, type ResponderOptions } from "../../simulator/bridge-responder";
import { connectClient, sleep, waitFor } from "../helpers/mqtt-client";

const CREDENTIALS = { username: "homey-ctrl01", password: "control-test-password-01" };
const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const OTHER: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge1" };

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startBroker() {
  const broker = new EmbeddedBroker({ port: 0, host: "127.0.0.1", credentials: CREDENTIALS, clock: Date.now, closeTimeoutMs: 500 });
  const registry = new BridgeRegistry({ clock: Date.now });
  registry.attach(broker);
  await broker.start();
  cleanups.push(async () => {
    await broker.stop();
    registry.dispose();
  });
  return { broker, registry, port: broker.boundPort() ?? 0 };
}

async function startBridge(port: number, route: Route, options: Partial<ResponderOptions> = {}) {
  const client: MqttClient = await connectClient(port, {
    ...CREDENTIALS,
    clientId: `${route.deviceName}_${route.bridgeName}`,
    will: { topic: `P1P2/L/${route.deviceName}/${route.bridgeName}`, payload: Buffer.from("offline"), qos: 1, retain: true },
  });
  await client.subscribeAsync(["P1P2/W", `P1P2/W/${route.deviceName}/${route.bridgeName}`], { qos: 1 });
  await client.publishAsync(`P1P2/L/${route.deviceName}/${route.bridgeName}`, "online", { qos: 1, retain: true });
  const responder = attachResponder(client, { route, confirmDelayMs: 50, ...options });
  cleanups.push(() => {
    responder.stop();
    client.end(true);
  });
  return { client, responder };
}

async function setup(options: Partial<ResponderOptions> = {}, enabled = { value: true }) {
  const { broker, registry, port } = await startBroker();
  const bridge = await startBridge(port, ROUTE, options);
  await waitFor(() => {
    const fields = registry.snapshot(ROUTE)?.fields;
    return !!fields?.controlFunction && !!fields.lwtSetpointMode && !!fields.lwtDeviation && !!fields.writeBudget && !!fields.lwtAbsoluteHeating;
  }, 3000, "control state");
  const baselineListeners = registry.listenerCount();
  const service = new CommandService({
    route: ROUTE,
    registry,
    transport: broker,
    timers: NODE_TIMERS,
    clock: Date.now,
    isControlEnabled: () => enabled.value,
    coalesceMs: 20,
    confirmTimeoutMs: 500,
  });
  cleanups.push(() => service.dispose());
  return { broker, registry, port, service, baselineListeners, ...bridge };
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof CommandError, `expected CommandError, got ${String(err)}`);
    return err.code;
  }
  assert.fail("expected the request to be refused");
}

describe("control: CommandService → broker → simulated bridge", () => {
  it("confirms a heating curve shift once the Daikin reports it back", async () => {
    const { service, responder, registry } = await setup();
    const outcome = await service.request("lwtDeviation", 2);
    assert.equal(outcome.status, "confirmed");
    assert.equal(outcome.value, 2);
    const state = responder.state();
    assert.deepEqual(
      state.commands.map((c) => [c.topic, c.text, c.retain]),
      [["P1P2/W/P1P2MQTT/bridge0", "E3600080014", false]],
    );
    assert.equal(state.budget, 9);
    await waitFor(() => registry.snapshot(ROUTE)?.fields.writeBudget?.value === 9, 2000, "budget report");
  });

  it("coalesces twenty quick changes into one command with the last value", async () => {
    const { service, responder } = await setup();
    const requests = Array.from({ length: 20 }, (_, i) => service.request("lwtDeviation", (i % 5) - 2));
    const last = requests.pop() as Promise<unknown>;
    const codes = await Promise.all(requests.map((r) => rejection(r)));
    assert.ok(codes.every((c) => c === "superseded"));
    const outcome = (await last) as { status: string; value: number };
    assert.equal(outcome.status, "confirmed");
    assert.equal(outcome.value, 2);
    assert.equal(responder.state().commands.length, 1);
    assert.equal(responder.state().commands[0].text, "E3600080014");
  });

  it("sends nothing when the confirmed value is already the requested one", async () => {
    const { service, responder } = await setup();
    const outcome = await service.request("lwtDeviation", 0);
    assert.equal(outcome.status, "unchanged");
    await sleep(50);
    assert.equal(responder.state().commands.length, 0);
  });

  it("refuses an absolute supply setpoint in weather-dependent mode", async () => {
    const { service, responder } = await setup({ mode: 1 });
    assert.equal(await rejection(service.request("lwtAbsolute", 40)), "mode_mismatch");
    assert.equal(responder.state().commands.length, 0);
  });

  it("accepts an absolute supply setpoint in absolute mode", async () => {
    const { service, responder } = await setup({ mode: 0 });
    const outcome = await service.request("lwtAbsolute", 40);
    assert.equal(outcome.status, "confirmed");
    assert.equal(responder.state().commands[0].text, "E3600060190");
  });

  it("refuses when the bridge is not auxiliary controller", async () => {
    const { service, responder } = await setup({ auxController: false });
    assert.equal(await rejection(service.request("lwtDeviation", 2)), "not_aux_controller");
    assert.equal(responder.state().commands.length, 0);
  });

  it("switches the bridge to auxiliary controller with L1, after which writes go through", async () => {
    const { service, responder } = await setup({ auxController: false });
    assert.equal((await service.request("auxControl", 1)).status, "confirmed");
    assert.equal(responder.state().commands[0].text, "L1");
    assert.equal((await service.request("lwtDeviation", 2)).status, "confirmed");
  });

  it("refuses when the write budget is used up", async () => {
    const { service, responder } = await setup({ budget: 0 });
    assert.equal(await rejection(service.request("lwtDeviation", 2)), "no_budget");
    assert.equal(responder.state().commands.length, 0);
  });

  it("times out without confirmation when the Daikin never reports, and keeps later real reports", async () => {
    const { service, responder, client, registry } = await setup({ behaviour: "ignore" });
    assert.equal(await rejection(service.request("lwtDeviation", 2)), "timeout");
    assert.equal(responder.state().commands.length, 1);
    await client.publishAsync("P1P2/P/P1P2MQTT/bridge0/S/0/Deviation_Heating", "3", { retain: true });
    await waitFor(() => registry.snapshot(ROUTE)?.fields.lwtDeviation?.value === 3, 2000, "later report");
    await sleep(50);
    assert.equal(responder.state().commands.length, 1);
  });

  it("does not take a repeated old value for a confirmation", async () => {
    const { service, responder } = await setup({ behaviour: "reject" });
    assert.equal(await rejection(service.request("lwtDeviation", 2)), "timeout");
    assert.equal(responder.state().commands.length, 1);
  });

  it("refuses a second change while one waits for confirmation", async () => {
    const { service, responder } = await setup({ confirmDelayMs: 300 });
    const first = service.request("lwtDeviation", 2);
    await waitFor(() => responder.state().commands.length === 1, 2000, "first command");
    assert.equal(await rejection(service.request("lwtDeviation", 3)), "busy");
    assert.equal((await first).status, "confirmed");
    assert.equal(responder.state().commands.length, 1);
  });

  it("fails without retry when the bridge disconnects while waiting", async () => {
    const { service, responder, client } = await setup({ behaviour: "ignore" });
    const pending = service.request("lwtDeviation", 2);
    await waitFor(() => responder.state().commands.length === 1, 2000, "command");
    client.end(true);
    const code = await rejection(pending);
    assert.ok(code === "bridge_offline" || code === "session_changed", code);
    await sleep(100);
    assert.equal(responder.state().commands.length, 1);
  });

  it("never delivers a command to another route's bridge", async () => {
    const { service, port, responder } = await setup();
    const other = await startBridge(port, OTHER);
    await service.request("lwtDeviation", 2);
    await sleep(50);
    assert.equal(responder.state().commands.length, 1);
    assert.equal(other.responder.state().commands.length, 0);
  });

  it("refuses when control is turned off in Homey", async () => {
    const enabled = { value: false };
    const { service, responder } = await setup({}, enabled);
    assert.equal(await rejection(service.request("lwtDeviation", 2)), "control_disabled");
    assert.equal(responder.state().commands.length, 0);
  });

  it("rejects on dispose and leaves no listeners behind", async () => {
    const { service, responder, registry, baselineListeners } = await setup({ behaviour: "ignore" });
    const pending = service.request("lwtDeviation", 2);
    await waitFor(() => responder.state().commands.length === 1, 2000, "command");
    assert.equal(registry.listenerCount(), baselineListeners + 1);
    service.dispose();
    assert.equal(await rejection(pending), "disposed");
    assert.equal(registry.listenerCount(), baselineListeners);
  });
});

describe("control: thermostat, hot water and Daikin settings against the simulated bridge", () => {
  async function ready(options: Partial<ResponderOptions> = {}, fields: string[] = []) {
    const ctx = await setup(options);
    await waitFor(() => {
      const snapshot = ctx.registry.snapshot(ROUTE)?.fields as Record<string, unknown> | undefined;
      return ["roomControl", "roomSetpoint", "heatingOn", "presetMode", "quietMode", "gasPrice", ...fields].every((f) => !!snapshot?.[f]);
    }, 3000, "thermostat state");
    return ctx;
  }

  it("confirms a room setpoint in steps of half a degree", async () => {
    const { service, responder } = await ready();
    assert.equal((await service.request("roomHeating", 21.5)).status, "confirmed");
    assert.equal(responder.state().commands[0].text, "E36000000D7");
    assert.equal(responder.state().reported["S/0/Room_Heating_Setpoint"], "21.5");
  });

  it("refuses a room setpoint when the Daikin runs on supply temperature", async () => {
    const { service, responder, registry } = await setup({ roomControl: false });
    await waitFor(() => registry.snapshot(ROUTE)?.fields.roomControl?.value === 0, 3000, "room control flag");
    assert.equal(await rejection(service.request("roomHeating", 21)), "no_room_control");
    assert.equal(responder.state().commands.length, 0);
  });

  it("switches heating off with one command of three writes, and refuses it with less budget", async () => {
    const first = await ready({ budget: 3 });
    assert.equal((await first.service.request("heatingOn", 0)).status, "confirmed");
    assert.equal(first.responder.state().budget, 0);
    assert.equal(first.responder.state().commands.length, 1);
  });

  it("refuses heating on/off when the budget is below its three writes", async () => {
    const { service, responder } = await ready({ budget: 2 });
    assert.equal(await rejection(service.request("heatingOn", 0)), "no_budget");
    assert.equal(responder.state().commands.length, 0);
  });

  it("sets the preset, the quiet mode and the gas price", async () => {
    const { service, responder } = await ready();
    assert.equal((await service.request("presetMode", 1)).status, "confirmed");
    assert.equal((await service.request("quietMode", 2)).status, "confirmed");
    assert.equal((await service.request("gasPrice", 1.37)).status, "confirmed");
    assert.deepEqual(
      responder.state().commands.map((c) => c.text),
      ["E3A004901", "E3A004C02", "E3D001F0089"],
    );
  });

  it("controls hot water only on a Daikin that reports it", async () => {
    const without = await ready();
    assert.equal(await rejection(without.service.request("dhwBoost", 1)), "not_supported");
  });

  it("turns hot water boost on and sets the tank temperature", async () => {
    const { service, responder } = await ready({ dhw: true }, ["dhwSetpoint", "dhwBoost"]);
    assert.equal((await service.request("dhwBoost", 1)).status, "confirmed");
    assert.equal((await service.request("dhwSetpoint", 52)).status, "confirmed");
    assert.deepEqual(responder.state().commands.map((c) => c.text), ["E35004801 35004601", "E3600030208"]);
  });
});
