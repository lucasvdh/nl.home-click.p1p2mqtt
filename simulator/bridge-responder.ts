import type { MqttClient } from "mqtt";

import type { Route } from "../lib/mqtt/transport";
import { NODE_TIMERS, type Log, type TimerHost } from "../lib/timer-host";

export type ResponderBehaviour = "confirm" | "ignore" | "reject";

export interface ResponderOptions {
  route: Route;
  auxController?: boolean;
  mode?: 0 | 1 | 2 | 3;
  absHeating?: number;
  deviation?: number;
  /** C-07: true for room-thermostat control (RT), false for supply temperature control (LWT). */
  roomControl?: boolean;
  dhw?: boolean;
  budget?: number;
  refillMs?: number;
  confirmDelayMs?: number;
  behaviour?: ResponderBehaviour;
  timers?: TimerHost;
  log?: Log;
}

export interface ReceivedCommand {
  topic: string;
  text: string;
  retain: boolean;
}

export interface ResponderState {
  auxController: boolean;
  absHeating: number;
  deviation: number;
  budget: number;
  writesRefusedBudget: number;
  commands: ReceivedCommand[];
  writes: Array<{ packetType: number; param: number; value: number }>;
  /** Last payload the simulated Daikin reported per topic suffix, such as `S/0/Altherma_On`. */
  reported: Record<string, string>;
}

export interface Write {
  packetType: number;
  param: number;
  raw: number;
}

function signed16(word: number): number {
  return word >= 0x8000 ? word - 0x10000 : word;
}

interface Feedback {
  topic: string;
  decode: (raw: number) => number;
  format: (value: number) => string;
}

const tenths: Pick<Feedback, "decode" | "format"> = { decode: (raw) => signed16(raw) / 10, format: (v) => v.toFixed(1) };
const plain: Pick<Feedback, "decode" | "format"> = { decode: (raw) => raw, format: (v) => String(v) };

/** Parameters the simulated Daikin accepts, keyed `pt/param`; a write to a parameter without feedback is accepted silently. */
const PARAMETERS: Record<string, Feedback | null> = {
  "36/0000": { topic: "S/0/Room_Heating_Setpoint", ...tenths },
  "36/0003": { topic: "S/0/DHW_Setpoint", ...tenths },
  "36/0006": { topic: "S/0/Abs_Heating", ...tenths },
  "36/0008": { topic: "S/0/Deviation_Heating", decode: (raw) => signed16(raw) / 10, format: (v) => String(Math.round(v)) },
  "35/002F": { topic: "S/0/Altherma_On", ...plain },
  "35/0031": null,
  "35/002D": null,
  "35/0040": { topic: "S/1/DHW", ...plain },
  "35/003E": null,
  "35/0048": { topic: "S/0/DHW_Boost", ...plain },
  "35/0046": null,
  "3A/0049": { topic: "C/9/Preset_Mode", ...plain },
  "3A/004C": { topic: "C/9/Quiet_Mode", ...plain },
  "3D/001F": { topic: "S/0/Gas", decode: (raw) => raw / 100, format: (v) => v.toFixed(2) },
};

function key(write: Pick<Write, "packetType" | "param">): string {
  return `${write.packetType.toString(16).toUpperCase().padStart(2, "0")}/${write.param.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Parses an `E` line like the firmware's sscanf("%2hhx%4x%8lx"): space separated writes, the value one to eight hex digits. */
export function parseWrites(text: string): Write[] | undefined {
  const trimmed = text.trim();
  if (!/^E/i.test(trimmed)) return undefined;
  const writes: Write[] = [];
  for (const token of trimmed.slice(1).trim().split(/\s+/)) {
    const match = /^([0-9A-F]{2})([0-9A-F]{4})([0-9A-F]{1,8})$/i.exec(token);
    if (!match) return undefined;
    writes.push({ packetType: parseInt(match[1], 16), param: parseInt(match[2], 16), raw: parseInt(match[3], 16) });
  }
  return writes.length > 0 ? writes : undefined;
}

/** Plays the bridge and the Daikin for E-series parameter writes: L1 check, write budget, delayed feedback. */
export function attachResponder(client: MqttClient, options: ResponderOptions): { stop(): void; state(): ResponderState } {
  const timers = options.timers ?? NODE_TIMERS;
  const log = options.log ?? (() => undefined);
  const behaviour = options.behaviour ?? "confirm";
  const initialBudget = options.budget ?? 10;
  const { deviceName, bridgeName } = options.route;
  const base = `P1P2/P/${deviceName}/${bridgeName}`;
  const statusTopic = `P1P2/S/${deviceName}/${bridgeName}`;
  const commandTopics = new Set(["P1P2/W", `P1P2/W/${deviceName}/${bridgeName}`]);
  const pending = new Set<NodeJS.Timeout>();
  let refillTimer: NodeJS.Timeout | undefined;
  let stopped = false;

  const state: ResponderState = {
    auxController: options.auxController ?? true,
    absHeating: options.absHeating ?? 35,
    deviation: options.deviation ?? 0,
    budget: initialBudget,
    writesRefusedBudget: 0,
    commands: [],
    writes: [],
    reported: {},
  };

  const publish = (topic: string, payload: string, retain = true) => {
    if (stopped) return;
    client.publish(topic, payload, { qos: 0, retain }, (err) => {
      if (err) log("[responder] publish failed", topic, err.message);
    });
  };
  const report = (suffix: string, payload: string) => {
    state.reported[suffix] = payload;
    publish(`${base}/${suffix}`, payload);
  };
  const publishControl = () => publish(`${base}/A/8/Control_Function`, state.auxController ? "1" : "0");
  const publishBudget = () => publish(`${base}/S/8/Write_Budget`, String(state.budget));
  const status = (text: string) => publish(statusTopic, text, false);

  const later = (ms: number, fn: () => void) => {
    const timer = timers.setTimeout(() => {
      pending.delete(timer);
      if (!stopped) fn();
    }, ms);
    pending.add(timer);
  };

  const applyWrites = (writes: Write[]) => {
    if (!state.auxController) {
      status("* Requires L1");
      return;
    }
    if (writes.some((w) => !(key(w) in PARAMETERS))) {
      status(`* Write ignored by simulator: ${writes.map(key).join(" ")}`);
      return;
    }
    if (state.budget < writes.length) {
      state.writesRefusedBudget += 1;
      status("* No write budget left");
      publish(`${base}/A/8/Writes_Refused_Budget`, String(state.writesRefusedBudget));
      return;
    }
    state.budget -= writes.length;
    publishBudget();
    status("* Scheduling write");
    for (const write of writes) {
      const feedback = PARAMETERS[key(write)];
      if (!feedback) continue;
      const value = feedback.decode(write.raw);
      state.writes.push({ packetType: write.packetType, param: write.param, value });
      if (behaviour === "ignore") continue;
      later(options.confirmDelayMs ?? 3000, () => {
        if (behaviour === "confirm") {
          if (feedback.topic === "S/0/Abs_Heating") state.absHeating = value;
          if (feedback.topic === "S/0/Deviation_Heating") state.deviation = value;
          state.reported[feedback.topic] = feedback.format(value);
        }
        const reported = state.reported[feedback.topic];
        if (reported !== undefined) publish(`${base}/${feedback.topic}`, reported);
      });
    }
  };

  const onMessage = (topic: string, payload: Buffer, packet: { retain?: boolean }) => {
    if (!commandTopics.has(topic)) return;
    const text = payload.toString("utf8");
    const retain = packet.retain === true;
    state.commands.push({ topic, text, retain });
    log(`[responder] command on ${topic} (retain=${retain}): ${text}`);
    if (retain) log("[responder] WARNING: command arrived retained; commands must never be retained");
    const writes = parseWrites(text);
    if (writes) {
      applyWrites(writes);
      return;
    }
    const upper = text.trim().toUpperCase();
    if (upper === "L1" || upper === "L0") {
      state.auxController = upper === "L1";
      publishControl();
    }
  };

  const refill = () => {
    refillTimer = timers.setTimeout(() => {
      if (stopped) return;
      if (state.budget < initialBudget) {
        state.budget += 1;
        publishBudget();
      }
      refill();
    }, options.refillMs ?? 3_600_000);
  };

  client.on("message", onMessage);
  publishControl();
  publish(`${base}/S/0/Program_WD_Abs`, String(options.mode ?? 1));
  report("S/0/Abs_Heating", state.absHeating.toFixed(1));
  report("S/0/Deviation_Heating", String(Math.round(state.deviation)));
  report("C/9/RT", options.roomControl === false ? "0" : "1");
  report("S/0/Room_Heating_Setpoint", "20.0");
  report("S/0/Altherma_On", "1");
  report("C/9/Preset_Mode", "2");
  report("C/9/Quiet_Mode", "0");
  report("S/0/Gas", "1.00");
  if (options.dhw) {
    report("S/0/DHW_Setpoint", "48.0");
    report("S/1/DHW", "1");
    report("S/0/DHW_Boost", "0");
  }
  publishBudget();
  refill();

  return {
    stop() {
      stopped = true;
      client.off("message", onMessage);
      timers.clearTimeout(refillTimer);
      for (const timer of pending) timers.clearTimeout(timer);
      pending.clear();
    },
    state: () => ({ ...state, commands: [...state.commands], writes: [...state.writes] }),
  };
}
