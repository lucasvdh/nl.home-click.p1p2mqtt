import mqtt, { type IClientOptions, type MqttClient } from "mqtt";

import type { ExternalBrokerSettings } from "../broker-config";
import { BrokerError, type BrokerErrorCode, NotConnectedError } from "../errors";
import type { Clock, Log, TimerHost } from "../timer-host";
import type { Incoming, LinkEvent, Route, Transport } from "./transport";

/** Least privilege: values, availability and status. Never raw packets (R) or other commands (W). */
export const EXTERNAL_SUBSCRIPTIONS: Record<string, { qos: 0 | 1 }> = {
  "P1P2/P/#": { qos: 0 },
  "P1P2/L/#": { qos: 1 },
  "P1P2/S/#": { qos: 0 },
};

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_BACKOFF_MIN_MS = 1_000;
const DEFAULT_BACKOFF_MAX_MS = 60_000;
const ROUTE_NAME = /^[^/#+\s]{1,64}$/;

export interface ExternalBrokerOptions {
  settings: ExternalBrokerSettings;
  clock: Clock;
  timers: TimerHost;
  log?: Log;
  connectTimeoutMs?: number;
  backoffMinMs?: number;
  backoffMaxMs?: number;
  random?: () => number;
}

export function errorCodeFor(err: unknown): BrokerErrorCode {
  const code = (err as { code?: unknown } | null)?.code;
  // Mosquitto and aedes answer a wrong password with 5 (not authorized) as often as with 4.
  if (code === 4 || code === 5) return "auth_failed";
  if (typeof code === "string") {
    if (/CERT|SSL|TLS|SELF_SIGNED|VERIFY/i.test(code)) return "tls_failed";
    if (code === "ETIMEDOUT") return "connect_timeout";
    return "unreachable";
  }
  return "unreachable";
}

function clientOptions(settings: ExternalBrokerSettings, connectTimeout: number): IClientOptions {
  return {
    protocol: settings.tls ? "mqtts" : "mqtt",
    host: settings.host,
    port: settings.port,
    clientId: settings.clientId,
    username: settings.username,
    password: settings.password,
    protocolVersion: 4,
    clean: true,
    connectTimeout,
    reconnectPeriod: 0,
    resubscribe: false,
    queueQoSZero: false,
    rejectUnauthorized: true,
  };
}

/** Connects, subscribes and disconnects once, so a typo never replaces a working broker. */
export function testExternalBroker(settings: ExternalBrokerSettings, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect({ ...clientOptions(settings, timeoutMs), clientId: `${settings.clientId}-test` });
    let lastError: unknown;
    let settled = false;
    const finish = (err?: BrokerError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.end(true);
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(() => finish(new BrokerError("connect_timeout", "test timed out")), timeoutMs + 1_000);
    client.on("error", (err) => (lastError = err));
    client.on("close", () => finish(new BrokerError(lastError ? errorCodeFor(lastError) : "unreachable", "test failed", { cause: lastError })));
    client.on("connect", () => {
      client.subscribe(EXTERNAL_SUBSCRIPTIONS, (err, granted) => {
        const refused = granted?.some((g) => g.qos === 128);
        finish(err || refused ? new BrokerError("not_authorized", "subscribe refused", { cause: err }) : undefined);
      });
    });
  });
}

/** MQTT.js client for an existing broker. Opens no listener, keeps no durable session and never queues commands. */
export class ExternalBroker implements Transport {
  readonly mode = "external" as const;

  private client: MqttClient | undefined;
  private readonly messageListeners = new Set<(message: Incoming) => void>();
  private readonly linkListeners = new Set<(event: LinkEvent) => void>();
  private reconnectTimer: NodeJS.Timeout | undefined;
  private attempt = 0;
  private stopped = false;
  private subscribed = false;
  private lastErrorCode: BrokerErrorCode | undefined;
  private readonly log: Log;

  constructor(private readonly options: ExternalBrokerOptions) {
    this.log = options.log ?? (() => undefined);
  }

  get connected(): boolean {
    return this.client?.connected === true && this.subscribed;
  }

  get lastError(): BrokerErrorCode | undefined {
    return this.lastErrorCode;
  }

  onMessage(listener: (message: Incoming) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onLink(listener: (event: LinkEvent) => void): () => void {
    this.linkListeners.add(listener);
    return () => this.linkListeners.delete(listener);
  }

  /** Resolves after the first attempt; on failure it keeps retrying with back-off and reports the reason through `lastError`. */
  start(): Promise<void> {
    if (this.client) return Promise.resolve();
    this.emitLink({ state: "connecting" });
    const { settings } = this.options;
    const client = mqtt.connect(clientOptions(settings, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS));
    this.client = client;
    return new Promise((resolve) => {
      let first = true;
      const settleFirst = () => {
        if (!first) return;
        first = false;
        resolve();
      };
      client.on("connect", () => {
        this.subscribed = false;
        this.attempt = 0;
        this.lastErrorCode = undefined;
        this.log("[external] connected");
        client.subscribe(EXTERNAL_SUBSCRIPTIONS, (err, granted) => {
          if (err || !granted || granted.some((g) => g.qos === 128)) {
            this.lastErrorCode = "not_authorized";
            this.log("[external] subscribe refused");
            this.emitLink({ state: "offline", reason: "not_authorized" });
          } else {
            this.subscribed = true;
            this.emitLink({ state: "online" });
          }
          settleFirst();
        });
      });
      client.on("error", (err) => {
        this.lastErrorCode = errorCodeFor(err);
        this.log("[external] connection error:", this.lastErrorCode);
      });
      client.on("close", () => {
        this.subscribed = false;
        if (this.stopped) return;
        this.lastErrorCode ??= "unreachable";
        this.emitLink({ state: "offline", reason: this.lastErrorCode });
        this.scheduleReconnect();
        settleFirst();
      });
      client.on("message", (topic, payload, packet) => this.onPublish(topic, payload, packet.retain === true));
    });
  }

  /** QoS 0 on purpose: a QoS 1 publish lost in a disconnect would be resent by MQTT.js after reconnecting, an automatic retry. */
  sendCommand(route: Route, payload: Uint8Array): Promise<void> {
    const client = this.client;
    if (!client?.connected || this.stopped) return Promise.reject(new NotConnectedError("external broker not connected"));
    if (!ROUTE_NAME.test(route.deviceName) || !ROUTE_NAME.test(route.bridgeName)) {
      return Promise.reject(new BrokerError("invalid_settings", "invalid route"));
    }
    const topic = `P1P2/W/${route.deviceName}/${route.bridgeName}`;
    return new Promise((resolve, reject) => {
      client.publish(topic, Buffer.from(payload), { qos: 0, retain: false }, (err) => (err ? reject(err) : resolve()));
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.options.timers.clearTimeout(this.reconnectTimer);
    const client = this.client;
    if (client) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        client.end(true, {}, () => {
          clearTimeout(timer);
          resolve();
        });
      });
      client.removeAllListeners();
    }
    this.emitLink({ state: "offline", reason: "stopped" });
  }

  private scheduleReconnect(): void {
    this.options.timers.clearTimeout(this.reconnectTimer);
    const min = this.options.backoffMinMs ?? DEFAULT_BACKOFF_MIN_MS;
    const max = this.options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    const base = Math.min(max, min * 2 ** this.attempt);
    const delay = Math.round(base / 2 + (this.options.random ?? Math.random)() * (base / 2));
    this.attempt += 1;
    this.reconnectTimer = this.options.timers.setTimeout(() => {
      if (this.stopped || !this.client) return;
      this.emitLink({ state: "connecting" });
      this.client.reconnect();
    }, delay);
  }

  private onPublish(topic: string, payload: Buffer, retained: boolean): void {
    if (topic.startsWith("P1P2/W") || topic.startsWith("P1P2/R")) return;
    // MQTT 3.1.1: the retain flag is only set on a replay to a new subscription, never on a live forward.
    const message: Incoming = {
      topic,
      payload: new Uint8Array(payload),
      receivedAt: this.options.clock(),
      retained,
      origin: retained ? "broker-replay" : "live-client",
    };
    for (const listener of this.messageListeners) listener(message);
  }

  private emitLink(event: LinkEvent): void {
    for (const listener of this.linkListeners) listener(event);
  }
}
