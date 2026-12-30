import type { BridgeRegistry } from "../bridge/registry";
import type { InstallationSnapshot, RouteEvent } from "../bridge/types";
import type { Route, Transport } from "../mqtt/transport";
import type { DomainField } from "../protocol/types";
import { COMMANDS, encodeCommand } from "../protocol/e-series-commands";
import type { Clock, Log, TimerHost } from "../timer-host";
import type { CommandErrorCode, CommandKind, CommandOutcome, CommandSpec, ControlPolicy } from "./command-types";
import { CommandError } from "./command-types";

export const DEFAULT_COALESCE_MS = 2_000;
export const DEFAULT_CONFIRM_TIMEOUT_MS = 60_000;
/** Safe for floor heating; users with radiators raise it in the device settings. */
export const DEFAULT_MAX_SUPPLY_C = 45;
const VALUE_TOLERANCE = 0.01;

export type ControlStatus =
  | "disabled"
  | "ready"
  | "pending"
  | "waiting"
  | "offline"
  | "conflict"
  | "not_aux_controller"
  | "no_budget";

function same(a: number, b: number): boolean {
  return Math.abs(a - b) < VALUE_TOLERANCE;
}

function numberField(snapshot: InstallationSnapshot, field: CommandSpec["feedbackField"]): number | undefined {
  const value = snapshot.fields[field]?.value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return typeof value === "number" ? value : undefined;
}

export interface Range {
  min: number;
  max: number;
  step: number;
}

/** The Daikin's own installer limits and the user's maximum both apply; the stricter one wins. */
export function effectiveRange(spec: CommandSpec, snapshot: InstallationSnapshot | undefined, maxSupply: number): Range {
  const daikinMin = snapshot && spec.minField ? numberField(snapshot, spec.minField) : undefined;
  const daikinMax = snapshot && spec.maxField ? numberField(snapshot, spec.maxField) : undefined;
  const userMax = spec.kind === "lwtAbsolute" ? maxSupply : spec.max;
  const min = Math.max(spec.min, daikinMin ?? spec.min);
  const max = Math.min(spec.max, userMax, daikinMax ?? spec.max);
  return { min, max: Math.max(min, max), step: spec.step };
}

/** Supply target after a curve shift, when the Daikin reported both the current target and the current shift. */
export function predictedSupplyTarget(snapshot: InstallationSnapshot | undefined, deviation: number): number | undefined {
  if (!snapshot) return undefined;
  const target = numberField(snapshot, "lwtSetpoint");
  const current = numberField(snapshot, "lwtDeviation");
  if (target === undefined || current === undefined) return undefined;
  return target - current + deviation;
}

export function validateValue(range: Range, value: number): CommandErrorCode | undefined {
  if (!Number.isFinite(value) || value < range.min || value > range.max) return "out_of_range";
  const steps = (value - range.min) / range.step;
  if (Math.abs(steps - Math.round(steps)) > VALUE_TOLERANCE) return "invalid_step";
  return undefined;
}

/** Everything that must hold right before a write. Returns the blocking reason, "unchanged", or undefined when it may be sent. */
export function checkPreconditions(
  spec: CommandSpec,
  value: number,
  snapshot: InstallationSnapshot | undefined,
  enabled: boolean,
  maxSupply: number = DEFAULT_MAX_SUPPLY_C,
): CommandErrorCode | "unchanged" | undefined {
  if (!enabled) return "control_disabled";
  const invalid = validateValue(effectiveRange(spec, snapshot, maxSupply), value);
  if (invalid) return invalid;
  if (!snapshot || snapshot.link !== "online") return "bridge_offline";
  if (snapshot.conflict) return "route_conflict";
  // A replayed value may be hours old: control function and budget must come from the bridge itself.
  if (!isLive(snapshot, "controlFunction")) return "state_unknown";
  if (spec.bridgeMode) return isUnchanged(spec, value, snapshot) ? "unchanged" : undefined;
  if (!isLive(snapshot, "writeBudget")) return "state_unknown";
  if (numberField(snapshot, "controlFunction") !== 1) return "not_aux_controller";
  const unavailable = availabilityOf(spec, snapshot);
  if (unavailable) return unavailable;
  if (isUnchanged(spec, value, snapshot)) return "unchanged";
  if (spec.kind === "lwtDeviation") {
    const predicted = predictedSupplyTarget(snapshot, value);
    const current = predictedSupplyTarget(snapshot, numberField(snapshot, "lwtDeviation") ?? value);
    // Lowering is always allowed, also when the target is already above the maximum.
    if (predicted !== undefined && current !== undefined && predicted > maxSupply && predicted > current) return "above_max";
  }
  if (!hasBudget(snapshot, spec.cost)) return "no_budget";
  return undefined;
}

function isUnchanged(spec: CommandSpec, value: number, snapshot: InstallationSnapshot): boolean {
  const current = snapshot.fields[spec.feedbackField];
  const currentValue = numberField(snapshot, spec.feedbackField);
  return !!current && currentValue !== undefined && current.session === snapshot.session && same(currentValue, value);
}

function isLive(snapshot: InstallationSnapshot, field: DomainField): boolean {
  return snapshot.fields[field]?.quality === "live";
}

function hasBudget(snapshot: InstallationSnapshot, cost: number): boolean {
  const budget = numberField(snapshot, "writeBudget");
  return budget !== undefined && budget >= cost;
}

/** Whether the Daikin's current configuration accepts this command at all, regardless of value. */
export function availabilityOf(spec: CommandSpec, snapshot: InstallationSnapshot): CommandErrorCode | undefined {
  if (spec.modes) {
    const mode = numberField(snapshot, "lwtSetpointMode");
    if (mode === undefined) return "mode_unknown";
    if (!spec.modes.includes(mode)) return "mode_mismatch";
  }
  if (spec.requires === "roomControl") {
    const room = numberField(snapshot, "roomControl");
    if (room === undefined) return "mode_unknown";
    if (room !== 1) return "no_room_control";
  }
  if (spec.requires === "dhw" && !snapshot.fields.dhwSetpoint) return "not_supported";
  return undefined;
}

export function controlStatus(snapshot: InstallationSnapshot | undefined, enabled: boolean, pending: boolean): ControlStatus {
  if (!enabled) return "disabled";
  if (pending) return "pending";
  if (!snapshot || Object.keys(snapshot.fields).length === 0) return "waiting";
  if (snapshot.link !== "online") return "offline";
  if (snapshot.conflict) return "conflict";
  if (!isLive(snapshot, "controlFunction") || !isLive(snapshot, "writeBudget")) return "waiting";
  if (numberField(snapshot, "controlFunction") !== 1) return "not_aux_controller";
  if (numberField(snapshot, "writeBudget") === 0) return "no_budget";
  return "ready";
}

/** Why a change made in the Homey app must be refused at once; undefined when it may go to the command service. */
export function blockReason(
  service: Pick<CommandService, "precheck"> | undefined,
  kind: CommandKind,
  value: number | undefined,
  policy: ControlPolicy,
): CommandErrorCode | undefined {
  if (value === undefined) return "not_supported";
  return service ? service.precheck(kind, value, policy) : "bridge_offline";
}

export interface CommandServiceOptions {
  route: Route;
  registry: Pick<BridgeRegistry, "snapshot" | "subscribe">;
  transport: Pick<Transport, "sendCommand">;
  timers: TimerHost;
  clock: Clock;
  /** Used when a call passes no policy of its own; a shared service gets the policy from the requesting device. */
  isControlEnabled?: () => boolean;
  maxSupplyTemperature?: () => number;
  log?: Log;
  coalesceMs?: number;
  confirmTimeoutMs?: number;
}

interface Request {
  kind: CommandKind;
  value: number;
  policy: ControlPolicy;
  resolve: (outcome: CommandOutcome) => void;
  reject: (err: CommandError) => void;
}

/** One per installation: coalesces quick changes, sends at most one write at a time and waits for the Daikin's own report. */
export class CommandService {
  private queued: { request: Request; timer: NodeJS.Timeout } | undefined;
  private inFlight: { request: Request; finish: (err?: CommandError) => void } | undefined;
  private disposed = false;
  private readonly log: Log;
  private readonly pendingListeners = new Set<() => void>();

  constructor(private readonly options: CommandServiceOptions) {
    this.log = options.log ?? (() => undefined);
  }

  /** Both devices of an installation share this service; each must learn when the other's write starts or ends. */
  onPendingChange(listener: () => void): () => void {
    this.pendingListeners.add(listener);
    return () => this.pendingListeners.delete(listener);
  }

  private notifyPending(): void {
    for (const listener of [...this.pendingListeners]) listener();
  }

  get pending(): boolean {
    return this.queued !== undefined || this.inFlight !== undefined;
  }

  status(policy?: Partial<ControlPolicy>): ControlStatus {
    return controlStatus(this.options.registry.snapshot(this.options.route), this.policy(policy).enabled, this.pending);
  }

  /** Changes of the same kind within the coalesce window replace each other; another kind waits its turn as `busy`. */
  request(kind: CommandKind, value: number, policy?: Partial<ControlPolicy>): Promise<CommandOutcome> {
    return new Promise<CommandOutcome>((resolve, reject) => {
      const spec = COMMANDS[kind];
      const effective = this.policy(policy);
      if (this.disposed) return reject(this.error("disposed", spec, effective));
      if (!effective.enabled) return reject(this.error("control_disabled", spec, effective));
      const invalid = validateValue(this.range(spec, effective), value);
      if (invalid) return reject(this.error(invalid, spec, effective));
      if (this.inFlight) return reject(this.error("busy", spec, effective));
      if (this.queued && this.queued.request.kind !== kind) return reject(this.error("busy", spec, effective));

      if (this.queued) {
        this.options.timers.clearTimeout(this.queued.timer);
        this.queued.request.reject(this.error("superseded", spec, effective));
      }
      const request: Request = { kind, value, policy: effective, resolve, reject };
      const timer = this.options.timers.setTimeout(() => {
        this.queued = undefined;
        void this.send(request);
      }, this.options.coalesceMs ?? DEFAULT_COALESCE_MS);
      this.queued = { request, timer };
      this.notifyPending();
    });
  }

  /** The same checks `request` makes before sending, answered at once; `undefined` means it would be sent or is already set. */
  precheck(kind: CommandKind, value: number, policy?: Partial<ControlPolicy>): CommandErrorCode | undefined {
    if (this.disposed) return "disposed";
    if (this.inFlight) return "busy";
    if (this.queued && this.queued.request.kind !== kind) return "busy";
    const effective = this.policy(policy);
    const blocked = checkPreconditions(
      COMMANDS[kind],
      value,
      this.options.registry.snapshot(this.options.route),
      effective.enabled,
      effective.maxSupply,
    );
    return blocked === "unchanged" ? undefined : blocked;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.queued) {
      this.options.timers.clearTimeout(this.queued.timer);
      this.queued.request.reject(this.error("disposed", COMMANDS[this.queued.request.kind], this.queued.request.policy));
      this.queued = undefined;
    }
    this.notifyPending();
    if (this.inFlight) this.inFlight.finish(this.error("disposed", COMMANDS[this.inFlight.request.kind], this.inFlight.request.policy));
  }

  private async send(request: Request): Promise<void> {
    const spec = COMMANDS[request.kind];
    const { registry, route } = this.options;
    const snapshot = registry.snapshot(route);
    const { policy } = request;
    const blocked = checkPreconditions(spec, request.value, snapshot, policy.enabled, policy.maxSupply);
    if (blocked === "unchanged") {
      request.resolve({ status: "unchanged", kind: request.kind, value: request.value, at: this.options.clock() });
      this.notifyPending();
      return;
    }
    if (blocked || !snapshot) {
      request.reject(this.error(blocked ?? "bridge_offline", spec, policy));
      this.notifyPending();
      return;
    }

    const session = snapshot.session;
    const cleanup: { timer?: NodeJS.Timeout; unsubscribe?: () => void } = {};
    const finish = (err?: CommandError, outcome?: CommandOutcome) => {
      if (this.inFlight?.request !== request) return;
      this.inFlight = undefined;
      this.notifyPending();
      this.options.timers.clearTimeout(cleanup.timer);
      cleanup.unsubscribe?.();
      if (err) {
        this.log("[command]", request.kind, "failed:", err.code);
        request.reject(err);
      } else if (outcome) {
        this.log("[command]", request.kind, "confirmed");
        request.resolve(outcome);
      }
    };
    this.inFlight = { request, finish: (err) => finish(err) };

    cleanup.unsubscribe = registry.subscribe(route, (event: RouteEvent) => {
      if (event.type === "link" && (event.link !== "online" || event.session !== session)) {
        finish(this.error(event.link === "online" ? "session_changed" : "bridge_offline", spec, policy));
      } else if (event.type === "transport" && event.link !== "online") {
        finish(this.error("bridge_offline", spec, policy));
      } else if (event.type === "field" && event.change.field === spec.feedbackField) {
        const current = event.change.current;
        if (current.quality !== "live" || current.session !== session) return;
        const reported = typeof current.value === "boolean" ? (current.value ? 1 : 0) : current.value;
        if (typeof reported === "number" && same(reported, request.value)) {
          finish(undefined, { status: "confirmed", kind: request.kind, value: request.value, at: current.receivedAt });
        }
      }
    });
    cleanup.timer = this.options.timers.setTimeout(
      () => {
        // After a reconnect the bridge may not repeat a value that did not change; the last report already matched.
        const reported = registry.snapshot(route);
        const live = reported?.fields[spec.feedbackField]?.quality === "live";
        const known = reported && live ? numberField(reported, spec.feedbackField) : undefined;
        if (known !== undefined && same(known, request.value)) {
          finish(undefined, { status: "unchanged", kind: request.kind, value: request.value, at: this.options.clock() });
        } else {
          finish(this.error("timeout", spec, policy));
        }
      },
      this.options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS,
    );

    const command = encodeCommand(request.kind, request.value);
    this.log("[command] sending", request.kind, command);
    try {
      await this.options.transport.sendCommand(route, new TextEncoder().encode(command));
    } catch (err) {
      finish(new CommandError("transport_failed", "send failed", {}, { cause: err }));
    }
  }

  range(spec: CommandSpec, policy?: Partial<ControlPolicy>): Range {
    return effectiveRange(spec, this.options.registry.snapshot(this.options.route), this.policy(policy).maxSupply);
  }

  /** Whether the Daikin currently accepts this command, ignoring value, budget and pending writes. */
  supports(kind: CommandKind): boolean {
    const snapshot = this.options.registry.snapshot(this.options.route);
    return !!snapshot && availabilityOf(COMMANDS[kind], snapshot) === undefined;
  }

  private policy(policy?: Partial<ControlPolicy>): ControlPolicy {
    return {
      enabled: policy?.enabled ?? this.options.isControlEnabled?.() ?? false,
      maxSupply: policy?.maxSupply ?? this.options.maxSupplyTemperature?.() ?? DEFAULT_MAX_SUPPLY_C,
    };
  }

  private error(code: CommandErrorCode, spec: CommandSpec, policy: ControlPolicy): CommandError {
    const range = this.range(spec, policy);
    const max = code === "above_max" ? policy.maxSupply : range.max;
    return new CommandError(code, `command refused: ${code}`, { min: range.min, max, step: range.step });
  }
}
