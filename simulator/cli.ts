import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import mqtt, { type IClientOptions, type MqttClient } from "mqtt";

import type { Route } from "../lib/mqtt/transport";
import { attachResponder, type ResponderBehaviour } from "./bridge-responder";
import { DEFAULT_ROUTE, playScenario } from "./player";
import { loadScenario } from "./scenario";

const REPO_ROOT = resolve(__dirname, "..", "..");
const NAMED_SCENARIOS: Record<string, string> = {
  hybrid: "tests/fixtures/synthetic/hybrid-startup.jsonl",
  handoff: "tests/fixtures/synthetic/handoff-example.jsonl",
};

const HELP = `Simulates a P1P2MQTT bridge: connects to an MQTT broker like the firmware and plays a JSONL scenario.

Usage: npm run simulator -- --scenario hybrid [options]

  --scenario <name|path>  ${Object.keys(NAMED_SCENARIOS).join(", ")}, or a path to a .jsonl file (default hybrid)
  --host <ip>             broker address (default 127.0.0.1)
  --port <n>              broker port (default 1883)
  --username <user>       or env P1P2_SIM_USERNAME
  --password <pass>       or env P1P2_SIM_PASSWORD
  --device <name>         device name in the topics (default ${DEFAULT_ROUTE.deviceName})
  --bridge <name>         bridge name in the topics (default ${DEFAULT_ROUTE.bridgeName})
  --speed <n>             play n times faster (default 1)
  --loop                  start again after the last event
  --no-control            the bridge is not auxiliary controller (L1), so writes are refused
  --mode <0-3>            Daikin LWT setpoint mode: 0 absolute, 1 weather dependent (default), 2/3 with schedule
  --budget <n>            initial write budget (default 10)
  --confirm-delay <ms>    delay before the Daikin reports a written setting (default 3000)
  --behaviour <b>         confirm (default), ignore (never reports), reject (reports the old value)
  --help`;

function scenarioPath(value: string): string {
  const named = NAMED_SCENARIOS[value];
  if (named) return join(REPO_ROOT, named);
  const fromCwd = resolve(value);
  return existsSync(fromCwd) ? fromCwd : resolve(REPO_ROOT, value);
}

function connect(url: string, options: IClientOptions): Promise<MqttClient> {
  return new Promise((resolvePromise, reject) => {
    const client = mqtt.connect(url, options);
    const onError = (err: Error) => {
      client.end(true);
      reject(err);
    };
    client.once("error", onError);
    client.once("connect", () => {
      client.off("error", onError);
      resolvePromise(client);
    });
  });
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string", default: "hybrid" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "1883" },
      username: { type: "string" },
      password: { type: "string" },
      device: { type: "string", default: DEFAULT_ROUTE.deviceName },
      bridge: { type: "string", default: DEFAULT_ROUTE.bridgeName },
      speed: { type: "string", default: "1" },
      loop: { type: "boolean", default: false },
      "no-control": { type: "boolean", default: false },
      mode: { type: "string", default: "1" },
      budget: { type: "string", default: "10" },
      "confirm-delay": { type: "string", default: "3000" },
      behaviour: { type: "string", default: "confirm" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(HELP);
    return;
  }

  const route: Route = { deviceName: values.device, bridgeName: values.bridge };
  const scenario = loadScenario(scenarioPath(values.scenario));
  const availability = `P1P2/L/${route.deviceName}/${route.bridgeName}`;
  const url = `mqtt://${values.host}:${Number(values.port)}`;

  const client = await connect(url, {
    clientId: `${route.deviceName}_${route.bridgeName}`,
    username: values.username ?? process.env.P1P2_SIM_USERNAME,
    password: values.password ?? process.env.P1P2_SIM_PASSWORD,
    reconnectPeriod: 5000,
    will: { topic: availability, payload: Buffer.from("offline"), qos: 1, retain: true },
  });
  console.log(`[sim] connected to ${url} as ${route.deviceName}/${route.bridgeName}`);
  client.on("error", (err) => console.error("[sim] mqtt error:", err.message));
  await client.subscribeAsync([`P1P2/W`, `P1P2/W/${route.deviceName}/${route.bridgeName}`], { qos: 1 });
  await client.publishAsync(availability, "online", { qos: 1, retain: true });

  const mode = Number(values.mode);
  const behaviour = values.behaviour as ResponderBehaviour;
  if (![0, 1, 2, 3].includes(mode)) throw new Error("--mode must be 0, 1, 2 or 3");
  if (!["confirm", "ignore", "reject"].includes(behaviour)) throw new Error("--behaviour must be confirm, ignore or reject");
  const responder = attachResponder(client, {
    route,
    auxController: !values["no-control"],
    mode: mode as 0 | 1 | 2 | 3,
    budget: Number(values.budget),
    confirmDelayMs: Number(values["confirm-delay"]),
    behaviour,
    log: (...args: unknown[]) => console.log("[sim]", ...args),
  });

  let stopping = false;
  process.once("SIGINT", () => {
    stopping = true;
    responder.stop();
    console.log("[sim] stopping");
    client.end(true, () => process.exit(0));
  });

  do {
    const playback = playScenario(client, scenario, {
      speed: Number(values.speed),
      route,
      onPublished: (topic, payload, retain) => console.log(`[sim] ${topic} ${payload}${retain ? " (retained)" : ""}`),
      onAction: (action) => {
        console.log(`[sim] scenario action: ${action}`);
      },
    });
    await playback.done;
  } while (values.loop && !stopping);
  console.log("[sim] scenario finished; still connected, Ctrl+C to stop");
}

main().catch((err: unknown) => {
  console.error("[sim]", err instanceof Error ? err.message : err);
  process.exit(1);
});
