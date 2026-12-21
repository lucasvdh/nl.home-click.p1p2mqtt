export class AppError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export type BrokerErrorCode =
  | "port_in_use"
  | "port_denied"
  | "listen_failed"
  | "not_started"
  | "auth_failed"
  | "not_authorized"
  | "unreachable"
  | "tls_failed"
  | "connect_timeout"
  | "invalid_settings";

export class BrokerError extends AppError {
  constructor(
    readonly code: BrokerErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

export class NotConnectedError extends AppError {}

export class UnknownInstallationError extends AppError {}
