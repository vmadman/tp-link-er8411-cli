// Parsing helpers for command arguments, shared by every command group.
import { UsageError } from "./errors.ts";
import type { Params } from "../utils/er8411-backend.ts";

/** Parses a --params value: a JSON object or array. */
export function parseParams(text: string | undefined, flag = "--params"): Params | undefined {
  if (text === undefined) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`${flag} is not valid JSON: ${(err as Error).message}`);
  }
  if (!v || typeof v !== "object") throw new UsageError(`${flag} must be a JSON object or array`);
  return v as Params;
}

export function parseRecordParam(text: string | undefined, flag = "--params"): Record<string, unknown> | undefined {
  const v = parseParams(text, flag);
  if (v !== undefined && Array.isArray(v)) throw new UsageError(`${flag} must be a JSON object here, not an array`);
  return v as Record<string, unknown> | undefined;
}

/** commander collector for repeatable `--field k=v`. */
export function collectField(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Turns `k=v` pairs into a record. When `current` has the field, the value takes that field's type:
 * a number stays a number, a boolean accepts true/false, an object or array is parsed as JSON, and
 * a string stays a string ("1" stays "1"). A field `current` lacks is a usage error, listing the
 * known fields; use --params to add keys the record does not have yet.
 */
export function parseFields(pairs: string[], current?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new UsageError(`--field needs key=value, got "${pair}"`);
    const key = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    if (!current) {
      out[key] = raw;
      continue;
    }
    if (!(key in current)) {
      throw new UsageError(`the record has no field "${key}"; its fields are: ${Object.keys(current).join(", ")}`);
    }
    const existing = current[key];
    if (typeof existing === "number") {
      const n = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(n)) throw new UsageError(`field "${key}" is a number; got "${raw}"`);
      out[key] = n;
    } else if (typeof existing === "boolean") {
      if (!/^(true|false)$/i.test(raw)) throw new UsageError(`field "${key}" is true or false; got "${raw}"`);
      out[key] = raw.toLowerCase() === "true";
    } else if (existing !== null && typeof existing === "object") {
      try {
        out[key] = JSON.parse(raw);
      } catch {
        throw new UsageError(`field "${key}" holds JSON; "${raw}" is not valid JSON`);
      }
    } else {
      out[key] = raw;
    }
  }
  return out;
}
