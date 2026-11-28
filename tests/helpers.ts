// Shared test helpers: resolveCli() (the TypeScript port of HARNESS.md's _resolve_cli()), a CLI
// runner, and temporary directories.
//
// resolveCli(name) returns the installed command when it is on PATH; otherwise it falls back to
// `node <repo>/src/cli.ts`. With CLI_ANYTHING_FORCE_INSTALLED=1 the fallback is an error, so a
// release test is sure to exercise the installed command.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SOURCE_CLI = path.join(REPO_ROOT, "src", "cli.ts");

/** Finds a command on PATH. On Windows only PATHEXT extensions count (npm's extensionless shim is a shell script). */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const dirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext.toLowerCase());
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  return undefined;
}

/**
 * The command to run the CLI with: the installed one when it is on PATH, else `node src/cli.ts`.
 * Set CLI_ANYTHING_FORCE_INSTALLED=1 to require the installed command.
 */
export function resolveCli(name: string): string[] {
  const force = (process.env.CLI_ANYTHING_FORCE_INSTALLED ?? "").trim() === "1";
  const found = which(name);
  if (found) {
    console.log(`[resolveCli] Using installed command: ${found}`);
    return [found];
  }
  if (force) throw new Error(`${name} not found in PATH. Install it with: npm run build && npm link (or npm install -g .)`);
  console.log(`[resolveCli] Falling back to: node ${path.relative(REPO_ROOT, SOURCE_CLI).split(path.sep).join("/")}`);
  return [process.execPath, SOURCE_CLI];
}

export interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** Quotes one argument for cmd.exe, which runs npm's .cmd shims on Windows. */
function cmdQuote(a: string): string {
  return /^[\w.,:=/@+\\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`;
}

/**
 * Runs a command asynchronously (a fake router in this process must keep answering) and collects
 * its output. `cwd` is left unset unless given.
 */
export function run(base: string[], args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number; input?: string } = {}): Promise<CliRun> {
  const [cmd, ...pre] = base;
  const all = [...pre, ...args];
  const isCmdShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
  return new Promise((resolve, reject) => {
    const child = isCmdShim
      ? spawn(`"${cmd}" ${all.map(cmdQuote).join(" ")}`, { shell: true, env: opts.env ?? process.env, cwd: opts.cwd, windowsHide: true })
      : spawn(cmd, all, { env: opts.env ?? process.env, cwd: opts.cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    // Standard input is a pipe, never a terminal: changes need --yes, and the REPL reads `input`.
    child.stdin.end(opts.input ?? "");
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`command timed out after ${opts.timeoutMs} ms: ${args.join(" ")}`));
    }, opts.timeoutMs ?? 60_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

/** The single JSON document a `--json` command prints. */
export function parseJson<T = any>(r: CliRun): T {
  try {
    return JSON.parse(r.stdout) as T;
  } catch {
    throw new Error(`stdout is not one JSON document (exit ${r.code}); stderr: ${r.stderr.slice(0, 300)}`);
  }
}

/** A new empty directory under the system temporary directory. */
export function tempDir(prefix = "er8411-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIpv4(v: unknown): boolean {
  return typeof v === "string" && IPV4.test(v);
}
