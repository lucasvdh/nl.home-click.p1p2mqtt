import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BridgeRegistry } from "../../../lib/bridge/registry";
import type { Route } from "../../../lib/mqtt/transport";
import { encodeCommand } from "../../../lib/protocol/e-series-commands";
import { blockReason, CommandService, controlStatus, effectiveRange } from "../../../lib/services/command-service";
import { COMMANDS } from "../../../lib/protocol/e-series-commands";
import type { CommandError } from "../../../lib/services/command-types";
import type { TimerHost } from "../../../lib/timer-host";

const ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const P = "P1P2/P/P1P2MQTT/bridge0";

class FakeTimers implements TimerHost {
  now = 0;
  private next = 1;
  private readonly pending = new Map<number, { at: number; cb: () => void }>();

  setTimeout(cb: () => void, ms: number): NodeJS.Timeout {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, cb });
    return id as unknown as NodeJS.Timeout;
  }

  clearTimeout(timer: NodeJS.Timeout | undefined): void {
    this.pending.delete(timer as unknown as number);
  }

  get active(): number {
    return this.pending.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.now = due[1].at;
      due[1].cb();
      await new Promise((r) => setImmediate(r));
    }
    this.now = target;
    await new Promise((r) => setImmediate(r));
  }
}

function setup(opts: { mode?: number; control?: number | null; budget?: number | null; deviation?: number; enabled?: boolean } = {}) {
  const timers = new FakeTimers();
  const registry = new BridgeRegistry({ clock: () => timers.now });
  const sent: string[] = [];
  let enabled = opts.enabled ?? true;
  const publish = (key: string, value: string, connectionId = "c1") =>
    registry.ingest({
      topic: `${P}/${key}`,
      payload: new TextEncoder().encode(value),
      receivedAt: timers.now,
      retained: true,
      origin: "live-client",
      connectionId,
    });
  if (opts.control !== null) publish("A/8/Control_Function", String(opts.control ?? 1));
  publish("S/0/Program_WD_Abs", String(opts.mode ?? 1));
  publish("S/0/Deviation_Heating", String(opts.deviation ?? 0));
  publish("S/0/Abs_Heating", "35.0");
  if (opts.budget !== null) publish("S/8/Write_Budget", String(opts.budget ?? 10));

  const service = new CommandService({
    route: ROUTE,
    registry,
    transport: { sendCommand: async (_route, payload) => void sent.push(new TextDecoder().decode(payload)) },
    timers,
    clock: () => timers.now,
    isControlEnabled: () => enabled,
    coalesceMs: 1_000,
    confirmTimeoutMs: 30_000,
  });
  return { timers, registry, sent, publish, service, setEnabled: (v: boolean) => (enabled = v) };
}

async function rejection(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (err) {
    return (err as CommandError).code;
  }
}

describe("encodeCommand", () => {
  it("matches the examples in Arnold's documentation", () => {
    assert.equal(encodeCommand("lwtAbsolute", 35), "E360006015E");
    assert.equal(encodeCommand("lwtDeviation", 1), "E360008000A");
    assert.equal(encodeCommand("lwtDeviation", -1), "E360008FFF6");
  });
});

describe("CommandService", () => {
  it("sends once and confirms on a live report of the new setting in the same session", async () => {
    const h = setup();
    const result = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, ["E3600080014"]);
    h.publish("S/0/Deviation_Heating", "2");
    const outcome = await result;
    assert.equal(outcome.status, "confirmed");
    assert.equal(h.timers.active, 0);
  });

  it("merges twenty quick slider changes into one write of the last value", async () => {
    const h = setup();
    const results = Array.from({ length: 20 }, (_, i) => h.service.request("lwtDeviation", (i % 5) - 2));
    const last = results.pop()!;
    const earlier = Promise.all(results.map(rejection));
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, [encodeCommand("lwtDeviation", 2)]);
    h.publish("S/0/Deviation_Heating", "2");
    assert.equal((await last).status, "confirmed");
    assert.ok((await earlier).every((code) => code === "superseded"));
  });

  it("does not send when the confirmed setting already has the value", async () => {
    const h = setup({ deviation: 3 });
    const result = h.service.request("lwtDeviation", 3);
    await h.timers.advance(1_000);
    assert.equal((await result).status, "unchanged");
    assert.deepEqual(h.sent, []);
  });

  for (const [name, opts, kind, value, code] of [
    ["control is off in Homey", { enabled: false }, "lwtDeviation", 1, "control_disabled"],
    ["the bridge is not auxiliary controller", { control: 0 }, "lwtDeviation", 1, "not_aux_controller"],
    ["the mode is weather dependent", { mode: 1 }, "lwtAbsolute", 40, "mode_mismatch"],
    ["the mode is absolute", { mode: 0 }, "lwtDeviation", 1, "mode_mismatch"],
    ["the budget is spent", { budget: 0 }, "lwtDeviation", 1, "no_budget"],
    ["the value is out of range", {}, "lwtDeviation", 11, "out_of_range"],
    ["the value is between steps", {}, "lwtDeviation", 0.5, "invalid_step"],
  ] as const) {
    it(`refuses without sending when ${name}`, async () => {
      const h = setup(opts);
      const result = rejection(h.service.request(kind, value));
      await h.timers.advance(1_000);
      assert.equal(await result, code);
      assert.deepEqual(h.sent, []);
    });
  }

  it("checks again right before sending", async () => {
    const h = setup();
    const result = rejection(h.service.request("lwtDeviation", 1));
    h.publish("A/8/Control_Function", "0");
    await h.timers.advance(1_000);
    assert.equal(await result, "not_aux_controller");
    assert.deepEqual(h.sent, []);
  });

  it("accepts an absolute setpoint in absolute mode", async () => {
    const h = setup({ mode: 2 });
    const result = h.service.request("lwtAbsolute", 40);
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, ["E3600060190"]);
    h.publish("S/0/Abs_Heating", "40.0");
    assert.equal((await result).status, "confirmed");
  });

  it("times out without retrying when the Daikin never reports the new value", async () => {
    const h = setup();
    const result = rejection(h.service.request("lwtDeviation", 2));
    await h.timers.advance(1_000);
    h.publish("S/0/Deviation_Heating", "0");
    await h.timers.advance(30_000);
    assert.equal(await result, "timeout");
    assert.equal(h.sent.length, 1);
    h.publish("S/0/Deviation_Heating", "2");
    assert.equal(h.registry.snapshot(ROUTE)?.fields.lwtDeviation?.value, 2);
  });

  it("does not count a replayed old report as confirmation", async () => {
    const h = setup({ deviation: 2 });
    h.publish("S/0/Deviation_Heating", "0");
    const result = rejection(h.service.request("lwtDeviation", 2));
    await h.timers.advance(1_000);
    h.registry.ingest({
      topic: `${P}/S/0/Deviation_Heating`,
      payload: new TextEncoder().encode("2"),
      receivedAt: h.timers.now,
      retained: true,
      origin: "broker-replay",
    });
    await h.timers.advance(30_000);
    assert.equal(await result, "timeout");
  });

  it("refuses a second change while one waits for confirmation", async () => {
    const h = setup();
    const first = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    assert.equal(await rejection(h.service.request("lwtDeviation", 3)), "busy");
    h.publish("S/0/Deviation_Heating", "2");
    assert.equal((await first).status, "confirmed");
  });

  it("fails when the bridge reconnects before confirming, and ignores the new session's report", async () => {
    const h = setup();
    const result = rejection(h.service.request("lwtDeviation", 2));
    await h.timers.advance(1_000);
    h.registry.handleLink({ state: "offline", route: ROUTE, connectionId: "c1" });
    h.publish("S/0/Deviation_Heating", "2", "c2");
    assert.ok(["bridge_offline", "session_changed"].includes(await result));
    assert.equal(h.sent.length, 1);
  });

  it("reports a transport failure", async () => {
    const timers = new FakeTimers();
    const h = setup();
    const service = new CommandService({
      route: ROUTE,
      registry: h.registry,
      transport: { sendCommand: () => Promise.reject(new Error("socket closed")) },
      timers,
      clock: () => timers.now,
      isControlEnabled: () => true,
      coalesceMs: 10,
    });
    const result = rejection(service.request("lwtDeviation", 1));
    await timers.advance(10);
    assert.equal(await result, "transport_failed");
    assert.equal(timers.active, 0);
  });

  it("rejects queued and waiting requests on dispose and leaves no timers or listeners", async () => {
    const h = setup();
    const baseline = h.registry.listenerCount();
    const waiting = rejection(h.service.request("lwtDeviation", 2));
    await h.timers.advance(1_000);
    h.service.dispose();
    assert.equal(await waiting, "disposed");
    assert.equal(h.timers.active, 0);
    assert.equal(h.registry.listenerCount(), baseline);
    assert.equal(await rejection(h.service.request("lwtDeviation", 1)), "disposed");
  });
});

describe("CommandService.precheck", () => {
  it("answers at once with the reason a change would be refused", async () => {
    const h = setup({ mode: 1 });
    assert.equal(h.service.precheck("lwtAbsolute", 40), "mode_mismatch");
    assert.equal(h.service.precheck("lwtDeviation", 12), "out_of_range");
    assert.equal(h.service.precheck("lwtDeviation", 0), undefined);
    assert.equal(h.service.precheck("lwtDeviation", 2), undefined);
    h.setEnabled(false);
    assert.equal(h.service.precheck("lwtDeviation", 2), "control_disabled");
  });

  it("reports busy while a change waits for confirmation", async () => {
    const h = setup();
    void h.service.request("lwtDeviation", 2).catch(() => undefined);
    await h.timers.advance(1_000);
    assert.equal(h.service.precheck("lwtDeviation", 3), "busy");
    h.service.dispose();
  });
});

describe("blockReason", () => {
  const policy = { enabled: true, maxSupply: 45 };

  it("lets an allowed change through instead of calling the bridge offline", () => {
    const h = setup({ control: 0 });
    assert.equal(blockReason(h.service, "auxControl", 1, policy), undefined);
    h.publish("A/8/Control_Function", "1");
    assert.equal(blockReason(h.service, "lwtDeviation", 2, policy), undefined);
    assert.equal(blockReason(h.service, "quietMode", 1, policy), undefined);
  });

  it("passes on the reason a change is refused", () => {
    const h = setup({ control: 0 });
    assert.equal(blockReason(h.service, "lwtDeviation", 2, policy), "not_aux_controller");
    assert.equal(blockReason(h.service, "auxControl", 1, { ...policy, enabled: false }), "control_disabled");
    assert.equal(blockReason(h.service, "lwtDeviation", undefined, policy), "not_supported");
    assert.equal(blockReason(undefined, "lwtDeviation", 2, policy), "bridge_offline");
  });
});

describe("controlStatus", () => {
  it("explains why control is unavailable", () => {
    const h = setup({ control: 0 });
    const snapshot = h.registry.snapshot(ROUTE);
    assert.equal(controlStatus(snapshot, false, false), "disabled");
    assert.equal(controlStatus(snapshot, true, false), "not_aux_controller");
    assert.equal(controlStatus(undefined, true, false), "waiting");
    assert.equal(controlStatus(snapshot, true, true), "pending");
  });

  it("is ready with a live L1 bridge and budget left", () => {
    const h = setup({ budget: 3 });
    assert.equal(controlStatus(h.registry.snapshot(ROUTE), true, false), "ready");
  });
});

describe("supply temperature limits", () => {
  it("applies the stricter of the Daikin's installer maximum and the user's maximum", () => {
    const h = setup({ mode: 0 });
    assert.deepEqual(effectiveRange(COMMANDS.lwtAbsolute, h.registry.snapshot(ROUTE), 45), { min: 25, max: 45, step: 1 });
    h.publish("F/0/9_00_A31122_Temp_Heating_Main_Max", "40");
    h.publish("F/0/9_01_A31121_Temp_Heating_Main_Min", "28");
    assert.deepEqual(effectiveRange(COMMANDS.lwtAbsolute, h.registry.snapshot(ROUTE), 45), { min: 28, max: 40, step: 1 });
    h.publish("F/0/9_00_A31122_Temp_Heating_Main_Max", "70");
    assert.equal(effectiveRange(COMMANDS.lwtAbsolute, h.registry.snapshot(ROUTE), 55).max, 55);
  });

  it("refuses an absolute setpoint above the user's maximum, even when the Daikin allows 70", async () => {
    const h = setup({ mode: 0 });
    h.publish("F/0/9_00_A31122_Temp_Heating_Main_Max", "70");
    assert.equal(await rejection(h.service.request("lwtAbsolute", 50)), "out_of_range");
    assert.deepEqual(h.sent, []);
  });

  it("refuses a curve shift that would push the supply target above the maximum", async () => {
    const h = setup({ mode: 1, deviation: 0 });
    h.publish("S/1/LWT_Setpoint", "42");
    const result = rejection(h.service.request("lwtDeviation", 5));
    await h.timers.advance(1_000);
    assert.equal(await result, "above_max");
    assert.deepEqual(h.sent, []);
  });

  it("always allows lowering the curve, also when the target is already above the maximum", async () => {
    const h = setup({ mode: 1, deviation: 4 });
    h.publish("S/1/LWT_Setpoint", "50");
    const result = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, [encodeCommand("lwtDeviation", 2)]);
    h.publish("S/0/Deviation_Heating", "2");
    assert.equal((await result).status, "confirmed");
  });
});

describe("encodeCommand", () => {
  it("builds every command exactly like the firmware's HA templates", () => {
    assert.equal(encodeCommand("roomHeating", 20.5), "E36000000CD");
    assert.equal(encodeCommand("dhwSetpoint", 48), "E36000301E0");
    assert.equal(encodeCommand("heatingOn", 1), "E35002F01 35003101 35002D01");
    assert.equal(encodeCommand("heatingOn", 0), "E35002F00 35003100 35002D00");
    assert.equal(encodeCommand("dhwOn", 1), "E35004001 35003E01");
    assert.equal(encodeCommand("dhwBoost", 0), "E35004800 35004600");
    assert.equal(encodeCommand("presetMode", 2), "E3A004902");
    assert.equal(encodeCommand("quietMode", 1), "E3A004C01");
    assert.equal(encodeCommand("gasPrice", 1.25), "E3D001F007D");
    assert.throws(() => encodeCommand("gasPrice", 700));
  });
});

describe("commands beyond the supply setpoint", () => {
  it("refuses a room setpoint unless the Daikin is room-thermostat controlled", async () => {
    const h = setup();
    assert.equal(h.service.precheck("roomHeating", 21), "mode_unknown");
    h.publish("C/9/RT", "0");
    assert.equal(h.service.precheck("roomHeating", 21), "no_room_control");
    h.publish("C/9/RT", "1");
    assert.equal(h.service.precheck("roomHeating", 21), undefined);
    assert.equal(h.service.precheck("roomHeating", 21.3), "invalid_step");
  });

  it("follows the installer's room range", () => {
    const h = setup();
    h.publish("C/9/RT", "1");
    h.publish("F/0/3_06_A3212_Temp_Range_Room_Heating_Max", "24");
    assert.equal(h.service.precheck("roomHeating", 25), "out_of_range");
    assert.equal(h.service.precheck("roomHeating", 24), undefined);
  });

  it("refuses hot water commands on a Daikin without DHW", () => {
    const h = setup();
    assert.equal(h.service.precheck("dhwBoost", 1), "not_supported");
    h.publish("S/0/DHW_Setpoint", "48");
    assert.equal(h.service.precheck("dhwBoost", 1), undefined);
  });

  it("needs as much budget as the command takes writes", () => {
    const h = setup({ budget: 2 });
    h.publish("S/0/Altherma_On", "1");
    assert.equal(h.service.precheck("heatingOn", 0), "no_budget");
    assert.equal(h.service.precheck("quietMode", 1), undefined);
  });

  it("confirms an on/off command on the Daikin's boolean report", async () => {
    const h = setup();
    h.publish("S/0/Altherma_On", "1");
    const result = h.service.request("heatingOn", 0);
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, ["E35002F00 35003100 35002D00"]);
    h.publish("S/0/Altherma_On", "0", "c1");
    assert.equal((await result).status, "confirmed");
  });

  it("does not let another kind replace a queued change; it is busy instead", async () => {
    const h = setup();
    h.publish("C/9/RT", "1");
    const curve = h.service.request("lwtDeviation", 2);
    assert.equal(await rejection(h.service.request("quietMode", 1)), "busy");
    assert.equal(h.service.precheck("quietMode", 1), "busy");
    await h.timers.advance(1_000);
    assert.deepEqual(h.sent, [encodeCommand("lwtDeviation", 2)]);
    h.publish("S/0/Deviation_Heating", "2");
    assert.equal((await curve).status, "confirmed");
  });

  it("takes the control setting from the requesting device", async () => {
    const h = setup({ enabled: false });
    assert.equal(await rejection(h.service.request("lwtDeviation", 2)), "control_disabled");
    assert.equal(h.service.precheck("lwtDeviation", 2, { enabled: true }), undefined);
    assert.equal(h.service.status({ enabled: true }), "ready");
    assert.equal(h.service.status(), "disabled");
  });
});

describe("review findings", () => {
  function reconnected() {
    const h = setup({ deviation: 2 });
    h.registry.ingest({
      topic: "P1P2/L/P1P2MQTT/bridge0",
      payload: new TextEncoder().encode("offline"),
      receivedAt: h.timers.now,
      retained: true,
      origin: "live-client",
      connectionId: "c1",
    });
    h.publish("A/8/Control_Function", "1", "c2");
    return h;
  }

  it("confirms a write when the bridge repeats the same value after a reconnect (review: confirmation lost across sessions)", async () => {
    const h = reconnected();
    const result = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    assert.equal(h.sent.length, 1);
    h.publish("S/0/Deviation_Heating", "2", "c2");
    assert.equal((await result).status, "confirmed");
  });

  it("ends as unchanged, not as a timeout, when the Daikin already had the value (review: no republish after reconnect)", async () => {
    const h = reconnected();
    const result = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    assert.equal(h.sent.length, 1);
    await h.timers.advance(30_000);
    assert.equal((await result).status, "unchanged");
  });

  it("tells every device sharing the service when a write starts and ends (review: stale status on the other device)", async () => {
    const h = setup();
    const seen: boolean[] = [];
    const off = h.service.onPendingChange(() => seen.push(h.service.pending));
    const result = h.service.request("lwtDeviation", 2);
    await h.timers.advance(1_000);
    h.publish("S/0/Deviation_Heating", "2");
    await result;
    off();
    assert.equal(seen[0], true);
    assert.equal(seen[seen.length - 1], false);
  });
});

describe("safety review findings", () => {
  const replay = (h: ReturnType<typeof setup>, key: string, value: string) =>
    h.registry.ingest({
      topic: `${P}/${key}`,
      payload: new TextEncoder().encode(value),
      receivedAt: h.timers.now,
      retained: true,
      origin: "broker-replay",
    });

  async function outcome(h: ReturnType<typeof setup>): Promise<string> {
    const result = rejection(h.service.request("lwtDeviation", 2));
    await h.timers.advance(1_000);
    await h.timers.advance(31_000);
    return result;
  }

  it("does not write while the write budget is unknown (safety review #3)", async () => {
    const h = setup({ budget: null });
    assert.equal(await outcome(h), "state_unknown");
    assert.equal(h.sent.length, 0);
  });

  it("does not trust a replayed write budget (safety review #3)", async () => {
    const h = setup({ budget: null });
    replay(h, "S/8/Write_Budget", "5");
    assert.equal(await outcome(h), "state_unknown");
    assert.equal(h.sent.length, 0);
  });

  it("does not trust a replayed control function (safety review #3)", async () => {
    const h = setup({ control: null });
    replay(h, "A/8/Control_Function", "1");
    assert.equal(await outcome(h), "state_unknown");
    assert.equal(h.sent.length, 0);
  });
});

describe("auxiliary control (L1/L0)", () => {
  async function send(h: ReturnType<typeof setup>, value: number) {
    const result = h.service.request("auxControl", value);
    result.catch(() => undefined);
    await h.timers.advance(1_000);
    return result;
  }

  it("encodes L1 and L0", () => {
    assert.equal(encodeCommand("auxControl", 1), "L1");
    assert.equal(encodeCommand("auxControl", 0), "L0");
  });

  it("sends L1 to a bridge that is not auxiliary controller and confirms on its report", async () => {
    const h = setup({ control: 0 });
    const result = send(h, 1);
    await h.timers.advance(0);
    assert.deepEqual(h.sent, ["L1"]);
    h.publish("A/8/Control_Function", "1");
    assert.equal((await result).status, "confirmed");
  });

  it("sends L0 to switch auxiliary control off", async () => {
    const h = setup({ control: 1 });
    const result = send(h, 0);
    await h.timers.advance(0);
    assert.deepEqual(h.sent, ["L0"]);
    h.publish("A/8/Control_Function", "0");
    assert.equal((await result).status, "confirmed");
  });

  it("needs no write budget", async () => {
    const h = setup({ control: 0, budget: 0 });
    assert.equal(h.service.precheck("auxControl", 1), undefined);
    void send(h, 1).catch(() => undefined);
    await h.timers.advance(0);
    assert.deepEqual(h.sent, ["L1"]);
  });

  it("sends nothing when the bridge already reports the requested mode", async () => {
    const h = setup({ control: 1 });
    assert.equal((await send(h, 1)).status, "unchanged");
    assert.equal(h.sent.length, 0);
  });

  it("is refused while control is turned off in the device settings", async () => {
    const h = setup({ control: 0, enabled: false });
    assert.equal(await rejection(h.service.request("auxControl", 1)), "control_disabled");
    assert.equal(h.sent.length, 0);
  });

  it("is refused while the bridge's mode is only known from a replay", async () => {
    const h = setup({ control: null });
    h.registry.ingest({
      topic: `${P}/A/8/Control_Function`,
      payload: new TextEncoder().encode("0"),
      receivedAt: h.timers.now,
      retained: true,
      origin: "broker-replay",
    });
    assert.equal(await rejection(send(h, 1)), "state_unknown");
    assert.equal(h.sent.length, 0);
  });

  it("times out when the bridge does not report the new mode", async () => {
    const h = setup({ control: 0 });
    const result = rejection(h.service.request("auxControl", 1));
    await h.timers.advance(1_000);
    await h.timers.advance(31_000);
    assert.equal(await result, "timeout");
    assert.deepEqual(h.sent, ["L1"]);
  });
});
