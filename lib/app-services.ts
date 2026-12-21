export type BrokerInfo =
  | {
      mode: "embedded";
      host: string | null;
      port: number;
      username: string;
      password: string;
      listening: boolean;
      error: string | null;
    }
  | {
      mode: "external";
      host: string;
      port: number;
      username: string | null;
      tls: boolean;
      connected: boolean;
      error: string | null;
    };

export interface ExternalBrokerInput {
  host?: unknown;
  port?: unknown;
  username?: unknown;
  password?: unknown;
  tls?: unknown;
}

export interface CandidateStatus {
  name: string;
  recognized: boolean;
  conflict: boolean;
  link: string;
}

export interface BrokerStatus {
  mode: "embedded" | "external";
  /** Embedded: the listener runs. External: Homey is connected to the broker. */
  listening: boolean;
  /** Bridges connected to the embedded broker; unknown for an external broker. */
  clients: number | null;
  lastMessageAt: number | null;
  candidates: CandidateStatus[];
}
