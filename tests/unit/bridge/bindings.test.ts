import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Binding } from "../../../lib/bridge/bindings";
import { Bindings } from "../../../lib/bridge/bindings";

const A = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };
const B = { deviceName: "P1P2MQTT", bridgeName: "bridge1" };

function memoryStore(initial: unknown = undefined) {
  let saved: unknown = initial;
  let writes = 0;
  return {
    store: { load: () => saved, save: (b: Binding[]) => ((saved = JSON.parse(JSON.stringify(b))), writes++) },
    saved: () => saved,
    writes: () => writes,
  };
}

describe("Bindings", () => {
  it("binds a route once and reuses the installation id after a restart", () => {
    const mem = memoryStore();
    let n = 0;
    const first = new Bindings(mem.store).bind(A, 1, () => `id-${++n}`);
    const again = new Bindings(mem.store).bind(A, 2, () => `id-${++n}`);
    assert.equal(first.installationId, "id-1");
    assert.equal(again.installationId, "id-1");
    assert.equal(mem.writes(), 1);
  });

  it("moves an installation to a new route and keeps its id", () => {
    const bindings = new Bindings(memoryStore().store);
    const { installationId } = bindings.bind(A, 1, () => "x");
    bindings.rebind(installationId, B, 2);
    assert.equal(bindings.byRoute(A), undefined);
    assert.equal(bindings.byRoute(B)?.installationId, "x");
  });

  it("refuses to steal a route that belongs to another installation", () => {
    const bindings = new Bindings(memoryStore().store);
    bindings.bind(A, 1, () => "x");
    bindings.bind(B, 1, () => "y");
    assert.throws(() => bindings.rebind("y", A, 2));
    assert.equal(bindings.byRoute(B)?.installationId, "y");
  });

  it("releases idempotently", () => {
    const mem = memoryStore();
    const bindings = new Bindings(mem.store);
    bindings.bind(A, 1, () => "x");
    bindings.release("x");
    bindings.release("x");
    assert.deepEqual(bindings.all(), []);
    assert.equal(mem.writes(), 2);
  });

  it("drops malformed stored entries", () => {
    const bindings = new Bindings(memoryStore([{ installationId: 3 }, { installationId: "ok", route: A, boundAt: 1 }, "x"]).store);
    assert.equal(bindings.all().length, 1);
  });

  it("migrates a version 1 binding without holders to one held by the heat pump", () => {
    const bindings = new Bindings(memoryStore([{ installationId: "old", route: A, boundAt: 1 }]).store);
    assert.deepEqual(bindings.byInstallation("old")?.holders, ["heatpump"]);
  });

  it("keeps the binding while the thermostat still uses the installation", () => {
    const mem = memoryStore();
    const bindings = new Bindings(mem.store);
    bindings.claim("i1", A, "heatpump", 1);
    bindings.claim("i1", A, "thermostat", 2);
    bindings.claim("i1", A, "thermostat", 3);
    assert.deepEqual(bindings.byInstallation("i1")?.holders, ["heatpump", "thermostat"]);
    bindings.unclaim("i1", "heatpump");
    assert.equal(bindings.byRoute(A)?.installationId, "i1");
    bindings.unclaim("i1", "thermostat");
    assert.equal(bindings.byRoute(A), undefined);
    assert.deepEqual(mem.saved(), []);
  });

  it("refuses to claim a route that belongs to another installation", () => {
    const bindings = new Bindings(memoryStore().store);
    bindings.claim("i1", A, "heatpump", 1);
    assert.throws(() => bindings.claim("i2", A, "thermostat", 2));
    assert.deepEqual(bindings.byInstallation("i1")?.holders, ["heatpump"]);
  });
});
