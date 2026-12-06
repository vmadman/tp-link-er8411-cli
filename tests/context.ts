// An in-process CommandContext for testing command helpers (src/core/changes.ts and friends):
// results are captured instead of printed, and confirmation goes through the real Runtime rules.
import path from "node:path";
import type { Settings } from "../src/core/config.ts";
import type { CliError } from "../src/core/errors.ts";
import { Runtime, type CommandContext, type GlobalOptions } from "../src/core/runtime.ts";
import { SessionStore } from "../src/core/session.ts";
import { Er8411Client } from "../src/utils/er8411-backend.ts";
import { Output } from "../src/utils/output.ts";
import { ReplSkin } from "../src/utils/repl-skin.ts";
import { tempDir } from "./helpers.ts";

export class CaptureOutput extends Output {
  results: unknown[] = [];
  failures: CliError[] = [];

  constructor() {
    super(new ReplSkin("er8411", { version: "0.0.0-test" }), true);
  }

  override result(data: unknown): void {
    this.results.push(data);
  }

  override failure(err: CliError): void {
    this.failures.push(err);
  }

  /** The one result the helper emitted. */
  get only(): Record<string, any> {
    if (this.results.length !== 1) throw new Error(`expected one result, got ${this.results.length}`);
    return this.results[0] as Record<string, any>;
  }
}

export function testSettings(url: string, password = "placeholder-password"): Settings {
  return {
    url,
    username: "admin",
    password,
    verifyTls: false,
    timeoutMs: 5000,
    sources: { url: "flag", username: "flag", password: "flag", verifyTls: "default", timeout: "default" },
  };
}

/** A client for `url` with its own empty login cache in a new temporary directory (returned for cleanup). */
export function testClient(url: string): { client: Er8411Client; dir: string } {
  const dir = tempDir();
  return { client: new Er8411Client(testSettings(url), new SessionStore(path.join(dir, "state"))), dir };
}

export function testContext(client: Er8411Client, opts: GlobalOptions = { json: true }): CommandContext & { out: CaptureOutput } {
  const out = new CaptureOutput();
  const rt = new Runtime(out.skin, "0.0.0-test");
  return { opts, out, rt, settings: () => client.settings, client: () => client, confirm: (q) => rt.confirm(opts, q) };
}
