import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PacketSizeGuard } from "../../../lib/mqtt/packet-guard";

const limits = { firstPacketMax: 100, packetMax: 1000 };

describe("PacketSizeGuard", () => {
  it("accepts small packets split over chunks", () => {
    const guard = new PacketSizeGuard(limits);
    assert.equal(guard.push(Uint8Array.from([0x10, 0x05, 1, 2])), true);
    assert.equal(guard.push(Uint8Array.from([3, 4, 5, 0x30, 0x02, 9, 9, 0xc0, 0x00])), true);
  });

  it("refuses a first packet above its limit, also with a multi-byte length", () => {
    assert.equal(new PacketSizeGuard(limits).push(Uint8Array.from([0x10, 0x65])), false);
    assert.equal(new PacketSizeGuard(limits).push(Uint8Array.from([0x10, 0x80, 0x80, 0xe8, 0x5f])), false);
  });

  it("allows larger packets after the first, up to their limit", () => {
    const guard = new PacketSizeGuard(limits);
    assert.equal(guard.push(Uint8Array.from([0x10, 0x00])), true);
    assert.equal(guard.push(Uint8Array.from([0x30, 0xe8, 0x07])), true);
    const next = new PacketSizeGuard(limits);
    next.push(Uint8Array.from([0x10, 0x00]));
    assert.equal(next.push(Uint8Array.from([0x30, 0xe9, 0x07])), false);
  });

  it("refuses a malformed length of more than four bytes", () => {
    const guard = new PacketSizeGuard({ firstPacketMax: Number.MAX_SAFE_INTEGER, packetMax: Number.MAX_SAFE_INTEGER });
    assert.equal(guard.push(Uint8Array.from([0x10, 0x80, 0x80, 0x80, 0x80, 0x01])), false);
  });
});
