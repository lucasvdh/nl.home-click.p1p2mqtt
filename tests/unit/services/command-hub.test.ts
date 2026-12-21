import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Route } from "../../../lib/mqtt/transport";
import { CommandHub } from "../../../lib/services/command-hub";
import type { CommandService } from "../../../lib/services/command-service";

const A: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const B: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge1" };

function fakeHub() {
  const created: { route: Route; disposed: boolean }[] = [];
  const hub = new CommandHub((route) => {
    const entry = { route, disposed: false };
    created.push(entry);
    return { dispose: () => (entry.disposed = true) } as unknown as CommandService;
  });
  return { hub, created };
}

describe("CommandHub", () => {
  it("gives the heat pump and the thermostat of one installation the same service", () => {
    const { hub, created } = fakeHub();
    const heatpump = hub.acquire(A);
    const thermostat = hub.acquire({ ...A });
    assert.equal(heatpump.service, thermostat.service);
    assert.notEqual(hub.acquire(B).service, heatpump.service);
    assert.equal(created.length, 2);
  });

  it("disposes the service only when the last device lets go, and ignores a double release", () => {
    const { hub, created } = fakeHub();
    const heatpump = hub.acquire(A);
    const thermostat = hub.acquire(A);
    heatpump.release();
    heatpump.release();
    assert.equal(created[0].disposed, false);
    thermostat.release();
    assert.equal(created[0].disposed, true);
    hub.acquire(A);
    assert.equal(created.length, 2);
  });
});
