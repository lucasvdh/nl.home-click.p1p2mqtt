import type { Link, Route } from "../mqtt/transport";
import type { DomainField } from "../protocol/types";

export type Quality = "live" | "snapshot" | "unknown" | "invalid";

export interface Sample<T> {
  value: T;
  receivedAt: number;
  session: number;
  quality: Quality;
  /** Payload as received, kept for diagnostics only. */
  raw?: string;
}

export type FieldValue = number | boolean | string;

export type FieldSamples = Partial<Record<DomainField, Sample<FieldValue>>>;

export interface Candidate {
  /** Stable for a route: list_devices returns the same id on every call. */
  candidateId: string;
  route: Route;
  firstSeenAt: number;
  lastMessageAt: number;
  link: Link;
  /** At least one known E-series field arrived, so this looks like an Altherma bridge. */
  recognized: boolean;
  parameterCount: number;
  /** Two broker connections publish this route at once; commands would reach both. */
  conflict: boolean;
}

export interface InstallationSnapshot {
  route: Route;
  session: number;
  link: Link;
  lastMessageAt: number | undefined;
  fields: FieldSamples;
  conflict: boolean;
}

export interface FieldChange {
  field: DomainField;
  previous: Sample<FieldValue> | undefined;
  current: Sample<FieldValue>;
  /** True only for a live change against a live value of the same session: safe to fire a Flow trigger. */
  transition: boolean;
}

export type RouteEvent =
  | { type: "field"; change: FieldChange }
  | { type: "link"; link: Link; session: number; reason?: string }
  | { type: "conflict"; conflict: boolean }
  | { type: "transport"; link: Link };
