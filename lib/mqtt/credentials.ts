import { timingSafeEqual } from "node:crypto";

export interface BrokerCredentials {
  username: string;
  password: string;
}

/** Factory login of the P1P2MQTT firmware, prefilled in its portal. Knowing it gives no control: the ACL refuses every client on P1P2/W. */
export const BRIDGE_DEFAULT_CREDENTIALS: Readonly<BrokerCredentials> = { username: "P1P2", password: "P1P2" };

function safeEqual(expected: string, actual: Buffer | string | undefined): boolean {
  if (actual === undefined) return false;
  const a = Buffer.from(expected, "utf8");
  const b = typeof actual === "string" ? Buffer.from(actual, "utf8") : actual;
  if (a.length !== b.length) {
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

export function credentialsMatch(
  expected: BrokerCredentials,
  username: string | undefined,
  password: Buffer | undefined,
): boolean {
  const userOk = safeEqual(expected.username, username);
  const passwordOk = safeEqual(expected.password, password);
  return userOk && passwordOk;
}

export function isCredentials(value: unknown): value is BrokerCredentials {
  const c = value as Partial<BrokerCredentials> | null;
  return (
    !!c &&
    typeof c === "object" &&
    typeof c.username === "string" &&
    typeof c.password === "string" &&
    c.username.length > 0 &&
    c.password.length > 0
  );
}

export function redact(value: string | undefined): string {
  if (!value) return "<none>";
  if (value.length <= 4) return "…";
  return `…${value.slice(-4)}`;
}
