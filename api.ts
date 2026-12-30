import type Homey from "homey/lib/Homey";

import { getApp } from "./lib/app-accessor";
import type { BrokerSettings } from "./lib/app-services";

module.exports = {
  async getBroker({ homey }: { homey: Homey }): Promise<BrokerSettings> {
    return getApp(homey).brokerSettings();
  },

  async setBroker({ homey, body }: { homey: Homey; body: unknown }): Promise<BrokerSettings> {
    const app = getApp(homey);
    app.changeBroker(body);
    return app.brokerSettings();
  },
};
