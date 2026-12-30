import Homey from "homey";

import type { AppServices } from "./lib/app-accessor";
import type { BrokerInfo, BrokerSettings, BrokerStatus, ExternalBrokerInput } from "./lib/app-services";
import { Bindings } from "./lib/bridge/bindings";
import { BridgeRegistry } from "./lib/bridge/registry";
import type { BrokerConfig } from "./lib/broker-config";
import { loadOrCreateBrokerConfig } from "./lib/broker-config";
import type { BrokerTarget } from "./lib/broker-manager";
import { BrokerInputError, BrokerManager } from "./lib/broker-manager";
import { BrokerError } from "./lib/errors";
import type { Route, Transport } from "./lib/mqtt/transport";
import { routeKey } from "./lib/mqtt/transport";
import { CommandHub } from "./lib/services/command-hub";
import { CommandService } from "./lib/services/command-service";
import { SETTINGS } from "./lib/settings-keys";

class P1P2MqttApp extends Homey.App implements AppServices {
  registry!: BridgeRegistry;
  bindings!: Bindings;
  commands!: CommandHub;
  private broker!: BrokerManager;
  private switching = false;
  private switchError: string | null = null;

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
    const save = (config: BrokerConfig) => this.homey.settings.set(SETTINGS.BROKER, config);
    this.broker = new BrokerManager(
      { registry: this.registry, save, clock: Date.now, timers: this.homey, log: this.log.bind(this) },
      loadOrCreateBrokerConfig(this.homey.settings.get(SETTINGS.BROKER), save),
    );
    void this.broker.start().catch((err) => this.error("[broker] start failed", err));
  }

  private async switchBroker(target: BrokerTarget): Promise<void> {
    try {
      await this.broker.switchTo(target);
    } catch (err) {
      if (err instanceof BrokerInputError) throw new Error(this.homey.__(`error.broker_input.${err.field}`));
      if (err instanceof BrokerError) {
        this.log("[broker] switch refused:", err.code);
        throw new Error(this.brokerMessage(err.code));
      }
      throw err;
    }
  }

  async useExternalBroker(input: ExternalBrokerInput): Promise<BrokerInfo> {
    await this.switchBroker({ mode: "external", input });
    return this.brokerInfo();
  }

  async useEmbeddedBroker(): Promise<BrokerInfo> {
    await this.switchBroker({ mode: "embedded" });
    return this.brokerInfo();
  }

  changeBroker(request: unknown): void {
    const { mode, ...input } = (request ?? {}) as { mode?: unknown } & ExternalBrokerInput;
    if (this.switching || (mode !== "embedded" && mode !== "external" && mode !== "off")) throw new Error(this.homey.__("error.unknown"));
    this.switching = true;
    this.switchError = null;
    void this.switchBroker(mode === "external" ? { mode, input } : { mode })
      .catch((err: Error) => {
        this.switchError = err.message;
      })
      .finally(() => {
        this.switching = false;
      });
  }

  readonly commandTransport: Pick<Transport, "sendCommand"> = {
    sendCommand: (route: Route, payload: Uint8Array) => {
      return this.broker.sendCommand(route, payload);
    },
  };

  private brokerMessage(code: string): string {
    return this.homey.__(`error.broker.${code}`, { port: this.broker.config.port });
  }

  transportError(): string | undefined {
    if (this.broker.config.mode === "off") return this.homey.__("device.unavailable.broker_off");
    const code = this.broker.error;
    return code ? this.brokerMessage(code) : undefined;
  }

  private async localHost(): Promise<string | null> {
    const address = await this.homey.cloud.getLocalAddress().catch(() => null);
    return address ? address.replace(/:\d+$/, "") : null;
  }

  async brokerInfo(): Promise<BrokerInfo> {
    const { mode, external, port, credentials } = this.broker.config;
    const error = this.transportError() ?? null;
    if (mode === "off") return { mode, error };
    if (mode === "external" && external) {
      return {
        mode,
        host: external.host,
        port: external.port,
        username: external.username ?? null,
        tls: external.tls,
        connected: this.broker.external?.connected ?? false,
        error,
      };
    }
    return {
      mode: "embedded",
      host: await this.localHost(),
      port: this.broker.embedded?.boundPort() ?? port,
      username: credentials.username,
      password: credentials.password,
      listening: this.broker.embedded?.listening ?? false,
      error,
    };
  }

  brokerStatus(): BrokerStatus {
    const candidates = this.registry.candidates();
    const last = candidates.reduce<number | null>((max, c) => (max === null || c.lastMessageAt > max ? c.lastMessageAt : max), null);
    return {
      mode: this.broker.config.mode,
      listening: this.broker.external?.connected ?? this.broker.embedded?.listening ?? false,
      clients: this.broker.embedded?.clientCount() ?? null,
      lastMessageAt: last,
      candidates: candidates.map((c) => ({
        name: routeKey(c.route),
        recognized: c.recognized,
        conflict: c.conflict,
        link: c.link,
      })),
    };
  }

  async brokerSettings(): Promise<BrokerSettings> {
    const { mode, port, external } = this.broker.config;
    return {
      mode,
      switching: this.switching,
      switchError: this.switchError,
      error: mode === "off" ? null : (this.transportError() ?? null),
      connected: this.brokerStatus().listening,
      embedded: { host: await this.localHost(), port },
      external: external
        ? { host: external.host, port: external.port, username: external.username ?? "", tls: external.tls, passwordSaved: external.password !== undefined }
        : null,
      installations: this.registry.candidates().filter((c) => c.link === "online").map((c) => routeKey(c.route)),
    };
  }

  async onUninit(): Promise<void> {
    this.commands.dispose();
    await this.broker.stop();
    this.registry.dispose();
  }
}

module.exports = P1P2MqttApp;
