import Homey from "homey";

import type { AppServices } from "./lib/app-accessor";
import type { BrokerInfo, BrokerStatus, ExternalBrokerInput } from "./lib/app-services";
import { Bindings } from "./lib/bridge/bindings";
import { BridgeRegistry } from "./lib/bridge/registry";
import type { BrokerConfig } from "./lib/broker-config";
import { loadOrCreateBrokerConfig, newClientId, parseExternalInput } from "./lib/broker-config";
import { BrokerError, NotConnectedError } from "./lib/errors";
import { EmbeddedBroker } from "./lib/mqtt/embedded-broker";
import { ExternalBroker, testExternalBroker } from "./lib/mqtt/external-broker";
import type { Route, Transport } from "./lib/mqtt/transport";
import { routeKey } from "./lib/mqtt/transport";
import { CommandHub } from "./lib/services/command-hub";
import { CommandService } from "./lib/services/command-service";
import { SETTINGS } from "./lib/settings-keys";

type ActiveTransport = EmbeddedBroker | ExternalBroker;

class P1P2MqttApp extends Homey.App implements AppServices {
  registry!: BridgeRegistry;
  bindings!: Bindings;
  commands!: CommandHub;
  private transport: ActiveTransport | undefined;
  private detachTransport: (() => void) | undefined;
  private config!: BrokerConfig;
  private startError: BrokerError | undefined;
  private switching: Promise<unknown> = Promise.resolve();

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
    this.config = loadOrCreateBrokerConfig(this.homey.settings.get(SETTINGS.BROKER), (config) => this.saveConfig(config));
    void this.startTransport(this.config).catch((err) => this.error("[broker] start failed", err));
  }

  private saveConfig(config: BrokerConfig): void {
    this.homey.settings.set(SETTINGS.BROKER, config);
  }

  private createTransport(config: BrokerConfig): ActiveTransport {
    if (config.mode === "external" && config.external) {
      return new ExternalBroker({ settings: config.external, clock: Date.now, timers: this.homey, log: this.log.bind(this) });
    }
    return new EmbeddedBroker({ port: config.port, credentials: config.credentials, clock: Date.now, timers: this.homey, log: this.log.bind(this) });
  }

  private async startTransport(config: BrokerConfig): Promise<void> {
    const transport = this.createTransport(config);
    this.detachTransport = this.registry.attach(transport);
    this.transport = transport;
    try {
      await transport.start();
      this.startError = undefined;
      this.log("[broker] started in", transport.mode, "mode");
    } catch (err) {
      this.startError = err instanceof BrokerError ? err : new BrokerError("listen_failed", "start failed", { cause: err });
      this.error("[broker] could not start", transport.mode, this.startError.code);
    }
  }

  private async stopTransport(): Promise<void> {
    const transport = this.transport;
    this.transport = undefined;
    if (!transport) return;
    await transport.stop().catch((err) => this.error("[broker] stop failed", err));
    this.detachTransport?.();
    this.detachTransport = undefined;
  }

  /** One switch at a time; the old configuration comes back when the new transport fails to start. */
  private switchTo(next: BrokerConfig): Promise<BrokerInfo> {
    const run = this.switching.then(async () => {
      const previous = this.config;
      await this.stopTransport();
      await this.startTransport(next);
      const failed = next.mode === "embedded" ? !(this.transport as EmbeddedBroker | undefined)?.listening : false;
      if (failed) {
        const error = this.startError ?? new BrokerError("listen_failed", "start failed");
        await this.stopTransport();
        await this.startTransport(previous);
        throw new Error(this.brokerMessage(error.code));
      }
      this.config = next;
      this.saveConfig(next);
      this.log("[broker] switched to", next.mode);
      return this.brokerInfo();
    });
    this.switching = run.catch(() => undefined);
    return run;
  }

  async useExternalBroker(input: ExternalBrokerInput): Promise<BrokerInfo> {
    const current = this.config.external;
    const clientId = current?.clientId ?? newClientId();
    const parsed = parseExternalInput(input, clientId);
    if (!parsed.ok) throw new Error(this.homey.__(`error.broker_input.${parsed.error}`));
    const settings = { ...parsed.value };
    const sameAccount =
      current &&
      current.host === settings.host &&
      current.port === settings.port &&
      current.tls === settings.tls &&
      current.username === settings.username;
    if (settings.password === undefined && sameAccount) settings.password = current.password;
    try {
      await testExternalBroker(settings);
    } catch (err) {
      const code = err instanceof BrokerError ? err.code : "unreachable";
      this.log("[broker] external broker test failed:", code);
      throw new Error(this.brokerMessage(code));
    }
    return this.switchTo({ ...this.config, mode: "external", external: settings });
  }

  async useEmbeddedBroker(): Promise<BrokerInfo> {
    const external = this.config.external ? { ...this.config.external, password: undefined } : undefined;
    return this.switchTo({ ...this.config, mode: "embedded", external });
  }

  readonly commandTransport: Pick<Transport, "sendCommand"> = {
    sendCommand: (route: Route, payload: Uint8Array) => {
      if (!this.transport) return Promise.reject(new NotConnectedError("broker not started"));
      return this.transport.sendCommand(route, payload);
    },
  };

  private brokerMessage(code: string): string {
    return this.homey.__(`error.broker.${code}`, { port: this.config.port });
  }

  transportError(): string | undefined {
    const transport = this.transport;
    if (transport instanceof ExternalBroker) {
      return transport.connected || !transport.lastError ? undefined : this.brokerMessage(transport.lastError);
    }
    return this.startError ? this.brokerMessage(this.startError.code) : undefined;
  }

  async brokerInfo(): Promise<BrokerInfo> {
    const transport = this.transport;
    const external = this.config.external;
    if (this.config.mode === "external" && external) {
      return {
        mode: "external",
        host: external.host,
        port: external.port,
        username: external.username ?? null,
        tls: external.tls,
        connected: transport instanceof ExternalBroker && transport.connected,
        error: this.transportError() ?? null,
      };
    }
    const address = await this.homey.cloud.getLocalAddress().catch(() => null);
    const embedded = transport instanceof EmbeddedBroker ? transport : undefined;
    return {
      mode: "embedded",
      host: address ? address.replace(/:\d+$/, "") : null,
      port: embedded?.boundPort() ?? this.config.port,
      username: this.config.credentials.username,
      password: this.config.credentials.password,
      listening: embedded?.listening ?? false,
      error: this.transportError() ?? null,
    };
  }

  brokerStatus(): BrokerStatus {
    const transport = this.transport;
    const candidates = this.registry.candidates();
    const last = candidates.reduce<number | null>((max, c) => (max === null || c.lastMessageAt > max ? c.lastMessageAt : max), null);
    return {
      mode: transport?.mode ?? this.config.mode,
      listening: transport instanceof ExternalBroker ? transport.connected : (transport?.listening ?? false),
      clients: transport instanceof EmbeddedBroker ? transport.clientCount() : null,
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
    await this.stopTransport();
    this.registry.dispose();
  }
}

module.exports = P1P2MqttApp;
