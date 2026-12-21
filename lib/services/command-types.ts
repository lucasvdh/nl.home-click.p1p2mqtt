import { AppError } from "../errors";
import type { DomainField } from "../protocol/types";

export type CommandKind =
  | "lwtAbsolute"
  | "lwtDeviation"
  | "roomHeating"
  | "heatingOn"
  | "presetMode"
  | "quietMode"
  | "gasPrice"
  | "dhwSetpoint"
  | "dhwOn"
  | "dhwBoost"
  | "auxControl";

export interface CommandSpec {
  kind: CommandKind;
  /** The setting the Daikin reports back; never the measured temperature. Booleans compare as 0/1. */
  feedbackField: DomainField;
  /** Values of `lwtSetpointMode` in which this command applies. */
  modes?: readonly number[];
  requires?: "roomControl" | "dhw";
  min: number;
  max: number;
  step: number;
  /** Writes it takes from the bridge's budget. */
  cost: number;
  /** A mode of the bridge itself (L1/L0): it needs neither L1 nor write budget. */
  bridgeMode?: true;
  minField?: DomainField;
  maxField?: DomainField;
}

export interface ControlPolicy {
  enabled: boolean;
  maxSupply: number;
}

export type CommandErrorCode =
  | "control_disabled"
  | "not_aux_controller"
  | "route_conflict"
  | "bridge_offline"
  | "mode_unknown"
  | "state_unknown"
  | "mode_mismatch"
  | "no_room_control"
  | "not_supported"
  | "out_of_range"
  | "above_max"
  | "invalid_step"
  | "no_budget"
  | "busy"
  | "superseded"
  | "timeout"
  | "session_changed"
  | "transport_failed"
  | "disposed";

export class CommandError extends AppError {
  constructor(
    readonly code: CommandErrorCode,
    message: string,
    readonly details: { min?: number; max?: number; step?: number } = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export interface CommandOutcome {
  status: "confirmed" | "unchanged";
  kind: CommandKind;
  value: number;
  at: number;
}
