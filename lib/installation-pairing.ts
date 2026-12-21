import { randomUUID } from "node:crypto";

import type Homey from "homey";

import { getApp } from "./app-accessor";
import { routeKey } from "./mqtt/transport";
import { E_SERIES_MAPPING_VERSION } from "./protocol/e-series";
import { STORE } from "./settings-keys";

/** Pairing is the same for every role: the heat pump and the thermostat of one bridge share its installation id. */
export function registerPairing(driver: Homey.Driver, session: Homey.Driver.PairSession, name: (bridge: string) => string): void {
  const homey = driver.homey;
  const app = getApp(homey);
  const sessionIds = new Map<string, string>();

  session.setHandler("broker_info", async () => app.brokerInfo());
  session.setHandler("broker_status", async () => app.brokerStatus());
  session.setHandler("use_external_broker", async (input: unknown) => app.useExternalBroker((input ?? {})));
  session.setHandler("use_embedded_broker", async () => app.useEmbeddedBroker());
  session.setHandler("list_devices", async () => {
    const candidates = app.registry.candidates().filter((c) => c.recognized);
    const usable = candidates.filter((c) => !c.conflict);
    if (usable.length === 0) {
      const conflicted = candidates.find((c) => c.conflict);
      if (conflicted) throw new Error(homey.__("pair.conflict", { name: routeKey(conflicted.route) }));
      throw new Error(app.transportError() ?? homey.__("pair.no_candidates"));
    }
    return usable.map((c) => {
      const key = routeKey(c.route);
      const installationId = app.bindings.byRoute(c.route)?.installationId ?? sessionIds.get(key) ?? randomUUID();
      sessionIds.set(key, installationId);
      return {
        name: name(c.route.deviceName === "P1P2MQTT" ? c.route.bridgeName : key),
        data: { id: installationId },
        store: { [STORE.ROUTE]: c.route, [STORE.MAPPING_VERSION]: E_SERIES_MAPPING_VERSION },
        settings: { route_device: c.route.deviceName, route_bridge: c.route.bridgeName },
      };
    });
  });
}
