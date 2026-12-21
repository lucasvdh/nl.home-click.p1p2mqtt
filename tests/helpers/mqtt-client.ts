import mqtt, { type IClientOptions, type MqttClient } from "mqtt";

export function connectClient(port: number, options: IClientOptions = {}): Promise<MqttClient> {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { reconnectPeriod: 0, connectTimeout: 3000, ...options });
    const fail = (err: Error) => {
      client.end(true);
      reject(err);
    };
    const failOnClose = () => fail(new Error("connection closed before CONNACK"));
    client.once("error", fail);
    client.once("close", failOnClose);
    client.once("connect", () => {
      // Only our own handlers: MQTT.js listens to its own "close" event to reconnect.
      client.off("error", fail);
      client.off("close", failOnClose);
      client.on("error", () => undefined);
      resolve(client);
    });
  });
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
