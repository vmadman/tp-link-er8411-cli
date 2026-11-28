// What every command needs: resolved settings, the router client, output, and confirmation.
// One Runtime lives for the whole process, so the REPL keeps one client (and one login) across lines.
import path from "node:path";
import readline from "node:readline";
import type { Command } from "commander";
import { resolveSettings, type Settings } from "./config.ts";
import { CliError, EXIT_OK, UsageError, toCliError } from "./errors.ts";
import { stateDir } from "./paths.ts";
import { SessionStore } from "./session.ts";
import { Er8411Client } from "../utils/er8411-backend.ts";
import { Output } from "../utils/output.ts";
import { ReplSkin } from "../utils/repl-skin.ts";

/** The global options, as commander parses them (see src/cli.ts). */
export interface GlobalOptions {
  json?: boolean;
  envFile?: string;
  url?: string;
  username?: string;
  insecure?: boolean;
  verifyTls?: boolean;
  timeout?: string;
  dryRun?: boolean;
  yes?: boolean;
}

/** Passed to every command action: the parsed global options plus the helpers they need. */
export interface CommandContext {
  opts: GlobalOptions;
  out: Output;
  rt: Runtime;
  settings(): Settings;
  client(): Er8411Client;
  /** Asks before a change. Returns false when the user declines. Throws in --json/scripted mode without --yes. */
  confirm(question: string): Promise<boolean>;
  /** Exit code for a command that succeeded but has an outcome to signal (`audit` sets 3). Default 0. */
  exitCode?: number;
}

export class Runtime {
  skin: ReplSkin;
  version: string;
  /** Set while the REPL runs: its readline interface, used for confirmation prompts. */
  rl: readline.Interface | undefined;
  /** Global options given on the command line that started the REPL; applied to every REPL line. */
  replArgs: string[] = [];
  exitCode = EXIT_OK;
  private clientCache: { key: string; client: Er8411Client } | undefined;

  constructor(skin: ReplSkin, version: string) {
    this.skin = skin;
    this.version = version;
  }

  get inRepl(): boolean {
    return this.rl !== undefined;
  }

  settings(opts: GlobalOptions): Settings {
    if (opts.insecure && opts.verifyTls) throw new UsageError("--insecure and --verify-tls contradict each other; pass one");
    const verifyTls = opts.insecure ? false : opts.verifyTls ? true : undefined;
    return resolveSettings({ envFile: opts.envFile, url: opts.url, username: opts.username, verifyTls, timeout: opts.timeout });
  }

  /** The client for these settings; reused while the settings stay the same. */
  client(opts: GlobalOptions): Er8411Client {
    const settings = this.settings(opts);
    const key = JSON.stringify({ ...settings, sources: undefined });
    if (this.clientCache?.key !== key) {
      this.clientCache = { key, client: new Er8411Client(settings, new SessionStore(stateDir())) };
    }
    return this.clientCache.client;
  }

  historyFile(): string {
    return path.join(stateDir(), "history");
  }

  async confirm(opts: GlobalOptions, question: string): Promise<boolean> {
    if (opts.yes) return true;
    const interactive = this.rl ? Boolean(process.stdin.isTTY) : Boolean(process.stdin.isTTY && process.stdout.isTTY);
    if (opts.json || !interactive) {
      throw new UsageError(`not sent: this change needs --yes ${opts.json ? "in --json mode" : "when input is not a terminal"}`, { question });
    }
    const ask = (rl: readline.Interface) => new Promise<string>((resolve) => rl.question(`  ${question} [y/N] `, resolve));
    let answer: string;
    if (this.rl) answer = await ask(this.rl);
    else {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        answer = await ask(rl);
      } finally {
        rl.close();
      }
    }
    return /^y(es)?$/i.test(answer.trim());
  }

  /** Builds the context for one command invocation. */
  context(cmd: Command): CommandContext {
    const opts = cmd.optsWithGlobals<GlobalOptions>();
    const out = new Output(this.skin, Boolean(opts.json));
    return {
      opts,
      out,
      rt: this,
      settings: () => this.settings(opts),
      client: () => this.client(opts),
      confirm: (q) => this.confirm(opts, q),
    };
  }

  /**
   * Wraps a command action: builds its context, runs it, and turns any error into the standard
   * error output and exit code. Use it for every action:
   *   cmd.action(rt.action(async (ctx, arg1, cmdOpts) => { ... }))
   */
  action<A extends unknown[]>(fn: (ctx: CommandContext, ...args: A) => Promise<void> | void) {
    return async (...raw: unknown[]): Promise<void> => {
      const cmd = raw[raw.length - 1] as Command;
      const args = raw.slice(0, -1) as A;
      let ctx: CommandContext | undefined;
      try {
        ctx = this.context(cmd);
        await fn(ctx, ...args);
        this.exitCode = ctx.exitCode ?? EXIT_OK;
      } catch (err) {
        this.fail(err, ctx?.out ?? new Output(this.skin, Boolean(cmd.optsWithGlobals<GlobalOptions>().json)));
      }
    };
  }

  fail(err: unknown, out: Output): CliError {
    const e = toCliError(err);
    out.failure(e);
    this.exitCode = e.exitCode;
    return e;
  }
}
