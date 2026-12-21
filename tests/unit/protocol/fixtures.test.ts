import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { routeKey } from "../../../lib/mqtt/transport";
import { parseMessage } from "../../../lib/protocol/topic-parser";
import type { ParsedMessage } from "../../../lib/protocol/types";
import { loadScenario } from "../../../simulator/scenario";

const FIXTURES = join(__dirname, "..", "..", "..", "..", "tests", "fixtures", "synthetic");

function parseAll(file: string): ParsedMessage[] {
  const scenario = loadScenario(join(FIXTURES, file));
  assert.equal(scenario.header.synthetic, true);
  return scenario.events.flatMap((e) => ("topic" in e ? [parseMessage(e.topic, new TextEncoder().encode(e.payload))] : []));
}

describe("synthetic fixtures", () => {
  it("handoff example: three parameters of one route", () => {
    const parsed = parseAll("handoff-example.jsonl");
    assert.ok(parsed.every((p) => p.kind === "parameter"));
    const params = parsed.flatMap((p) => (p.kind === "parameter" ? [p] : []));
    assert.deepEqual(new Set(params.map((p) => routeKey(p.route))), new Set(["P1P2MQTT/bridge0"]));
    assert.equal(new Set(params.map((p) => `${p.ref.category}/${p.ref.source}/${p.ref.key}`)).size, 3);
  });

  it("hybrid startup: only raw packets are ignored", () => {
    const parsed = parseAll("hybrid-startup.jsonl");
    const ignored = parsed.flatMap((p) => (p.kind === "ignored" ? [p.reason] : []));
    assert.deepEqual(ignored, ["raw_packets"]);
    const kinds = new Set(parsed.map((p) => p.kind));
    for (const kind of ["parameter", "status", "availability", "address", "discovery"]) assert.ok(kinds.has(kind as ParsedMessage["kind"]), kind);
    const routes = new Set(parsed.flatMap((p) => (p.kind === "ignored" ? [] : [routeKey(p.route)])));
    assert.deepEqual(routes, new Set(["P1P2MQTT/bridge0"]));
  });

  it("meter input: never a bridge route", () => {
    const parsed = parseAll("meter-input.jsonl");
    assert.ok(parsed.every((p) => p.kind === "ignored" && p.reason === "meter_input"));
  });
});
