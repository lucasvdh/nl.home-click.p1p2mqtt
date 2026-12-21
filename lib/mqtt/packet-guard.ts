/**
 * Follows the MQTT fixed headers on a raw byte stream and refuses a packet whose announced length
 * is too large, before Aedes buffers it: Aedes 0.51 accepts packets up to 256 MB.
 */
export class PacketSizeGuard {
  private state: "header" | "length" | "body" = "header";
  private length = 0;
  private multiplier = 1;
  private remaining = 0;
  private packets = 0;

  constructor(private readonly limits: { firstPacketMax: number; packetMax: number }) {}

  /** False when the stream must be closed. */
  push(chunk: Uint8Array): boolean {
    let i = 0;
    while (i < chunk.length) {
      if (this.state === "header") {
        i++;
        this.state = "length";
        this.length = 0;
        this.multiplier = 1;
      } else if (this.state === "length") {
        const byte = chunk[i++];
        this.length += (byte & 0x7f) * this.multiplier;
        const max = this.packets === 0 ? this.limits.firstPacketMax : this.limits.packetMax;
        if (this.length > max) return false;
        if (byte & 0x80) {
          this.multiplier *= 128;
          if (this.multiplier > 128 ** 3) return false;
          continue;
        }
        this.packets++;
        this.remaining = this.length;
        this.state = this.remaining > 0 ? "body" : "header";
      } else {
        const take = Math.min(this.remaining, chunk.length - i);
        i += take;
        this.remaining -= take;
        if (this.remaining === 0) this.state = "header";
      }
    }
    return true;
  }
}
