import type { CommandKind, CommandSpec } from "../services/command-types";

// Envelopes match the installer settings; effectiveRange narrows them to what the Daikin and the user allow.
export const COMMANDS: Record<CommandKind, CommandSpec> = {
  lwtAbsolute: { kind: "lwtAbsolute", feedbackField: "lwtAbsoluteHeating", modes: [0, 2], min: 25, max: 80, step: 1, cost: 1, minField: "lwtHeatingMin", maxField: "lwtHeatingMax" },
  lwtDeviation: { kind: "lwtDeviation", feedbackField: "lwtDeviation", modes: [1, 3], min: -10, max: 10, step: 1, cost: 1 },
  roomHeating: { kind: "roomHeating", feedbackField: "roomSetpoint", requires: "roomControl", min: 12, max: 30, step: 0.5, cost: 1, minField: "roomHeatingMin", maxField: "roomHeatingMax" },
  heatingOn: { kind: "heatingOn", feedbackField: "heatingOn", min: 0, max: 1, step: 1, cost: 3 },
  presetMode: { kind: "presetMode", feedbackField: "presetMode", requires: "roomControl", min: 0, max: 2, step: 1, cost: 1 },
  quietMode: { kind: "quietMode", feedbackField: "quietMode", min: 0, max: 2, step: 1, cost: 1 },
  // The firmware's template writes four hex digits, so the price tops out at 655.35.
  gasPrice: { kind: "gasPrice", feedbackField: "gasPrice", min: 0.01, max: 655.35, step: 0.01, cost: 1 },
  dhwSetpoint: { kind: "dhwSetpoint", feedbackField: "dhwSetpoint", requires: "dhw", min: 30, max: 75, step: 1, cost: 1, maxField: "dhwSetpointMax" },
  dhwOn: { kind: "dhwOn", feedbackField: "dhwOn", requires: "dhw", min: 0, max: 1, step: 1, cost: 2 },
  dhwBoost: { kind: "dhwBoost", feedbackField: "dhwBoost", requires: "dhw", min: 0, max: 1, step: 1, cost: 2 },
  auxControl: { kind: "auxControl", feedbackField: "controlFunction", min: 0, max: 1, step: 1, cost: 0, bridgeMode: true },
};

function hex(value: number, digits: number): string {
  return value.toString(16).toUpperCase().padStart(digits, "0");
}

function word(value: number, scale: number): string {
  if (!Number.isFinite(value)) throw new RangeError("value must be finite");
  const scaled = Math.round(value * scale);
  if (scaled < -0x8000 || scaled > 0xffff) throw new RangeError("value does not fit 16 bits");
  return hex(scaled < 0 ? 0x10000 + scaled : scaled, 4);
}

function byte(value: number): string {
  if (!Number.isInteger(value) || value < 0 || value > 0xff) throw new RangeError("value does not fit a byte");
  return hex(value, 2);
}

/** `E` commands exactly as Arnold's HA templates build them (P1P2_ParameterConversion.h, commit 56fa520). */
export function encodeCommand(kind: CommandKind, value: number): string {
  switch (kind) {
    case "roomHeating":
      return `E360000${word(value, 10)}`;
    case "dhwSetpoint":
      return `E360003${word(value, 10)}`;
    case "lwtAbsolute":
      return `E360006${word(value, 10)}`;
    case "lwtDeviation":
      return `E360008${word(value, 10)}`;
    case "heatingOn":
      return `E35002F${byte(value)} 350031${byte(value)} 35002D${byte(value)}`;
    case "dhwOn":
      return `E350040${byte(value)} 35003E${byte(value)}`;
    case "dhwBoost":
      return `E350048${byte(value)} 350046${byte(value)}`;
    case "presetMode":
      return `E3A0049${byte(value)}`;
    case "quietMode":
      return `E3A004C${byte(value)}`;
    case "gasPrice":
      return `E3D001F${word(value, 100)}`;
    case "auxControl":
      return value === 1 ? "L1" : "L0";
  }
}
