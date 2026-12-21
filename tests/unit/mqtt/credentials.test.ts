import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { credentialsMatch, generateCredentials, isCredentials, redact } from "../../../lib/mqtt/credentials";

describe("broker credentials", () => {
  it("generates a homey- username and a 24 character URL-safe password", () => {
    const { username, password } = generateCredentials();
    assert.match(username, /^homey-[0-9a-f]{6}$/);
    assert.match(password, /^[A-Za-z0-9_-]{24}$/);
  });

  it("generates different credentials every time", () => {
    assert.notDeepEqual(generateCredentials(), generateCredentials());
  });

  it("uses the injected random source", () => {
    const zeros = (size: number) => Buffer.alloc(size);
    assert.deepEqual(generateCredentials(zeros), { username: "homey-000000", password: "A".repeat(24) });
  });

  it("matches only the exact username and password", () => {
    const expected = { username: "homey-abc123", password: "s3cret-password" };
    assert.equal(credentialsMatch(expected, "homey-abc123", Buffer.from("s3cret-password")), true);
    assert.equal(credentialsMatch(expected, "homey-abc123", Buffer.from("s3cret-passwore")), false);
    assert.equal(credentialsMatch(expected, "homey-abc123", Buffer.from("short")), false);
    assert.equal(credentialsMatch(expected, "homey-other", Buffer.from("s3cret-password")), false);
    assert.equal(credentialsMatch(expected, undefined, Buffer.from("s3cret-password")), false);
    assert.equal(credentialsMatch(expected, "homey-abc123", undefined), false);
  });

  it("recognizes stored credentials", () => {
    assert.equal(isCredentials({ username: "a", password: "b" }), true);
    assert.equal(isCredentials({ username: "", password: "b" }), false);
    assert.equal(isCredentials({ username: "a" }), false);
    assert.equal(isCredentials(null), false);
    assert.equal(isCredentials("a:b"), false);
  });

  it("redacts all but the last four characters", () => {
    assert.equal(redact("abcdefgh"), "…efgh");
    assert.equal(redact("abc"), "…");
    assert.equal(redact(undefined), "<none>");
  });
});
