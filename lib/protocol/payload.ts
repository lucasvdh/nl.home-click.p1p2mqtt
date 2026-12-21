import type { FieldKind, Normalized } from "./types";

const DECIMAL = /^[+-]?\d+(\.\d+)?$/;
const TRUE_WORDS = new Set(["1", "true", "on"]);
const FALSE_WORDS = new Set(["0", "false", "off"]);

export function normalize(text: string, kind: FieldKind): Normalized {
  if (text === "") return { ok: true, value: { type: "cleared" } };
  const trimmed = text.trim();
  if (kind === "text") return trimmed === "" ? { ok: false, reason: "blank text" } : { ok: true, value: { type: "text", value: trimmed } };
  if (kind === "number") {
    if (!DECIMAL.test(trimmed)) return { ok: false, reason: "not a decimal number" };
    const value = Number(trimmed);
    if (!Number.isFinite(value)) return { ok: false, reason: "not finite" };
    return { ok: true, value: { type: "number", value } };
  }
  const word = trimmed.toLowerCase();
  if (TRUE_WORDS.has(word)) return { ok: true, value: { type: "boolean", value: true } };
  if (FALSE_WORDS.has(word)) return { ok: true, value: { type: "boolean", value: false } };
  return { ok: false, reason: "not an explicit boolean" };
}
