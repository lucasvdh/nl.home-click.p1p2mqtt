export interface BrokerInfo {
  mode: "embedded";
  host: string | null;
  port: number;
  username: string;
  password: string;
  listening: boolean;
  error: string | null;
}

export interface CandidateStatus {
  name: string;
  recognized: boolean;
  conflict: boolean;
  link: string;
}

export interface BrokerStatus {
  listening: boolean;
  clients: number;
  lastMessageAt: number | null;
  candidates: CandidateStatus[];
}
