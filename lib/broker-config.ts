import type { BrokerCredentials } from "./mqtt/credentials";
import { generateCredentials, isCredentials } from "./mqtt/credentials";
import { DEFAULT_BROKER_PORT } from "./mqtt/embedded-broker";

export interface EmbeddedBrokerConfig {
  mode: "embedded";
  port: number;
  credentials: BrokerCredentials;
}

export type BrokerConfig = EmbeddedBrokerConfig;

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseBrokerConfig(raw: unknown): BrokerConfig | undefined {
  const c = raw as Partial<EmbeddedBrokerConfig> | null;
  if (!c || c.mode !== "embedded" || !isValidPort(c.port) || !isCredentials(c.credentials)) return undefined;
  return { mode: "embedded", port: c.port, credentials: { ...c.credentials } };
}

/** Returns the stored config, or creates one; credentials are generated once and then reused, so the bridge keeps working. */
export function loadOrCreateBrokerConfig(
  raw: unknown,
  save: (config: BrokerConfig) => void,
  create: () => BrokerCredentials = generateCredentials,
): BrokerConfig {
  const existing = parseBrokerConfig(raw);
  if (existing) return existing;
  const config: BrokerConfig = { mode: "embedded", port: DEFAULT_BROKER_PORT, credentials: create() };
  save(config);
  return config;
}
