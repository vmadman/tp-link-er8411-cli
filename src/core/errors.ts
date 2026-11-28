// Error types shared by every command. Each carries the process exit code it maps to:
//   0 ok, 1 router or API error, 2 usage error or login refused, 3 `audit` found problems.

export const EXIT_OK = 0;
export const EXIT_ROUTER = 1;
export const EXIT_USAGE = 2;
/** `audit` ran and found at least one finding of severity `problem`. Not an error: the result is printed. */
export const EXIT_AUDIT_PROBLEMS = 3;

export class CliError extends Error {
  exitCode: number;
  type: string;
  details: Record<string, unknown>;

  constructor(message: string, opts: { type?: string; exitCode?: number; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = "CliError";
    this.type = opts.type ?? "error";
    this.exitCode = opts.exitCode ?? EXIT_ROUTER;
    this.details = opts.details ?? {};
  }

  toJSON(): Record<string, unknown> {
    return { type: this.type, message: this.message, ...this.details };
  }
}

/** Bad arguments, missing settings, unknown catalog entries. Exit 2. */
export class UsageError extends CliError {
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, { type: "usage", exitCode: EXIT_USAGE, details });
    this.name = "UsageError";
  }
}

/** The router refused the login (error_code 700 is a wrong username or password). Exit 2. Never retried. */
export class LoginRefusedError extends CliError {
  errorCode: string;
  constructor(errorCode: string, message: string) {
    super(message, { type: "login_refused", exitCode: EXIT_USAGE, details: { error_code: errorCode } });
    this.name = "LoginRefusedError";
    this.errorCode = errorCode;
  }
}

/** The router answered `error_code` other than 0. Exit 1. */
export class RouterApiError extends CliError {
  errorCode: string;
  constructor(errorCode: string, endpoint: { module: string; form: string; method: string }, message?: string) {
    super(message ?? `${endpoint.module}?form=${endpoint.form} ${endpoint.method}: router answered error_code ${errorCode}`, {
      type: "api",
      exitCode: EXIT_ROUTER,
      details: { error_code: errorCode, ...endpoint },
    });
    this.name = "RouterApiError";
    this.errorCode = errorCode;
  }
}

/** Network failure, timeout, TLS failure, an HTTP status other than 200, or a body that is not JSON. Exit 1. */
export class TransportError extends CliError {
  status: number | undefined;
  constructor(message: string, details: Record<string, unknown> = {}) {
    super(message, { type: "transport", exitCode: EXIT_ROUTER, details });
    this.name = "TransportError";
    this.status = typeof details.http_status === "number" ? details.http_status : undefined;
  }
}

/** Converts anything thrown into a CliError, so every command reports errors the same way. */
export function toCliError(err: unknown): CliError {
  if (err instanceof CliError) return err;
  if (err instanceof Error) return new CliError(err.message, { type: "internal" });
  return new CliError(String(err), { type: "internal" });
}
