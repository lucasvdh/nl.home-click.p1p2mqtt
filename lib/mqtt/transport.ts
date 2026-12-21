export type Link = "connecting" | "online" | "offline" | "unknown";

export interface Route {
  deviceName: string;
  bridgeName: string;
}

export type Origin = "live-client" | "broker-replay" | "unknown";

export interface Incoming {
  topic: string;
  payload: Uint8Array;
  receivedAt: number;
  retained: boolean;
  origin: Origin;
  /** Authenticated broker user that published it; only known in embedded mode. */
  principal?: string;
  /** Broker connection the message arrived on; a new connection means a new session. */
  connectionId?: string;
}

export interface LinkEvent {
  state: Link;
  /** Set when the event concerns one bridge; absent for the transport as a whole. */
  route?: Route;
  connectionId?: string;
  reason?: string;
}

export interface Transport {
  readonly mode: "embedded" | "external";
  start(): Promise<void>;
  stop(): Promise<void>;
  onMessage(listener: (message: Incoming) => void): () => void;
  onLink(listener: (event: LinkEvent) => void): () => void;
  /** Resolves once the transport handed the command over; that proves nothing about the Daikin. */
  sendCommand(route: Route, payload: Uint8Array): Promise<void>;
}

export function routeKey(route: Route): string {
  return `${route.deviceName}/${route.bridgeName}`;
}

export function sameRoute(a: Route, b: Route): boolean {
  return a.deviceName === b.deviceName && a.bridgeName === b.bridgeName;
}
