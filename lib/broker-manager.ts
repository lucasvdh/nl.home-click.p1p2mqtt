import type { BridgeRegistry } from "./bridge/registry";
import type { BrokerConfig, ExternalInputError } from "./broker-config";
import { newClientId, parseExternalInput } from "./broker-config";
import { AppError, BrokerError, NotConnectedError } from "./errors";
import { EmbeddedBroker } from "./mqtt/embedded-broker";
import { ExternalBroker, testExternalBroker } from "./mqtt/external-broker";
import type { Route } from "./mqtt/transport";
import type { Clock, Log, TimerHost } from "./timer-host";

export type BrokerTarget = { mode: "embedded" } | { mode: "off" } | { mode: "external"; input: unknown };

export class BrokerInputError extends AppError {
  constructor(readonly field: ExternalInputError) {
    super(`invalid ${field}`);
  }
}

export interface BrokerManagerOptions {
  registry: BridgeRegistry;
  save: (config: BrokerConfig) => void;
  clock: Clock;
  timers: TimerHost;
  log: Log;
}

/** Owns the one active MQTT connection. Installations are keyed by the bridge's topic names, so they survive a change of broker. */
export class BrokerManager {
  private active: EmbeddedBroker | ExternalBroker | undefined;
  private detach: (() => void) | undefined;
  private startFailure: BrokerError | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(
    private readonly options: BrokerManagerOptions,
    private current: BrokerConfig,
  ) {}

  get config(): BrokerConfig {
    return this.current;
  }

  get embedded(): EmbeddedBroker | undefined {
    return this.active instanceof EmbeddedBroker ? this.active : undefined;
  }

  get external(): ExternalBroker | undefined {
    return this.active instanceof ExternalBroker ? this.active : undefined;
  }

  get error(): BrokerError["code"] | undefined {
    const external = this.external;
    if (external) return external.connected ? undefined : external.lastError;
    return this.startFailure?.code;
  }

  start(): Promise<void> {
    return this.enqueue(() => this.open(this.current));
  }

  /** Final, and doesn't wait for a switch or connection attempt that is still running. */
  stop(): Promise<void> {
    this.stopped = true;
    return this.close();
  }

  /** One switch at a time; the old configuration comes back when the new one can't be used. */
  switchTo(target: BrokerTarget): Promise<void> {
    return this.enqueue(async () => {
      const next = await this.prepare(target);
      if (this.stopped) throw new BrokerError("not_started", "app is stopping");
      const previous = this.current;
      await this.close();
      this.current = next;
      await this.open(next);
      if (next.mode === "embedded" && !this.embedded?.listening) {
        const failure = this.startFailure ?? new BrokerError("listen_failed", "start failed");
        await this.close();
        this.current = previous;
        await this.open(previous);
        throw failure;
      }
      this.options.save(next);
      this.options.log("[broker] switched to", next.mode);
    });
  }

  sendCommand(route: Route, payload: Uint8Array): Promise<void> {
    if (!this.active) return Promise.reject(new NotConnectedError("broker not started"));
    return this.active.sendCommand(route, payload);
  }

  private async prepare(target: BrokerTarget): Promise<BrokerConfig> {
    const saved = this.current.external;
    if (target.mode !== "external") {
      return { ...this.current, mode: target.mode, external: saved ? { ...saved, password: undefined } : undefined };
    }
    const parsed = parseExternalInput(target.input, saved?.clientId ?? newClientId());
    if (!parsed.ok) throw new BrokerInputError(parsed.error);
    const settings = parsed.value;
    const sameAccount =
      saved?.host === settings.host && saved.port === settings.port && saved.tls === settings.tls && saved.username === settings.username;
    if (settings.password === undefined && sameAccount) settings.password = saved.password;
    await testExternalBroker(settings);
    return { ...this.current, mode: "external", external: settings };
  }

  private async open(config: BrokerConfig): Promise<void> {
    this.startFailure = undefined;
    if (this.stopped) return;
    const { registry, clock, timers, log } = this.options;
    if (config.mode === "off") {
      // Tells the devices again, now that the reason is known.
      registry.handleLink({ state: "unknown", reason: "off" });
      return;
    }
    const transport =
      config.mode === "external" && config.external
        ? new ExternalBroker({ settings: config.external, clock, timers, log })
        : new EmbeddedBroker({ port: config.port, credentials: config.credentials, clock, timers, log });
    this.detach = registry.attach(transport);
    this.active = transport;
    try {
      await transport.start();
      log("[broker] started in", transport.mode, "mode");
    } catch (err) {
      this.startFailure = err instanceof BrokerError ? err : new BrokerError("listen_failed", "start failed", { cause: err });
      log("[broker] could not start", transport.mode, this.startFailure.code);
    }
  }

  private async close(): Promise<void> {
    const transport = this.active;
    this.active = undefined;
    if (!transport) return;
    await transport.stop().catch((err) => this.options.log("[broker] stop failed", err));
    this.detach?.();
    this.detach = undefined;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
