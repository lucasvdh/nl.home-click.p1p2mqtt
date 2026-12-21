import { createHash } from "node:crypto";

import type { Incoming, Link, LinkEvent, Route, Transport } from "../mqtt/transport";
import { routeKey } from "../mqtt/transport";
import { fieldFor } from "../protocol/e-series";
import { normalize } from "../protocol/payload";
import { parseMessage } from "../protocol/topic-parser";
import type { DomainField, ParameterRef } from "../protocol/types";
import type { Clock, Log } from "../timer-host";
import type { Candidate, FieldChange, FieldSamples, FieldValue, InstallationSnapshot, RouteEvent, Sample } from "./types";

const DEFAULT_MAX_ROUTES = 16;
const DEFAULT_MAX_UNKNOWN_KEYS = 200;
const CONFLICT_WINDOW_MS = 5 * 60_000;

interface RouteState {
  route: Route;
  candidateId: string;
  firstSeenAt: number;
  lastMessageAt: number;
  link: Link;
  session: number;
  connectionId: string | undefined;
  otherConnection: { id: string; seenAt: number } | undefined;
  parameters: Map<string, Sample<string>>;
  fields: FieldSamples;
  listeners: Set<(event: RouteEvent) => void>;
}

export interface RegistryOptions {
  clock: Clock;
  log?: Log;
  maxRoutes?: number;
  maxUnknownKeys?: number;
}

export function candidateIdFor(route: Route): string {
  return createHash("sha256").update(routeKey(route)).digest("hex").slice(0, 16);
}

export class BridgeRegistry {
  private readonly routes = new Map<string, RouteState>();
  private readonly unknownKeys = new Set<string>();
  private readonly clock: Clock;
  private readonly log: Log;
  private readonly maxRoutes: number;
  private readonly maxUnknownKeys: number;
  private transportLink: Link = "unknown";
  private detachers: Array<() => void> = [];

  constructor(options: RegistryOptions) {
    this.clock = options.clock;
    this.log = options.log ?? (() => undefined);
    this.maxRoutes = options.maxRoutes ?? DEFAULT_MAX_ROUTES;
    this.maxUnknownKeys = options.maxUnknownKeys ?? DEFAULT_MAX_UNKNOWN_KEYS;
  }

  attach(transport: Transport): () => void {
    const offMessage = transport.onMessage((message) => this.ingest(message));
    const offLink = transport.onLink((event) => this.handleLink(event));
    const detach = () => {
      offMessage();
      offLink();
      this.detachers = this.detachers.filter((d) => d !== detach);
    };
    this.detachers.push(detach);
    return detach;
  }

  get link(): Link {
    return this.transportLink;
  }

  ingest(message: Incoming): void {
    const parsed = parseMessage(message.topic, message.payload);
    if (parsed.kind === "ignored" || parsed.kind === "discovery" || parsed.kind === "address") return;
    if (parsed.kind === "availability" && parsed.online === false) {
      this.applyOffline(parsed.route, message);
      return;
    }

    const state = this.routeFor(parsed.route, message);
    if (!state) return;
    state.lastMessageAt = message.receivedAt;
    if (parsed.kind === "status") return;
    if (parsed.kind === "availability") {
      this.applyAvailability(state, parsed.online, message);
      return;
    }

    const live = message.origin === "live-client" || (message.origin === "unknown" && !message.retained);
    this.storeParameter(state, parsed.ref, parsed.text, message.receivedAt, live);
  }

  handleLink(event: LinkEvent): void {
    if (!event.route) {
      if (this.transportLink === event.state) return;
      this.transportLink = event.state;
      for (const state of this.routes.values()) {
        if (event.state !== "online") this.setRouteLink(state, "offline", event.reason);
        this.emit(state, { type: "transport", link: event.state });
      }
      return;
    }
    const state = this.routes.get(routeKey(event.route));
    if (!state) return;
    if (event.state === "online") {
      this.startSession(state, event.connectionId);
    } else if (!event.connectionId || event.connectionId === state.connectionId) {
      this.setRouteLink(state, event.state, event.reason);
    }
  }

  candidates(): Candidate[] {
    return [...this.routes.values()].map((s) => ({
      candidateId: s.candidateId,
      route: { ...s.route },
      firstSeenAt: s.firstSeenAt,
      lastMessageAt: s.lastMessageAt,
      link: s.link,
      recognized: Object.keys(s.fields).length > 0,
      parameterCount: s.parameters.size,
      conflict: this.hasConflict(s),
    }));
  }

  snapshot(route: Route): InstallationSnapshot | undefined {
    const s = this.routes.get(routeKey(route));
    if (!s) return undefined;
    return {
      route: { ...s.route },
      session: s.session,
      link: s.link,
      lastMessageAt: s.lastMessageAt,
      fields: { ...s.fields },
      conflict: this.hasConflict(s),
    };
  }

  /** Unknown wire keys seen so far, bounded, for extending the mapping later. */
  unmappedKeys(): string[] {
    return [...this.unknownKeys];
  }

  subscribe(route: Route, listener: (event: RouteEvent) => void): () => void {
    const state = this.ensureRoute(route, this.clock());
    if (!state) return () => undefined;
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  }

  listenerCount(): number {
    let n = 0;
    for (const s of this.routes.values()) n += s.listeners.size;
    return n;
  }

  /** Forget everything learned for a route (repair, replaced bridge); listeners stay attached. */
  reset(route: Route): void {
    const s = this.routes.get(routeKey(route));
    if (!s) return;
    s.parameters.clear();
    s.fields = {};
    s.otherConnection = undefined;
    s.connectionId = undefined;
    this.setRouteLink(s, "unknown");
  }

  dispose(): void {
    for (const detach of [...this.detachers]) detach();
    for (const s of this.routes.values()) s.listeners.clear();
    this.routes.clear();
  }

  private routeFor(route: Route, message: Incoming): RouteState | undefined {
    const state = this.ensureRoute(route, message.receivedAt);
    if (!state) return undefined;
    const connectionId = message.connectionId;
    if (connectionId && message.origin === "live-client") {
      if (state.connectionId === undefined || state.link !== "online") {
        this.startSession(state, connectionId);
      } else if (connectionId !== state.connectionId) {
        const wasConflict = this.hasConflict(state);
        state.otherConnection = { id: connectionId, seenAt: message.receivedAt };
        if (!wasConflict) {
          this.log("[registry] two connections publish", routeKey(route));
          this.emit(state, { type: "conflict", conflict: true });
        }
      }
    } else if (message.origin === "live-client" && state.link !== "online") {
      this.startSession(state, undefined);
    }
    return state;
  }

  private ensureRoute(route: Route, now: number): RouteState | undefined {
    const key = routeKey(route);
    const existing = this.routes.get(key);
    if (existing) return existing;
    if (this.routes.size >= this.maxRoutes) {
      this.log("[registry] route limit reached, ignoring", key);
      return undefined;
    }
    const state: RouteState = {
      route: { ...route },
      candidateId: candidateIdFor(route),
      firstSeenAt: now,
      lastMessageAt: now,
      link: "unknown",
      session: 0,
      connectionId: undefined,
      otherConnection: undefined,
      parameters: new Map(),
      fields: {},
      listeners: new Set(),
    };
    this.routes.set(key, state);
    return state;
  }

  /** aedes publishes a last will after the disconnect, so it must neither start a session nor end a newer one. */
  private applyOffline(route: Route, message: Incoming): void {
    const state = this.routes.get(routeKey(route));
    if (!state) return;
    const stale = !!state.connectionId && !!message.connectionId && message.connectionId !== state.connectionId;
    if (stale) return;
    state.lastMessageAt = message.receivedAt;
    this.setRouteLink(state, "offline", "bridge_reported_offline");
  }

  /** A retained "online" from an external broker only says the bridge was online when last seen: it lifts "offline" to "unknown", never starts a session. */
  private applyAvailability(state: RouteState, online: boolean | undefined, message: Incoming): void {
    if (online !== true || state.link === "online") return;
    if (message.origin === "broker-replay") {
      if (state.link === "offline") this.setRouteLink(state, "unknown", "replayed_online");
      return;
    }
    this.startSession(state, message.connectionId);
  }

  private startSession(state: RouteState, connectionId: string | undefined): void {
    if (state.link === "online" && connectionId !== undefined && connectionId === state.connectionId) return;
    state.session += 1;
    state.connectionId = connectionId;
    state.otherConnection = undefined;
    state.link = "online";
    this.emit(state, { type: "link", link: "online", session: state.session });
  }

  private setRouteLink(state: RouteState, link: Link, reason?: string): void {
    if (state.link === link) return;
    state.link = link;
    this.emit(state, { type: "link", link, session: state.session, reason });
  }

  private hasConflict(state: RouteState): boolean {
    return state.otherConnection !== undefined && this.clock() - state.otherConnection.seenAt < CONFLICT_WINDOW_MS;
  }

  private storeParameter(state: RouteState, ref: ParameterRef, text: string, receivedAt: number, live: boolean): void {
    const quality = live ? "live" : "snapshot";
    const id = `${ref.category}/${ref.source}/${ref.key}`;
    state.parameters.set(id, { value: text, receivedAt, session: state.session, quality, raw: text });

    const mapping = fieldFor(ref);
    if (!mapping) {
      if (this.unknownKeys.size < this.maxUnknownKeys) this.unknownKeys.add(id);
      return;
    }
    const normalized = normalize(text, mapping.kind);
    if (!normalized.ok) {
      this.log("[registry] invalid value for", id, normalized.reason);
      return;
    }
    if (normalized.value.type === "cleared") {
      delete state.fields[mapping.field];
      return;
    }
    this.updateField(state, mapping.field, {
      value: normalized.value.value,
      receivedAt,
      session: state.session,
      quality,
      raw: text,
    });
  }

  private updateField(state: RouteState, field: DomainField, current: Sample<FieldValue>): void {
    const previous = state.fields[field];
    if (previous && previous.receivedAt > current.receivedAt) return;
    state.fields[field] = current;
    // A repeat in a new session is still reported: it can confirm a write sent after a reconnect.
    if (previous && previous.value === current.value && previous.quality === current.quality && previous.session === current.session) return;
    const transition =
      current.quality === "live" &&
      previous !== undefined &&
      previous.quality === "live" &&
      previous.session === current.session &&
      previous.value !== current.value;
    const change: FieldChange = { field, previous, current, transition };
    this.emit(state, { type: "field", change });
  }

  private emit(state: RouteState, event: RouteEvent): void {
    for (const listener of [...state.listeners]) {
      try {
        listener(event);
      } catch (err) {
        this.log("[registry] listener failed", err);
      }
    }
  }
}
