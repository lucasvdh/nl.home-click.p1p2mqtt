import type { Route } from "../mqtt/transport";
import { parseDiscoveryConfig } from "./discovery";
import type { IgnoreReason, ParsedMessage } from "./types";

export const PREFIX = "P1P2";
export const MAX_PAYLOAD_BYTES = 1024;

const MAX_NAME_LENGTH = 32;
const MAX_KEY_LENGTH = 64;
const CATEGORY = /^[A-Z]$/;
const SOURCE = /^[0-9A-Z]$/;
const FORBIDDEN = /[+#\u0000]/;
const DISCOVERY_PREFIX = "homeassistant";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function ignored(reason: IgnoreReason): ParsedMessage {
  return { kind: "ignored", reason };
}

function validSegment(segment: string | undefined, maxLength: number): segment is string {
  return segment !== undefined && segment !== "" && segment.length <= maxLength && !FORBIDDEN.test(segment);
}

function routeOf(device: string | undefined, bridge: string | undefined): Route | undefined {
  if (!validSegment(device, MAX_NAME_LENGTH) || !validSegment(bridge, MAX_NAME_LENGTH)) return undefined;
  return { deviceName: device, bridgeName: bridge };
}

function decode(payload: Uint8Array): { text: string } | { reason: IgnoreReason } {
  if (payload.byteLength > MAX_PAYLOAD_BYTES) return { reason: "payload_too_large" };
  try {
    return { text: utf8.decode(payload) };
  } catch {
    return { reason: "invalid_utf8" };
  }
}

/** The bridge route a P1P2/P state topic belongs to, or undefined for anything else (meter input included). */
export function parameterRoute(topic: string): Route | undefined {
  const parsed = parseParameterTopic(topic.split("/"));
  return parsed.kind === "parameter" ? parsed.route : undefined;
}

function parseParameterTopic(segments: string[], text = ""): ParsedMessage {
  if (segments[0] !== PREFIX || segments[1] !== "P") return ignored("not_p1p2");
  if (segments[2] === "meter") return ignored("meter_input");
  if (segments.length !== 7) return ignored("invalid_segment");
  const [, , device, bridge, category, source, key] = segments;
  const route = routeOf(device, bridge);
  if (!route || !CATEGORY.test(category) || !SOURCE.test(source) || !validSegment(key, MAX_KEY_LENGTH)) {
    return ignored("invalid_segment");
  }
  return { kind: "parameter", route, ref: { category, source, key }, text };
}

function parseP1P2(segments: string[], text: string): ParsedMessage {
  const channel = segments[1];
  switch (channel) {
    case "P":
      return parseParameterTopic(segments, text);
    case "R":
      return ignored("raw_packets");
    case "M":
      return ignored("state_blocks");
    case "W":
      return ignored("command_channel");
    case "S": {
      if (segments.length !== 4 && segments.length !== 5) return ignored("invalid_segment");
      const route = routeOf(segments[2], segments[3]);
      const key = segments[4];
      if (!route || (key !== undefined && !validSegment(key, MAX_KEY_LENGTH))) return ignored("invalid_segment");
      return { kind: "status", route, key, text };
    }
    case "Z":
    case "L": {
      if (segments.length !== 4) return ignored("invalid_segment");
      const route = routeOf(segments[2], segments[3]);
      if (!route) return ignored("invalid_segment");
      if (channel === "Z") return { kind: "address", route, text };
      const word = text.trim().toLowerCase();
      const online = word === "online" ? true : word === "offline" ? false : undefined;
      return { kind: "availability", route, online, text };
    }
    default:
      return ignored("unsupported_channel");
  }
}

function parseDiscovery(segments: string[], text: string): ParsedMessage {
  if (segments.length !== 5 || segments[4] !== "config") return ignored("not_bridge_discovery");
  const [, component, , objectId] = segments;
  if (!validSegment(component, MAX_KEY_LENGTH) || !validSegment(objectId, 128)) return ignored("invalid_segment");
  if (text === "") return ignored("not_bridge_discovery");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return ignored("not_bridge_discovery");
  }
  const config = parseDiscoveryConfig(json);
  const route = config?.stateTopic ? parameterRoute(config.stateTopic) : undefined;
  if (!config || !route) return ignored("not_bridge_discovery");
  return { kind: "discovery", route, objectId, component, config };
}

export function parseMessage(topic: string, payload: Uint8Array): ParsedMessage {
  const segments = topic.split("/");
  const isP1P2 = segments[0] === PREFIX;
  if (!isP1P2 && segments[0] !== DISCOVERY_PREFIX) return ignored("not_p1p2");
  if (FORBIDDEN.test(topic)) return ignored("invalid_segment");
  const decoded = decode(payload);
  if ("reason" in decoded) return ignored(decoded.reason);
  return isP1P2 ? parseP1P2(segments, decoded.text) : parseDiscovery(segments, decoded.text);
}
