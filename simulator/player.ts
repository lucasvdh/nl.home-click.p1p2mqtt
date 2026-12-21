import type { MqttClient } from "mqtt";

import type { Route } from "../lib/mqtt/transport";
import { NODE_TIMERS, type TimerHost } from "../lib/timer-host";
import type { Scenario, ScenarioEvent } from "./scenario";

export const DEFAULT_ROUTE: Route = { deviceName: "P1P2MQTT", bridgeName: "bridge0" };

export type ScenarioAction = "connect" | "disconnect" | "silence";

export interface PlayOptions {
  /** 10 plays ten times faster than the timestamps in the scenario. */
  speed?: number;
  timers?: TimerHost;
  route?: Route;
  onAction?: (action: ScenarioAction, at: number) => void | Promise<void>;
  onPublished?: (topic: string, payload: string, retain: boolean) => void;
}

export interface Playback {
  done: Promise<void>;
  stop(): void;
}

/** Moves a scenario written for P1P2MQTT/bridge0 to another route; meter and discovery topics stay as they are. */
export function rewriteRoute(topic: string, route: Route): string {
  const s = topic.split("/");
  if (s[0] !== "P1P2" || s.length < 4) return topic;
  if (s[1] === "P" && s[2] === "meter") return topic;
  if (s[2] !== DEFAULT_ROUTE.deviceName || s[3] !== DEFAULT_ROUTE.bridgeName) return topic;
  s[2] = route.deviceName;
  s[3] = route.bridgeName;
  return s.join("/");
}

function publish(client: MqttClient, topic: string, payload: string, retain: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    // A broker that refuses a PUBLISH drops the connection, and MQTT.js then never calls back.
    const onClose = () => reject(new Error(`connection closed while publishing ${topic}`));
    client.once("close", onClose);
    client.publish(topic, payload, { qos: 0, retain }, (err) => {
      client.off("close", onClose);
      if (err) reject(err);
      else resolve();
    });
  });
}

export function playScenario(client: MqttClient, scenario: Scenario, options: PlayOptions = {}): Playback {
  const speed = options.speed && options.speed > 0 ? options.speed : 1;
  const timers = options.timers ?? NODE_TIMERS;
  const route = options.route ?? DEFAULT_ROUTE;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      wake = resolve;
      timer = timers.setTimeout(resolve, ms);
    });

  const run = async (event: ScenarioEvent): Promise<void> => {
    if ("action" in event) {
      await options.onAction?.(event.action, event.at);
      return;
    }
    const topic = rewriteRoute(event.topic, route);
    const retain = event.retain === true;
    await publish(client, topic, event.payload, retain);
    options.onPublished?.(topic, event.payload, retain);
  };

  const done = (async () => {
    let previousAt = 0;
    for (const event of scenario.events) {
      if (stopped) return;
      const delay = (event.at - previousAt) / speed;
      previousAt = event.at;
      if (delay > 0) await sleep(delay);
      if (stopped) return;
      await run(event);
    }
  })();

  return {
    done,
    stop() {
      stopped = true;
      timers.clearTimeout(timer);
      wake?.();
    },
  };
}
