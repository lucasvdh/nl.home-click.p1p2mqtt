// One shared credential for every bridge in v1: routes are not isolated per bridge, so these rules
// only keep bridges from commanding each other and from reading other routes' commands.
// See docs/development/implementation-plan.md.

export type Principal = "bridge";

export interface AclDecision {
  allowed: boolean;
  reason?: string;
}

const ALLOW: AclDecision = { allowed: true };
const deny = (reason: string): AclDecision => ({ allowed: false, reason });

const BRIDGE_PUBLISH_CHANNELS = new Set(["P", "S", "R", "L", "Z", "M"]);
const NAME = /^[^/#+\s]{1,64}$/;
const MAX_TOPIC_LENGTH = 256;

function hasWildcard(topic: string): boolean {
  return topic.includes("#") || topic.includes("+");
}

function isName(segment: string | undefined): segment is string {
  return segment !== undefined && NAME.test(segment);
}

function basicTopicProblem(topic: string): string | undefined {
  if (topic.length === 0) return "empty topic";
  if (topic.length > MAX_TOPIC_LENGTH) return "topic too long";
  if (topic.includes("\u0000")) return "null character";
  if (topic.startsWith("$")) return "reserved topic";
  return undefined;
}

export function canPublish(_principal: Principal, topic: string): AclDecision {
  const problem = basicTopicProblem(topic);
  if (problem) return deny(problem);
  if (hasWildcard(topic)) return deny("wildcard in topic name");

  const segments = topic.split("/");
  if (segments[0] === "homeassistant") {
    return segments.length >= 2 ? ALLOW : deny("bare homeassistant topic");
  }
  if (segments[0] !== "P1P2") return deny("outside P1P2 and homeassistant");

  const channel = segments[1];
  if (channel === "W") return deny("bridges never publish commands");
  if (channel === undefined || !BRIDGE_PUBLISH_CHANNELS.has(channel)) return deny("unsupported channel");
  if (channel === "P" && segments[2] === "meter") return deny("meter input is not published by bridges");
  if (!isName(segments[2])) return deny("missing device name");
  return ALLOW;
}

export function canSubscribe(_principal: Principal, filter: string): AclDecision {
  const problem = basicTopicProblem(filter);
  if (problem) return deny(problem);
  const s = filter.split("/");

  if (s[0] === "homeassistant") {
    if (filter === "homeassistant/status") return ALLOW;
    // Used while the bridge deletes its own discovery configs.
    if (s.length === 3 && isName(s[1]) && s[2] === "#") return ALLOW;
    return deny("homeassistant filter not allowed");
  }
  if (s[0] !== "P1P2") return deny("outside P1P2 and homeassistant");

  const channel = s[1];
  if (channel === "W") {
    if (s.length === 2) return ALLOW;
    if (s.length === 4 && isName(s[2]) && isName(s[3])) return ALLOW;
    return deny("command filters must name one route");
  }
  if (channel === "P" && s[2] === "meter") {
    return s.length === 6 && s[3] === "U" && s[4] === "9" && isName(s[5]) ? ALLOW : deny("meter filter not allowed");
  }
  if (channel === "M") {
    if (!isName(s[2]) || !isName(s[3])) return deny("state block filters must name one route");
    return s.slice(4).every((seg, i, rest) => seg === "+" || (seg === "#" && i === rest.length - 1) || isName(seg))
      ? ALLOW
      : deny("invalid state block filter");
  }
  // Used while the bridge deletes its own retained data (`P1P2/<channel>/#`).
  if (s.length === 3 && s[2] === "#" && isName(channel) && channel.length === 1 && channel !== "W") return ALLOW;
  return deny("filter not allowed");
}
