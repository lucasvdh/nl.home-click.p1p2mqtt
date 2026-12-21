import { randomUUID } from "node:crypto";

import type { Route } from "../mqtt/transport";
import { routeKey, sameRoute } from "../mqtt/transport";

export type DeviceRole = "heatpump" | "thermostat";

export interface Binding {
  installationId: string;
  route: Route;
  boundAt: number;
  /** Devices that use this installation; the binding goes when the last one is deleted. */
  holders: DeviceRole[];
}

export interface BindingStore {
  load(): unknown;
  save(bindings: Binding[]): void;
}

export const BINDINGS_VERSION = 1;

function isRoute(value: unknown): value is Route {
  const r = value as Partial<Route> | null;
  return !!r && typeof r.deviceName === "string" && typeof r.bridgeName === "string";
}

function isRole(value: unknown): value is DeviceRole {
  return value === "heatpump" || value === "thermostat";
}

/** Version 1 bindings predate the thermostat and have no holders: their only device was the heat pump. */
function toBinding(value: unknown): Binding | undefined {
  const b = value as Partial<Binding> | null;
  if (!b || typeof b.installationId !== "string" || !isRoute(b.route) || typeof b.boundAt !== "number") return undefined;
  const holders = Array.isArray(b.holders) ? b.holders.filter(isRole) : ["heatpump" as const];
  return { installationId: b.installationId, route: { ...b.route }, boundAt: b.boundAt, holders };
}

/** Persistent installation id to route bindings, so one route never becomes two devices. */
export class Bindings {
  private bindings: Binding[];

  constructor(private readonly store: BindingStore) {
    const raw = store.load();
    this.bindings = Array.isArray(raw) ? raw.map(toBinding).filter((b): b is Binding => b !== undefined) : [];
  }

  all(): Binding[] {
    return this.bindings.map((b) => ({ ...b, route: { ...b.route }, holders: [...b.holders] }));
  }

  byRoute(route: Route): Binding | undefined {
    return this.bindings.find((b) => sameRoute(b.route, route));
  }

  byInstallation(installationId: string): Binding | undefined {
    return this.bindings.find((b) => b.installationId === installationId);
  }

  /** Returns the existing installation id for a route, or binds a new one. */
  bind(route: Route, now: number, newId: () => string = randomUUID): Binding {
    const existing = this.byRoute(route);
    if (existing) return existing;
    const binding: Binding = { installationId: newId(), route: { ...route }, boundAt: now, holders: [] };
    this.bindings = [...this.bindings, binding];
    this.store.save(this.bindings);
    return binding;
  }

  /** Atomically moves an installation to another route; fails when that route belongs to another installation. */
  rebind(installationId: string, route: Route, now: number): Binding {
    const owner = this.byRoute(route);
    if (owner && owner.installationId !== installationId) {
      throw new Error(`route ${routeKey(route)} is bound to another installation`);
    }
    const holders = this.byInstallation(installationId)?.holders ?? [];
    const binding: Binding = { installationId, route: { ...route }, boundAt: now, holders: [...holders] };
    this.bindings = [...this.bindings.filter((b) => b.installationId !== installationId), binding];
    this.store.save(this.bindings);
    return binding;
  }

  /** Binds the installation to the route if needed and records that a device of this role uses it. */
  claim(installationId: string, route: Route, role: DeviceRole, now: number): Binding {
    const current = this.byInstallation(installationId);
    const binding = current && sameRoute(current.route, route) ? current : this.rebind(installationId, route, now);
    if (binding.holders.includes(role)) return binding;
    const next: Binding = { ...binding, holders: [...binding.holders, role] };
    this.bindings = this.bindings.map((b) => (b.installationId === installationId ? next : b));
    this.store.save(this.bindings);
    return next;
  }

  /** Drops this role's claim; the binding itself goes once no device uses the installation. */
  unclaim(installationId: string, role: DeviceRole): void {
    const binding = this.byInstallation(installationId);
    if (!binding) return;
    const holders = binding.holders.filter((h) => h !== role);
    if (holders.length === 0) return this.release(installationId);
    this.bindings = this.bindings.map((b) => (b.installationId === installationId ? { ...b, holders } : b));
    this.store.save(this.bindings);
  }

  release(installationId: string): void {
    const next = this.bindings.filter((b) => b.installationId !== installationId);
    if (next.length === this.bindings.length) return;
    this.bindings = next;
    this.store.save(this.bindings);
  }
}
