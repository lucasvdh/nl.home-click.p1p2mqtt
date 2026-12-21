import Homey from "homey";

import type { AppServices } from "./lib/app-accessor";
import type { BrokerInfo, BrokerStatus } from "./lib/app-services";
import { Bindings } from "./lib/bridge/bindings";
import { BridgeRegistry } from "./lib/bridge/registry";
import type { BrokerConfig } from "./lib/broker-config";
import { loadOrCreateBrokerConfig } from "./lib/broker-config";
import { BrokerError, NotConnectedError } from "./lib/errors";
import { EmbeddedBroker } from "./lib/mqtt/embedded-broker";
import type { Route, Transport } from "./lib/mqtt/transport";
import { routeKey } from "./lib/mqtt/transport";
import { CommandHub } from "./lib/services/command-hub";
import { CommandService } from "./lib/services/command-service";
import { SETTINGS } from "./lib/settings-keys";

class P1P2MqttApp extends Homey.App implements AppServices {
  registry!: BridgeRegistry;
  bindings!: Bindings;
  commands!: CommandHub;
  private broker: EmbeddedBroker | undefined;
  private config!: BrokerConfig;
  private startError: BrokerError | undefined;

  async onInit(): Promise<void> {
    this.registry = new BridgeRegistry({ clock: Date.now, log: this.log.bind(this) });
    this.bindings = new Bindings({
      load: () => this.homey.settings.get(SETTINGS.BINDINGS) as unknown,
      save: (bindings) => this.homey.settings.set(SETTINGS.BINDINGS, bindings),
    });
    this.commands = new CommandHub(
      (route) =>
        new CommandService({
          route,
          registry: this.registry,
          transport: this.commandTransport,
          timers: this.homey,
          clock: Date.now,
          log: this.log.bind(this),
        }),
    );
    this.config = loadOrCreateBrokerConfig(this.homey.settings.get(SETTINGS.BROKER), (config) =>
      this.homey.settings.set(SETTINGS.BROKER, config),
    );
    void this.startBroker().catch((err) => this.error("[broker] start failed", err));
  }

  private async startBroker(): Promise<void> {
    const broker = new EmbeddedBroker({
      port: this.config.port,
      credentials: this.config.credentials,
      clock: Date.now,
      log: this.log.bind(this),
    });
    this.registry.attach(broker);
    this.broker = broker;
    try {
      await broker.start();
      this.startError = undefined;
      this.log("[broker] listening on port", broker.boundPort());
    } catch (err) {
      this.startError = err instanceof BrokerError ? err : new BrokerError("listen_failed", "start failed", { cause: err });
      this.error("[broker] could not listen on port", this.config.port, this.startError.code);
    }
  }

  readonly commandTransport: Pick<Transport, "sendCommand"> = {
    sendCommand: (route: Route, payload: Uint8Array) => {
      if (!this.broker) return Promise.reject(new NotConnectedError("broker not started"));
      return this.broker.sendCommand(route, payload);
    },
  };

  transportError(): string | undefined {
    if (!this.startError) return undefined;
    return this.homey.__(`error.broker.${this.startError.code}`, { port: this.config.port });
  }

  async brokerInfo(): Promise<BrokerInfo> {
    const address = await this.homey.cloud.getLocalAddress().catch(() => null);
    return {
      mode: "embedded",
      host: address ? address.replace(/:\d+$/, "") : null,
      port: this.broker?.boundPort() ?? this.config.port,
      username: this.config.credentials.username,
      password: this.config.credentials.password,
      listening: this.broker?.listening ?? false,
      error: this.transportError() ?? null,
    };
  }

  brokerStatus(): BrokerStatus {
    const candidates = this.registry.candidates();
    const last = candidates.reduce<number | null>((max, c) => (max === null || c.lastMessageAt > max ? c.lastMessageAt : max), null);
    return {
      listening: this.broker?.listening ?? false,
      clients: this.broker?.clientCount() ?? 0,
      lastMessageAt: last,
      candidates: candidates.map((c) => ({
        name: routeKey(c.route),
        recognized: c.recognized,
        conflict: c.conflict,
        link: c.link,
      })),
    };
  }

  async onUninit(): Promise<void> {
    this.commands.dispose();
    await this.broker?.stop().catch((err) => this.error("[broker] stop failed", err));
    this.registry.dispose();
  }
}

module.exports = P1P2MqttApp;
