import { readFileSync } from "node:fs";

export interface ScenarioHeader {
  fixture: string;
  /** Synthetic fixtures are written by hand; captures from a physical bridge live in tests/fixtures/captured. */
  synthetic: boolean;
  firmware: string;
  source: string;
  note?: string;
}

export type ScenarioEvent =
  | { at: number; topic: string; payload: string; retain?: boolean }
  | { at: number; action: "connect" | "disconnect" | "silence" };

export interface Scenario {
  header: ScenarioHeader;
  events: ScenarioEvent[];
}

export function parseScenario(text: string): Scenario {
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("//"));
  if (lines.length === 0) throw new Error("empty scenario");
  const header = JSON.parse(lines[0]) as ScenarioHeader;
  if (typeof header.fixture !== "string" || typeof header.synthetic !== "boolean") {
    throw new Error("first line must be a header with fixture and synthetic");
  }
  const events = lines.slice(1).map((line, i) => {
    const event = JSON.parse(line) as ScenarioEvent;
    if (typeof event.at !== "number" || event.at < 0) throw new Error(`line ${i + 2}: "at" must be a non-negative number`);
    return event;
  });
  for (let i = 1; i < events.length; i++) {
    if (events[i].at < events[i - 1].at) throw new Error(`line ${i + 2}: events must be in time order`);
  }
  return { header, events };
}

export function loadScenario(path: string): Scenario {
  return parseScenario(readFileSync(path, "utf8"));
}
