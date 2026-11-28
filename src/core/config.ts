// Settings resolution (ER8411.md, "Settings"). Highest priority first:
//   1. command-line flags
//   2. ER8411_* environment variables
//   3. the file named by --env-file (must exist)
//   4. ./.env.local in the current directory (optional)
//   5. <config dir>/cli-anything-er8411/.env (optional)
// The keys are documented in .env.local.example. The password is never printed or logged:
// `describeSettings()` reports only whether it is set and where it came from.
import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { configDir } from "./paths.ts";
import { UsageError } from "./errors.ts";

export const DEFAULT_URL = "https://192.168.0.1";
export const DEFAULT_TIMEOUT_SECONDS = 20;

export interface FlagSettings {
  envFile?: string;
  url?: string;
  username?: string;
  verifyTls?: boolean;
  timeout?: string | number;
}

export interface Settings {
  /** Canonical origin, for example `https://192.168.0.1`. */
  url: string;
  username: string;
  password: string | undefined;
  verifyTls: boolean;
  timeoutMs: number;
  /** Where each value came from: "flag", "env", a file path, or "default". */
  sources: Record<"url" | "username" | "password" | "verifyTls" | "timeout", string>;
}

const KEYS = {
  url: "ER8411_URL",
  username: "ER8411_USERNAME",
  password: "ER8411_PASSWORD",
  verifyTls: "ER8411_VERIFY_TLS",
  timeout: "ER8411_TIMEOUT",
} as const;

type Layer = { source: string; values: Record<string, string | undefined> };

function readEnvFile(file: string, required: boolean): Layer | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (!required && (err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UsageError(`cannot read env file ${file}: ${(err as Error).message}`);
  }
  return { source: file, values: parseEnv(text) as Record<string, string> };
}

/** Accepts `true/false`, `1/0`, `yes/no`, `on/off` in any case. */
export function parseBool(value: string, key: string): boolean {
  const v = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(v)) return true;
  if (["false", "0", "no", "off"].includes(v)) return false;
  throw new UsageError(`${key} must be true or false, got "${value}"`);
}

/**
 * Accepts `192.168.0.1`, `192.168.0.1:8443`, `https://192.168.0.1/` or `http://...`;
 * returns the origin, for example `https://192.168.0.1`. A bare host means https.
 */
export function normalizeUrl(value: string): string {
  const raw = value.trim();
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    throw new UsageError(`router URL is not valid: "${value}"`);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UsageError(`router URL must be http or https: "${value}"`);
  return u.origin;
}

export function resolveSettings(flags: FlagSettings = {}, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): Settings {
  const layers: Layer[] = [];
  const flagValues: Record<string, string | undefined> = {
    [KEYS.url]: flags.url,
    [KEYS.username]: flags.username,
    [KEYS.verifyTls]: flags.verifyTls === undefined ? undefined : String(flags.verifyTls),
    [KEYS.timeout]: flags.timeout === undefined ? undefined : String(flags.timeout),
  };
  layers.push({ source: "flag", values: flagValues });
  layers.push({ source: "env", values: env });
  if (flags.envFile) layers.push(readEnvFile(path.resolve(cwd, flags.envFile), true)!);
  const local = readEnvFile(path.join(cwd, ".env.local"), false);
  if (local) layers.push(local);
  const user = readEnvFile(path.join(configDir(env), ".env"), false);
  if (user) layers.push(user);

  const pick = (key: string): { value: string; source: string } | undefined => {
    for (const layer of layers) {
      const v = layer.values[key];
      if (v !== undefined && v !== "") return { value: v, source: layer.source };
    }
    return undefined;
  };

  const url = pick(KEYS.url);
  const username = pick(KEYS.username);
  const password = pick(KEYS.password);
  const verify = pick(KEYS.verifyTls);
  const timeout = pick(KEYS.timeout);

  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;
  if (timeout) {
    timeoutSeconds = Number(timeout.value);
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
      throw new UsageError(`${KEYS.timeout} must be a positive number of seconds, got "${timeout.value}"`);
    }
  }

  return {
    url: normalizeUrl(url?.value ?? DEFAULT_URL),
    username: username?.value ?? "admin",
    password: password?.value,
    // The router ships with a self-signed certificate, so verification is off unless asked for.
    verifyTls: verify ? parseBool(verify.value, KEYS.verifyTls) : false,
    timeoutMs: Math.round(timeoutSeconds * 1000),
    sources: {
      url: url?.source ?? "default",
      username: username?.source ?? "default",
      password: password?.source ?? "unset",
      verifyTls: verify?.source ?? "default",
      timeout: timeout?.source ?? "default",
    },
  };
}

/** A printable view of the settings. Never contains the password itself. */
export function describeSettings(s: Settings): Record<string, unknown> {
  return {
    url: s.url,
    username: s.username,
    password: s.password ? "set" : "not set",
    verify_tls: s.verifyTls,
    timeout_seconds: s.timeoutMs / 1000,
    sources: s.sources,
  };
}
