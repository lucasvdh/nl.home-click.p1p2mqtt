import type { DiscoveryConfig } from "./types";

type Json = Record<string, unknown>;

function str(config: Json, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = config[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function num(config: Json, key: string): number | undefined {
  const value = config[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// Home Assistant's "~" abbreviation: a topic starting or ending with "~" is relative to the base topic.
function expandBase(topic: string | undefined, base: string | undefined): string | undefined {
  if (topic === undefined || base === undefined) return topic;
  if (topic.startsWith("~")) return base + topic.slice(1);
  if (topic.endsWith("~")) return topic.slice(0, -1) + base;
  return topic;
}

export function parseDiscoveryConfig(json: unknown): DiscoveryConfig | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const config = json as Json;
  const base = str(config, "~");
  const options = config.options ?? config.ops;
  const result: DiscoveryConfig = {
    name: str(config, "name"),
    stateTopic: expandBase(str(config, "stat_t", "state_topic"), base),
    unit: str(config, "unit_of_meas", "unit_of_measurement"),
    deviceClass: str(config, "dev_cla", "device_class"),
    options: Array.isArray(options) && options.every((o) => typeof o === "string") ? options : undefined,
    min: num(config, "min"),
    max: num(config, "max"),
    step: num(config, "step"),
  };
  for (const key of Object.keys(result) as Array<keyof DiscoveryConfig>) {
    if (result[key] === undefined) delete result[key];
  }
  return result;
}
