import { createServer, type Server, type Socket } from "node:net";
import { Duplex, PassThrough } from "node:stream";

import Aedes, { type AedesPublishPacket, type AuthenticateError, type Client } from "aedes";

import { BrokerError, NotConnectedError } from "../errors";
import { type Clock, type Log, NODE_TIMERS, type TimerHost } from "../timer-host";
import { canPublish, canSubscribe } from "./broker-acl";
import { type BrokerCredentials, credentialsMatch, redact } from "./credentials";
import { PacketSizeGuard } from "./packet-guard";
import type { Incoming, LinkEvent, Route, Transport } from "./transport";
import { routeKey } from "./transport";

export const DEFAULT_BROKER_PORT = 1883;

const ROUTE_NAME = /^[^/#+\s]{1,64}$/;
const BAD_USERNAME_OR_PASSWORD = 4;
const SERVER_UNAVAILABLE = 3;
const RESEND_TOPIC = "homeassistant/status";

export interface EmbeddedBrokerOptions {
  port: number;
  host?: string;
  credentials: BrokerCredentials;
  clock: Clock;
  log?: Log;
  maxClients?: number;
  closeTimeoutMs?: number;
  /** The firmware overwrites a resend request that arrives while it is still finishing its connect. */
  resendDelayMs?: number;
  timers?: TimerHost;
}

interface Connection {
  connectionId: string;
  username: string;
  routes: Map<string, Route>;
  resendTimer?: NodeJS.Timeout;
}

export function routeFromTopic(topic: string): Route | undefined {
  const s = topic.split("/");
  if (s[0] !== "P1P2" || s[1] === undefined || s[1] === "W") return undefined;
  if (s[1] === "P" && s[2] === "meter") return undefined;
  const [deviceName, bridgeName] = [s[2], s[3]];
  if (!deviceName || !bridgeName || !ROUTE_NAME.test(deviceName) || !ROUTE_NAME.test(bridgeName)) return undefined;
  return { deviceName, bridgeName };
}

export class EmbeddedBroker implements Transport {
  readonly mode = "embedded" as const;

  private readonly options: Required<Omit<EmbeddedBrokerOptions, "log">> & { log: Log };
  private broker: Aedes | undefined;
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  private readonly connections = new Map<Client, Connection>();
  // Outlives the connection: aedes publishes a client's will after it left the connection list.
  private readonly knownClients = new WeakMap<Client, Connection>();
  private readonly messageListeners = new Set<(message: Incoming) => void>();
  private readonly linkListeners = new Set<(event: LinkEvent) => void>();
  private connectionCounter = 0;
  private accepting = false;
  private stopping: Promise<void> | undefined;

  constructor(options: EmbeddedBrokerOptions) {
    this.options = {
      host: "0.0.0.0",
      maxClients: 8,
      closeTimeoutMs: 3000,
      resendDelayMs: 5000,
      timers: NODE_TIMERS,
      log: () => undefined,
      ...options,
    };
  }

  get listening(): boolean {
    return this.accepting && this.server?.listening === true;
  }

  boundPort(): number | undefined {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : undefined;
  }

  clientCount(): number {
    return this.connections.size;
  }

  onMessage(listener: (message: Incoming) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onLink(listener: (event: LinkEvent) => void): () => void {
    this.linkListeners.add(listener);
    return () => this.linkListeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.broker) return;
    this.emitLink({ state: "connecting" });

    const broker = this.createAedes();
    const server = createServer((socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
      socket.on("error", () => undefined);
      broker.handle(guarded(socket));
    });
    // Counts raw sockets too: Aedes only checks maxClients after a CONNECT has been parsed.
    server.maxConnections = this.options.maxClients * 2;

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => reject(err);
        server.once("error", onError);
        server.listen(this.options.port, this.options.host, () => {
          server.off("error", onError);
          resolve();
        });
      });
    } catch (err) {
      await new Promise<void>((resolve) => broker.close(() => resolve()));
      const brokerError = toBrokerError(err, this.options.port);
      this.emitLink({ state: "offline", reason: brokerError.code });
      throw brokerError;
    }

    server.on("error", (err) => {
      this.options.log("[broker] server error", err);
      this.emitLink({ state: "offline", reason: "server_error" });
    });
    this.broker = broker;
    this.server = server;
    this.accepting = true;
    this.options.log("[broker] listening on port", this.boundPort());
    this.emitLink({ state: "online" });
  }

  async stop(): Promise<void> {
    this.stopping ??= this.shutdown().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  async sendCommand(route: Route, payload: Uint8Array): Promise<void> {
    const broker = this.broker;
    if (!broker || !this.accepting) throw new NotConnectedError("embedded broker is not running");
    if (!ROUTE_NAME.test(route.deviceName) || !ROUTE_NAME.test(route.bridgeName)) {
      throw new Error(`invalid route ${routeKey(route)}`);
    }
    const topic = `P1P2/W/${route.deviceName}/${route.bridgeName}`;
    await new Promise<void>((resolve, reject) => {
      broker.publish(
        // QoS 0: with QoS 1 a persistent session would deliver an unacknowledged write again after a reconnect.
        { cmd: "publish", topic, payload: Buffer.from(payload), qos: 0, retain: false, dup: false },
        (err?: Error) => (err ? reject(err) : resolve()),
      );
    });
  }

  private createAedes(): Aedes {
    const { credentials, log, maxClients } = this.options;
    const broker = new Aedes({
      preConnect: (_client, _packet, callback) => {
        callback(null, this.accepting && this.connections.size < maxClients);
      },
      authenticate: (client, username, password, done) => {
        if (!credentialsMatch(credentials, username, password)) {
          log("[broker] login refused for client", redact(client.id));
          const error = new Error("bad username or password") as AuthenticateError;
          (error as { returnCode: number }).returnCode = BAD_USERNAME_OR_PASSWORD;
          done(error, false);
          return;
        }
        if (!this.accepting) {
          const error = new Error("broker stopping") as AuthenticateError;
          (error as { returnCode: number }).returnCode = SERVER_UNAVAILABLE;
          done(error, false);
          return;
        }
        const connection: Connection = {
          connectionId: `${client.id}#${++this.connectionCounter}`,
          username: username ?? "",
          routes: new Map(),
        };
        this.connections.set(client, connection);
        this.knownClients.set(client, connection);
        done(null, true);
      },
      authorizePublish: (client, packet, callback) => {
        if (!client) return callback(null);
        const decision = canPublish("bridge", packet.topic);
        if (decision.allowed) return callback(null);
        log("[broker] publish refused", packet.topic, decision.reason, redact(client.id));
        callback(new Error(decision.reason ?? "publish not allowed"));
      },
      authorizeSubscribe: (client, subscription, callback) => {
        const decision = canSubscribe("bridge", subscription.topic);
        if (decision.allowed) return callback(null, subscription);
        log("[broker] subscribe refused", subscription.topic, decision.reason, redact(client.id));
        callback(null, null);
      },
    });

    broker.on("publish", (packet, client) => this.onPublish(packet, client));
    broker.on("subscribe", (subscriptions, client) => {
      if (subscriptions.some((s) => s.topic === RESEND_TOPIC)) this.scheduleResendRequest(client);
    });
    broker.on("clientDisconnect", (client) => this.onClientGone(client, "client_disconnected"));
    broker.on("clientError", (client) => this.onClientGone(client, "client_error"));
    return broker;
  }

  /** After a reconnect the bridge only publishes changes; it resends everything when it sees Home Assistant come online. */
  private scheduleResendRequest(client: Client): void {
    const connection = this.connections.get(client);
    if (!connection || connection.resendTimer) return;
    connection.resendTimer = this.options.timers.setTimeout(() => {
      if (!this.accepting || !this.connections.has(client)) return;
      client.publish(
        { cmd: "publish", topic: RESEND_TOPIC, payload: Buffer.from("online"), qos: 0, retain: false, dup: false },
        (err?: Error) => this.options.log("[broker] resend request", err ? "failed" : "sent", redact(client.id)),
      );
    }, this.options.resendDelayMs);
  }

  private onPublish(packet: AedesPublishPacket, client: Client | null): void {
    if (!client) return;
    const connection = this.knownClients.get(client);
    if (!connection) return;

    const route = routeFromTopic(packet.topic);
    if (route && this.connections.has(client)) {
      const key = routeKey(route);
      if (!connection.routes.has(key)) {
        connection.routes.set(key, route);
        this.emitLink({ state: "online", route, connectionId: connection.connectionId });
      }
    }

    const payload = typeof packet.payload === "string" ? Buffer.from(packet.payload, "utf8") : packet.payload;
    const message: Incoming = {
      topic: packet.topic,
      payload: new Uint8Array(payload),
      receivedAt: this.options.clock(),
      retained: packet.retain === true,
      origin: "live-client",
      principal: connection.username,
      connectionId: connection.connectionId,
    };
    for (const listener of [...this.messageListeners]) {
      try {
        listener(message);
      } catch (err) {
        this.options.log("[broker] message listener failed", err);
      }
    }
  }

  private onClientGone(client: Client, reason: string): void {
    const connection = this.connections.get(client);
    if (!connection) return;
    this.connections.delete(client);
    this.options.timers.clearTimeout(connection.resendTimer);
    for (const route of connection.routes.values()) {
      this.emitLink({ state: "offline", route, connectionId: connection.connectionId, reason });
    }
  }

  private emitLink(event: LinkEvent): void {
    for (const listener of [...this.linkListeners]) {
      try {
        listener(event);
      } catch (err) {
        this.options.log("[broker] link listener failed", err);
      }
    }
  }

  private async shutdown(): Promise<void> {
    this.accepting = false;
    const broker = this.broker;
    const server = this.server;
    if (!broker && !server) return;

    const closeServer = server
      ? new Promise<void>((resolve) => server.close(() => resolve()))
      : Promise.resolve();
    const closeBroker = broker ? new Promise<void>((resolve) => broker.close(() => resolve())) : Promise.resolve();

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.options.closeTimeoutMs);
    });
    await Promise.race([closeBroker, deadline]);
    clearTimeout(timer);

    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    for (const client of [...this.connections.keys()]) this.onClientGone(client, "broker_stopped");
    await closeServer;

    this.broker = undefined;
    this.server = undefined;
    this.options.log("[broker] stopped");
    this.emitLink({ state: "offline", reason: "stopped" });
  }
}

function toBrokerError(err: unknown, port: number): BrokerError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EADDRINUSE") return new BrokerError("port_in_use", `port ${port} is in use`, { cause: err });
  if (code === "EACCES") return new BrokerError("port_denied", `port ${port} is not allowed`, { cause: err });
  return new BrokerError("listen_failed", `could not listen on port ${port}`, { cause: err });
}

/** A CONNECT is a few hundred bytes; P1P2MQTT's largest messages (discovery configs) stay well below 64 KB. */
const PACKET_LIMITS = { firstPacketMax: 4 * 1024, packetMax: 64 * 1024 };

function guarded(socket: Socket): Duplex {
  const guard = new PacketSizeGuard(PACKET_LIMITS);
  const inbound = new PassThrough();
  socket.on("data", (chunk: Buffer) => {
    if (!guard.push(chunk)) {
      socket.destroy();
      return;
    }
    if (!inbound.write(chunk)) socket.pause();
  });
  inbound.on("drain", () => socket.resume());
  socket.on("end", () => inbound.end());
  const connection = Duplex.from({ readable: inbound, writable: socket });
  socket.on("close", () => connection.destroy());
  connection.on("close", () => socket.destroy());
  connection.on("error", () => undefined);
  return connection;
}
