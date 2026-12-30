import Homey from "homey";

import { getApp } from "./app-accessor";
import type { DeviceRole } from "./bridge/bindings";
import type { Availability, CapabilityBinding } from "./bridge/device-model";
import {
  availabilityFor,
  bindingsFor,
  CAPABILITY_MODELS,
  capabilityValue,
  knownBoolean,
  sameAvailability,
  SETTING_MODELS,
  shouldAddCapability,
} from "./bridge/device-model";
import type { FieldChange, FieldSamples, FieldValue, InstallationSnapshot, RouteEvent } from "./bridge/types";
import type { Route } from "./mqtt/transport";
import { COMMANDS } from "./protocol/e-series-commands";
import type { DomainField } from "./protocol/types";
import type { CommandLease } from "./services/command-hub";
import type { ControlStatus } from "./services/command-service";
import { blockReason, DEFAULT_MAX_SUPPLY_C } from "./services/command-service";
import type { CommandKind, CommandOutcome, ControlPolicy } from "./services/command-types";
import { CommandError } from "./services/command-types";
import { STORE } from "./settings-keys";

/** Fields that decide whether a writable capability applies; a change re-evaluates all of them. */
const CONFIGURATION_FIELDS: readonly DomainField[] = ["lwtSetpointMode", "roomControl", "dhwSetpoint"];

function isRoute(value: unknown): value is Route {
  const r = value as Partial<Route> | null;
  return !!r && typeof r.deviceName === "string" && typeof r.bridgeName === "string";
}

/** A Homey device that shows one role of an installation; all writes go through the installation's shared command service. */
export abstract class InstallationDevice extends Homey.Device {
  protected abstract readonly role: DeviceRole;
  protected route: Route | undefined;
  private lease: CommandLease | undefined;
  private unsubscribe: (() => void) | undefined;
  private queue: Promise<void> = Promise.resolve();
  private availability: Availability | undefined;
  private unavailableMessage: string | undefined;
  private stopped = false;
  private shownControlStatus: string | undefined;
  private readonly shownRanges = new Map<string, string>();
  private commandWarning = false;
  private offPending: (() => void) | undefined;
  /** Homey stores new settings only after onSettings resolves; until then this holds what the user just saved. */
  private savedSettings: Record<string, unknown> | undefined;

  async onInit(): Promise<void> {
    const app = getApp(this.homey);
    const route: unknown = this.getStoreValue(STORE.ROUTE);
    if (!isRoute(route)) {
      await this.setUnavailable(this.homey.__("device.unavailable.waiting"));
      this.error("[device] no route in store");
      return;
    }
    this.route = route;
    try {
      app.bindings.claim(this.installationId, route, this.role, Date.now());
    } catch (err) {
      this.error("[device] route already bound to another installation", err);
      await this.setUnavailable(this.homey.__("device.unavailable.route_taken"));
      return;
    }
    this.lease = app.commands.acquire(route);
    this.offPending = this.lease.service.onPendingChange(() => this.enqueue(() => this.refreshControlStatus()));

    if (!this.hasCapability("control_status")) await this.addCapability("control_status");
    for (const binding of CAPABILITY_MODELS[this.role]) {
      if (binding.command) this.registerCapabilityListener(binding.capability, (value: unknown) => this.onCommandCapability(binding, value));
    }

    this.unsubscribe = app.registry.subscribe(route, (event) => this.onRouteEvent(event));
    for (const [field, sample] of Object.entries(this.snapshot()?.fields ?? {})) {
      if (sample) this.enqueue(() => this.applyField(field as DomainField, sample.value));
    }
    this.enqueue(() => this.refreshAvailability());
    this.enqueue(() => this.refreshControlStatus());
    this.enqueue(() => this.refreshRanges());
  }

  protected get installationId(): string {
    return (this.getData() as { id: string }).id;
  }

  protected snapshot(): InstallationSnapshot | undefined {
    return this.route ? getApp(this.homey).registry.snapshot(this.route) : undefined;
  }

  protected setting(key: string): unknown {
    return this.savedSettings && key in this.savedSettings ? this.savedSettings[key] : this.getSetting(key);
  }

  protected policy(): ControlPolicy {
    return { enabled: this.setting("control_enabled") === true, maxSupply: DEFAULT_MAX_SUPPLY_C };
  }

  /** Hook for role-specific reactions to a field change, such as Flow triggers; `fields` is the state right after this change. */
  protected async onFieldChange(_change: FieldChange, _fields: FieldSamples): Promise<void> {}

  /** Hook for values shown as translated text. */
  protected displayValue(_capability: string, value: unknown): unknown {
    return value;
  }

  controlStatus(): ControlStatus | "no_room_control" {
    return this.lease?.service.status(this.policy()) ?? "waiting";
  }

  /** For Flow actions: resolves only once the Daikin reported the new setting. */
  async requestCommand(kind: CommandKind, value: number): Promise<CommandOutcome> {
    let outcome: CommandOutcome | "superseded";
    try {
      outcome = await this.runCommand(kind, value);
    } catch (err) {
      this.enqueue(() => this.resync(kind));
      throw err;
    }
    if (outcome === "superseded") throw new Error(this.homey.__("command.error.superseded"));
    this.enqueue(() => this.resync(kind));
    await this.clearCommandWarning();
    return outcome;
  }

  /** Puts the capabilities and settings of this command back on the Daikin's last report, e.g. after "unchanged" or a failure. */
  private async resync(kind: CommandKind): Promise<void> {
    const field = COMMANDS[kind].feedbackField;
    const sample = this.snapshot()?.fields[field];
    if (sample) await this.applyField(field, sample.value);
  }

  requireBoolean(field: DomainField): boolean {
    const value = knownBoolean(this.snapshot(), field);
    if (value === undefined) throw new Error(this.homey.__("error.value_unknown"));
    return value;
  }

  /**
   * Answers the UI at once: Homey's capability listener timeout is undocumented and confirmation can take a minute.
   * A refused or unconfirmed change puts the last confirmed value back and leaves a warning.
   */
  private async onCommandCapability(binding: CapabilityBinding, raw: unknown): Promise<void> {
    const kind = binding.command;
    if (!kind) return;
    const value = binding.fromCapability ? binding.fromCapability(raw) : typeof raw === "number" ? raw : undefined;
    this.assertSendable(kind, value);
    this.dispatch(kind, value as number);
  }



  private assertSendable(kind: CommandKind, value: number | undefined): void {
    const blocked = blockReason(this.lease?.service, kind, value, this.policy());
    if (!blocked) return;
    const range = this.lease?.service.range(COMMANDS[kind], this.policy()) ?? COMMANDS[kind];
    const max = blocked === "above_max" ? this.policy().maxSupply : range.max;
    throw new Error(this.commandMessage(new CommandError(blocked, blocked, { min: range.min, max, step: range.step })));
  }

  private dispatch(kind: CommandKind, value: number): void {
    void this.runCommand(kind, value)
      .then(async (outcome) => {
        if (outcome === "superseded") return;
        this.enqueue(() => this.resync(kind));
        await this.clearCommandWarning();
      })
      .catch(async (err: Error) => {
        this.enqueue(() => this.resync(kind));
        this.commandWarning = true;
        await this.setWarning(err.message);
      })
      .catch((err) => this.error("[command] could not report the failure", err));
  }

  private async clearCommandWarning(): Promise<void> {
    if (!this.commandWarning) return;
    this.commandWarning = false;
    this.availability = undefined;
    await this.unsetWarning();
    await this.refreshAvailability();
  }

  private async runCommand(kind: CommandKind, value: number): Promise<CommandOutcome | "superseded"> {
    if (!this.lease) throw new Error(this.homey.__("command.error.bridge_offline"));
    const pending = this.lease.service.request(kind, value, this.policy());
    this.enqueue(() => this.refreshControlStatus());
    try {
      return await pending;
    } catch (err) {
      if (err instanceof CommandError && err.code === "superseded") return "superseded";
      throw new Error(this.commandMessage(err));
    } finally {
      this.enqueue(() => this.refreshControlStatus());
    }
  }

  private commandMessage(err: unknown): string {
    if (!(err instanceof CommandError)) {
      this.error("[command] unexpected failure", err);
      return this.homey.__("error.unknown");
    }
    this.log("[command] refused:", err.code);
    return this.homey.__(`command.error.${err.code}`, {
      min: String(err.details.min ?? ""),
      max: String(err.details.max ?? ""),
      step: String(err.details.step ?? ""),
    });
  }

  async onSettings({ newSettings, changedKeys }: { newSettings: Record<string, unknown>; changedKeys: string[] }): Promise<void> {
    const previous = this.savedSettings;
    this.savedSettings = { ...newSettings };
    const writes: Array<{ kind: CommandKind; value: number }> = [];
    try {
      for (const binding of SETTING_MODELS[this.role]) {
        if (!changedKeys.includes(binding.setting)) continue;
        const value = binding.fromSetting(newSettings[binding.setting]);
        this.assertSendable(binding.command, value);
        writes.push({ kind: binding.command, value: value as number });
      }
    } catch (err) {
      this.savedSettings = previous;
      throw err;
    }
    for (const write of writes) this.dispatch(write.kind, write.value);
    this.enqueue(() => this.refreshControlStatus());
    this.enqueue(() => this.refreshRanges());
  }

  private onRouteEvent(event: RouteEvent): void {
    if (this.stopped) return;
    if (event.type === "field") {
      const fields = { ...this.snapshot()?.fields };
      this.enqueue(() => this.applyChange(event.change, fields));
    }
    this.enqueue(() => this.refreshAvailability());
    this.enqueue(() => this.refreshControlStatus());
  }

  private async applyChange(change: FieldChange, fields: FieldSamples): Promise<void> {
    await this.applyField(change.field, change.current.value);
    if (CONFIGURATION_FIELDS.includes(change.field)) {
      for (const [field, sample] of Object.entries(this.snapshot()?.fields ?? {})) {
        if (sample && bindingsFor(this.role, field as DomainField).some((b) => b.command)) {
          await this.applyField(field as DomainField, sample.value);
        }
      }
    }
    if (Object.values(COMMANDS).some((spec) => spec.minField === change.field || spec.maxField === change.field)) {
      await this.refreshRanges();
    }
    await this.onFieldChange(change, fields);
  }

  private async applyField(field: DomainField, value: FieldValue): Promise<void> {
    for (const binding of bindingsFor(this.role, field)) {
      if (!this.hasCapability(binding.capability)) {
        if (binding.static || !shouldAddCapability(binding, this.snapshot())) continue;
        this.log("[device] adding capability", binding.capability);
        await this.addCapability(binding.capability);
        this.shownRanges.delete(binding.capability);
        await this.refreshRanges();
      }
      const next = this.displayValue(binding.capability, capabilityValue(binding, value, this.snapshot()?.fields));
      if (next === undefined || this.getCapabilityValue(binding.capability) === next) continue;
      await this.setCapabilityValue(binding.capability, next);
    }
    for (const binding of SETTING_MODELS[this.role]) {
      if (binding.field !== field) continue;
      const next = binding.toSetting(value);
      if (next === undefined || this.setting(binding.setting) === next) continue;
      await this.setSettings({ [binding.setting]: next });
      if (this.savedSettings) this.savedSettings[binding.setting] = next;
    }
  }

  /** Sliders follow the Daikin's installer limits and the user's maximum; setCapabilityOptions is expensive, so only on change. */
  private async refreshRanges(): Promise<void> {
    if (!this.lease) return;
    for (const binding of CAPABILITY_MODELS[this.role]) {
      if (!binding.command || !this.hasCapability(binding.capability)) continue;
      const spec = COMMANDS[binding.command];
      if (!spec.minField && !spec.maxField) continue;
      const { min, max, step } = this.lease.service.range(spec, this.policy());
      const key = `${min}/${max}/${step}`;
      if (this.shownRanges.get(binding.capability) === key) continue;
      const current: unknown = this.getCapabilityOptions(binding.capability);
      const options = (current && typeof current === "object" ? current : {}) as { min?: unknown; max?: unknown; step?: unknown };
      if (options.min !== min || options.max !== max || options.step !== step) {
        await this.setCapabilityOptions(binding.capability, { ...options, min, max, step });
      }
      this.shownRanges.set(binding.capability, key);
    }
  }

  private async refreshControlStatus(): Promise<void> {
    const status = this.controlStatus();
    if (status === this.shownControlStatus || !this.hasCapability("control_status")) return;
    this.shownControlStatus = status;
    await this.setCapabilityValue("control_status", this.homey.__(`control_status.${status}`));
  }

  protected enqueue(work: () => Promise<void>): void {
    this.queue = this.queue
      .then(() => (this.stopped ? undefined : work()))
      .catch((err) => this.error("[device] update failed", err));
  }

  private async refreshAvailability(): Promise<void> {
    if (!this.route) return;
    const app = getApp(this.homey);
    const next = availabilityFor(app.registry.link, this.snapshot());
    const message = next.available
      ? undefined
      : next.reason === "transport"
        ? (app.transportError() ?? this.homey.__("device.unavailable.transport"))
        : this.homey.__(`device.unavailable.${next.reason}`);
    if (sameAvailability(this.availability, next) && this.unavailableMessage === message) return;
    this.availability = next;
    this.unavailableMessage = message;
    if (message !== undefined) {
      await this.setUnavailable(message);
      return;
    }
    await this.setAvailable();
    if (next.available && next.warning === "conflict") await this.setWarning(this.homey.__("device.warning.conflict"));
    else if (!this.commandWarning) await this.unsetWarning();
  }

  private teardown(): void {
    this.stopped = true;
    this.offPending?.();
    this.offPending = undefined;
    this.lease?.release();
    this.lease = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  async onUninit(): Promise<void> {
    this.teardown();
  }

  async onDeleted(): Promise<void> {
    this.teardown();
    getApp(this.homey).bindings.unclaim(this.installationId, this.role);
  }
}
