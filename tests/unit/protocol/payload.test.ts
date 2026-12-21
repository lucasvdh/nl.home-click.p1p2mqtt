import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { normalize } from "../../../lib/protocol/payload";

describe("normalize", () => {
  it("reads explicit booleans and never treats \"0\" as true", () => {
    assert.deepEqual(normalize("0", "boolean"), { ok: true, value: { type: "boolean", value: false } });
    assert.deepEqual(normalize("1", "boolean"), { ok: true, value: { type: "boolean", value: true } });
    for (const word of ["ON", "true", "On"]) assert.deepEqual(normalize(word, "boolean"), { ok: true, value: { type: "boolean", value: true } });
    for (const word of ["OFF", "false"]) assert.deepEqual(normalize(word, "boolean"), { ok: true, value: { type: "boolean", value: false } });
  });

  it("rejects other boolean payloads instead of guessing", () => {
    for (const text of ["2", "yes", "-1", " ", "0.0", "null"]) assert.equal(normalize(text, "boolean").ok, false, text);
  });

  it("treats an empty payload as cleared, not as zero or false", () => {
    assert.deepEqual(normalize("", "number"), { ok: true, value: { type: "cleared" } });
    assert.deepEqual(normalize("", "boolean"), { ok: true, value: { type: "cleared" } });
  });

  it("reads strict decimal numbers", () => {
    assert.deepEqual(normalize("22.750", "number"), { ok: true, value: { type: "number", value: 22.75 } });
    assert.deepEqual(normalize("-3.5", "number"), { ok: true, value: { type: "number", value: -3.5 } });
    assert.deepEqual(normalize("20713", "number"), { ok: true, value: { type: "number", value: 20713 } });
    assert.deepEqual(normalize(" 7 ", "number"), { ok: true, value: { type: "number", value: 7 } });
  });

  it("rejects non-decimal numbers", () => {
    for (const text of ["abc", "1e3", "0x10", "NaN", "Infinity", " ", "1.", ".5", "1,5", "--1"]) {
      assert.equal(normalize(text, "number").ok, false, text);
    }
  });

  it("keeps text payloads such as hex error codes as trimmed text", () => {
    assert.deepEqual(normalize("0x4D", "text"), { ok: true, value: { type: "text", value: "0x4D" } });
    assert.deepEqual(normalize(" 0x00 ", "text"), { ok: true, value: { type: "text", value: "0x00" } });
    assert.deepEqual(normalize("", "text"), { ok: true, value: { type: "cleared" } });
    assert.equal(normalize("  ", "text").ok, false);
  });
});
