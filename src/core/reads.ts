// Reads shared by the curated command groups, with one clear error for an endpoint the router's
// firmware lacks. The catalog comes from firmware 1.3.2; older firmware answers a missing endpoint
// with error_code 1014, HTTP 404 or HTTP 500 (ER8411.md, "Firmware differences").
import { CliError, EXIT_ROUTER, RouterApiError, TransportError, toCliError } from "./errors.ts";
import { normalizeModule, type Er8411Client, type Params } from "../utils/er8411-backend.ts";

/** An endpoint that could not be read, listed in a result instead of failing the whole command. */
export interface Unavailable {
  endpoint: string;
  error: string;
  error_code?: string;
  http_status?: number;
}

/** True when the error is how a router answers for an endpoint its firmware does not have. */
export function isMissingEndpoint(err: unknown): boolean {
  if (err instanceof RouterApiError) return err.errorCode === "1014";
  if (err instanceof TransportError) return err.status === 404 || err.status === 500;
  return false;
}

function endpointName(module: string, form: string): string {
  return `${normalizeModule(module)}?form=${form}`;
}

function unavailableError(module: string, form: string, cause: CliError): CliError {
  const how = cause.details.error_code !== undefined ? `error_code ${String(cause.details.error_code)}` : `HTTP ${String(cause.details.http_status)}`;
  return new CliError(
    `${endpointName(module, form)} is not available on this router (it answered ${how}); its firmware may lack this endpoint. \`api probe\` lists the endpoints it answers.`,
    { type: "unavailable", exitCode: EXIT_ROUTER, details: { ...cause.details, endpoint: endpointName(module, form) } },
  );
}

/** Turns the error a router gives for an endpoint its firmware lacks into a clear "not available" error. */
export function explainMissing(err: unknown, module: string, form: string): unknown {
  return isMissingEndpoint(err) ? unavailableError(module, form, toCliError(err)) : err;
}

/** `get` on an endpoint the command needs; a missing endpoint becomes a clear "not available" error. */
export async function readRequired<T = unknown>(client: Er8411Client, module: string, form: string, params?: Params): Promise<T> {
  try {
    return (await client.call(module, form, "get", params)) as T;
  } catch (err) {
    throw explainMissing(err, module, form);
  }
}

/**
 * `get` on an endpoint the command can do without: any router or transport error is recorded in
 * `unavailable` and `undefined` is returned. A refused login or a usage error still fails.
 */
export async function readOptional<T = unknown>(client: Er8411Client, module: string, form: string, unavailable: Unavailable[], params?: Params): Promise<T | undefined> {
  try {
    return (await client.call(module, form, "get", params)) as T;
  } catch (err) {
    const e = toCliError(err);
    if (e.type === "login_refused" || e.type === "usage") throw e;
    const u: Unavailable = { endpoint: endpointName(module, form), error: e.message };
    if (e.details.error_code !== undefined) u.error_code = String(e.details.error_code);
    if (typeof e.details.http_status === "number") u.http_status = e.details.http_status;
    unavailable.push(u);
    return undefined;
  }
}

export function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v);
  return s === "" ? undefined : s;
}

export function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) && !(typeof v === "string" && v.trim() === "") ? n : undefined;
}

/** A value that may be one string or a list of strings, as a list ("WAN1" and ["WAN1"] both give ["WAN1"]). */
export function strList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String).filter((s) => s !== "" && s !== "---");
  const s = str(v);
  return s === undefined || s === "---" ? [] : [s];
}

/** One value as the web forms send it: a single choice as a string, several as a list. */
export function formList(values: string[]): string | string[] {
  return values.length === 1 ? values[0] : values;
}
