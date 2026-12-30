import { randomBytes } from "node:crypto";

import type { BrokerCredentials } from "./mqtt/credentials";
import { BRIDGE_DEFAULT_CREDENTIALS, isCredentials } from "./mqtt/credentials";
import { DEFAULT_BROKER_PORT } from "./mqtt/embedded-broker";

export interface ExternalBrokerSettings {
  host: string;
  port: number;
  username?: string;
  password?: string;
  tls: boolean;
  /** Stable and unique per Homey, so two Homeys on one broker don't kick each other off. */
  clientId: string;
}

/** "off": Homey runs no broker and connects to none, which leaves the port free for another app. */
export type BrokerMode = "embedded" | "external" | "off";

export interface BrokerConfig {
  mode: BrokerMode;
  /** The embedded broker's port and credentials are kept in the other modes, so switching back needs no bridge change. */
  port: number;
  credentials: BrokerCredentials;
  external?: ExternalBrokerSettings;
}

const MAX_FIELD_LENGTH = 256;
const HOST = /^[A-Za-z0-9.\-:[\]]{1,253}$/;

export function isValidPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function optionalText(value: unknown): string | undefined | null {
  if (value === undefined || value === null || value === "") return undefined;
  return typeof value === "string" && value.length <= MAX_FIELD_LENGTH ? value : null;
}

export function newClientId(): string {
  return `homey-p1p2mqtt-${randomBytes(4).toString("hex")}`;
}

export type ExternalInputError = "host" | "port" | "username" | "password";

/** Validates what the user typed; the host is a bare name or IP address, without scheme or path. */
export function parseExternalInput(
  raw: unknown,
  clientId: string,
): { ok: true; value: ExternalBrokerSettings } | { ok: false; error: ExternalInputError } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const host = typeof r.host === "string" ? r.host.trim() : "";
  if (!HOST.test(host)) return { ok: false, error: "host" };
  const port = typeof r.port === "string" ? Number(r.port) : r.port;
  if (!isValidPort(port)) return { ok: false, error: "port" };
  const username = optionalText(r.username);
  if (username === null) return { ok: false, error: "username" };
  const password = optionalText(r.password);
  if (password === null) return { ok: false, error: "password" };
  return { ok: true, value: { host, port, username, password, tls: r.tls === true, clientId } };
}

function parseExternal(raw: unknown): ExternalBrokerSettings | undefined {
  const e = raw as Partial<ExternalBrokerSettings> | null;
  if (!e || typeof e.clientId !== "string") return undefined;
  const parsed = parseExternalInput(e, e.clientId);
  return parsed.ok ? parsed.value : undefined;
}

function parseBrokerConfig(raw: unknown): BrokerConfig | undefined {
  const c = raw as Partial<BrokerConfig> | null;
  if (!c || (c.mode !== "embedded" && c.mode !== "external" && c.mode !== "off") || !isValidPort(c.port) || !isCredentials(c.credentials)) return undefined;
  const external = parseExternal(c.external);
  if (c.mode === "external" && !external) return { mode: "embedded", port: c.port, credentials: { ...c.credentials } };
  return { mode: c.mode, port: c.port, credentials: { ...c.credentials }, ...(external ? { external } : {}) };
}

/** Returns the stored config, or creates one; stored credentials are never replaced, so a configured bridge keeps working. */
export function loadOrCreateBrokerConfig(
  raw: unknown,
  save: (config: BrokerConfig) => void,
  create: () => BrokerCredentials = () => ({ ...BRIDGE_DEFAULT_CREDENTIALS }),
): BrokerConfig {
  const existing = parseBrokerConfig(raw);
  if (existing) return existing;
  const config: BrokerConfig = { mode: "embedded", port: DEFAULT_BROKER_PORT, credentials: create() };
  save(config);
  return config;
}
