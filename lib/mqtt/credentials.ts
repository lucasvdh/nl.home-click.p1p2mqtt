import { randomBytes, timingSafeEqual } from "node:crypto";

export interface BrokerCredentials {
  username: string;
  password: string;
}

export type RandomSource = (size: number) => Buffer;

const PASSWORD_LENGTH = 24;

export function generateCredentials(random: RandomSource = randomBytes): BrokerCredentials {
  const username = `homey-${random(3).toString("hex")}`;
  // base64url only uses A-Z, a-z, 0-9, "-" and "_", which the bridge's WiFiManager form accepts as typed.
  const password = random(18).toString("base64url").slice(0, PASSWORD_LENGTH);
  return { username, password };
}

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
