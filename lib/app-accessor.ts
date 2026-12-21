import type Homey from "homey/lib/Homey";

import type { BrokerStatus, BrokerInfo } from "./app-services";
import type { Bindings } from "./bridge/bindings";
import type { BridgeRegistry } from "./bridge/registry";
import type { Transport } from "./mqtt/transport";
import type { CommandHub } from "./services/command-hub";

export interface AppServices {
  readonly registry: BridgeRegistry;
  readonly bindings: Bindings;
  transportError(): string | undefined;
  brokerInfo(): Promise<BrokerInfo>;
  brokerStatus(): BrokerStatus;
  readonly commandTransport: Pick<Transport, "sendCommand">;
  readonly commands: CommandHub;
}

export function getApp(homey: Homey): AppServices {
  return homey.app as unknown as AppServices;
}
