import Homey from "homey";

import { getApp } from "./app-accessor";
import type { DeviceRole } from "./bridge/bindings";
import type { Availability, CapabilityBinding, SettingBinding } from "./bridge/device-model";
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
import type { FieldChange, FieldValue, InstallationSnapshot, RouteEvent } from "./bridge/types";
import type { Route } from "./mqtt/transport";
import { COMMANDS } from "./protocol/e-series-commands";
import type { DomainField } from "./protocol/types";
import type { CommandLease } from "./services/command-hub";
import type { ControlStatus } from "./services/command-service";
import { DEFAULT_MAX_SUPPLY_C } from "./services/command-service";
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
  private stopped = false;
  private shownControlStatus: string | undefined;
  private readonly shownRanges = new Map<string, string>();
  private commandWarning = false;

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
    }
    this.lease = app.commands.acquire(route);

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

  protected policy(): ControlPolicy {
    return { enabled: this.getSetting("control_enabled") === true, maxSupply: DEFAULT_MAX_SUPPLY_C };
  }

  /** Hook for role-specific reactions to a field change, such as Flow triggers. */
  protected async onFieldChange(_change: FieldChange): Promise<void> {}

  controlStatus(): ControlStatus | "no_room_control" {
    return this.lease?.service.status(this.policy()) ?? "waiting";
  }

  /** For Flow actions: resolves only once the Daikin reported the new setting. */
  async requestCommand(kind: CommandKind, value: number): Promise<CommandOutcome> {
    const outcome = await this.runCommand(kind, value);
    if (outcome === "superseded") throw new Error(this.homey.__("command.error.superseded"));
    await this.clearCommandWarning();
    return outcome;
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
    this.dispatch(kind, value as number, async () => {
      const confirmed = this.snapshot()?.fields[binding.field]?.value;
      if (confirmed !== undefined) await this.setCapabilityValue(binding.capability, capabilityValue(binding, confirmed, this.snapshot()?.fields));
    });
  }

  private async onCommandSetting(binding: SettingBinding, raw: unknown): Promise<void> {
    const value = binding.fromSetting(raw);
    this.assertSendable(binding.command, value);
    this.dispatch(binding.command, value as number, async () => {
      const confirmed = this.snapshot()?.fields[binding.field]?.value;
      const setting = confirmed === undefined ? undefined : binding.toSetting(confirmed);
      if (setting !== undefined) await this.setSettings({ [binding.setting]: setting });
    });
  }

  private assertSendable(kind: CommandKind, value: number | undefined): void {
    const blocked = value === undefined ? "not_supported" : (this.lease?.service.precheck(kind, value, this.policy()) ?? "bridge_offline");
    if (!blocked) return;
    const range = this.lease?.service.range(COMMANDS[kind], this.policy()) ?? COMMANDS[kind];
    const max = blocked === "above_max" ? this.policy().maxSupply : range.max;
    throw new Error(this.commandMessage(new CommandError(blocked, blocked, { min: range.min, max, step: range.step })));
  }

  private dispatch(kind: CommandKind, value: number, revert: () => Promise<void>): void {
    void this.runCommand(kind, value)
      .then(async (outcome) => {
        if (outcome !== "superseded") await this.clearCommandWarning();
      })
      .catch(async (err: Error) => {
        await revert();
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
    for (const binding of SETTING_MODELS[this.role]) {
      if (changedKeys.includes(binding.setting)) await this.onCommandSetting(binding, newSettings[binding.setting]);
    }
    this.enqueue(() => this.refreshControlStatus());
    this.enqueue(() => this.refreshRanges());
  }

  private onRouteEvent(event: RouteEvent): void {
    if (this.stopped) return;
    if (event.type === "field") this.enqueue(() => this.applyChange(event.change));
    this.enqueue(() => this.refreshAvailability());
    this.enqueue(() => this.refreshControlStatus());
  }

  private async applyChange(change: FieldChange): Promise<void> {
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
    await this.onFieldChange(change);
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
      const next = capabilityValue(binding, value, this.snapshot()?.fields);
      if (next === undefined || this.getCapabilityValue(binding.capability) === next) continue;
      await this.setCapabilityValue(binding.capability, next);
    }
    for (const binding of SETTING_MODELS[this.role]) {
      if (binding.field !== field) continue;
      const next = binding.toSetting(value);
      if (next !== undefined && this.getSetting(binding.setting) !== next) await this.setSettings({ [binding.setting]: next });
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
      this.shownRanges.set(binding.capability, key);
      const current: unknown = this.getCapabilityOptions(binding.capability);
      const options = (current && typeof current === "object" ? current : {}) as { min?: unknown; max?: unknown; step?: unknown };
      if (options.min === min && options.max === max && options.step === step) continue;
      await this.setCapabilityOptions(binding.capability, { ...options, min, max, step });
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
    if (sameAvailability(this.availability, next)) return;
    this.availability = next;
    if (!next.available) {
      const message =
        next.reason === "transport"
          ? (app.transportError() ?? this.homey.__("device.unavailable.transport"))
          : this.homey.__(`device.unavailable.${next.reason}`);
      await this.setUnavailable(message);
      return;
    }
    await this.setAvailable();
    if (next.warning === "conflict") await this.setWarning(this.homey.__("device.warning.conflict"));
    else await this.unsetWarning();
  }

  private teardown(): void {
    this.stopped = true;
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
