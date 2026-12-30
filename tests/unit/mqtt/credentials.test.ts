import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { credentialsMatch, isCredentials, redact } from "../../../lib/mqtt/credentials";

describe("broker credentials", () => {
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
