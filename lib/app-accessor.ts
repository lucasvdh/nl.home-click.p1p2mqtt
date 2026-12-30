import type Homey from "homey/lib/Homey";

import type { BrokerInfo, BrokerSettings, BrokerStatus, ExternalBrokerInput } from "./app-services";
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
  /** Tests the broker first; on any failure the current broker stays in use. */
  useExternalBroker(input: ExternalBrokerInput): Promise<BrokerInfo>;
  useEmbeddedBroker(): Promise<BrokerInfo>;
  brokerSettings(): Promise<BrokerSettings>;
  /** Starts the change and returns at once; the outcome shows in `brokerSettings()`. */
  changeBroker(request: unknown): void;
  readonly commandTransport: Pick<Transport, "sendCommand">;
  readonly commands: CommandHub;
}

export function getApp(homey: Homey): AppServices {
  return homey.app as unknown as AppServices;
}
