#!/usr/bin/env node
// rcli (package tp-link-er8411-cli): command-line control of a TP-Link ER8411 router (see ER8411.md).
//
// Adding a command group:
//   1. Create src/commands/<group>.ts exporting `register<Group>(program: Command, rt: Runtime)`.
//   2. Inside, add `program.command("<group>")` and its subcommands. Wrap every action in
//      `rt.action(async (ctx, ...args) => { ... })`: `ctx.client()` is the logged-in router client,
//      `ctx.out.result(data, humanRenderer?)` emits the result (JSON envelope under --json),
//      `ctx.opts.dryRun` / `ctx.confirm(question)` guard changes, and thrown errors become the
//      standard error output and exit code (src/core/errors.ts).
//   3. Add the register function to REGISTRARS below.
// Global options are defined once here and read with `ctx.opts`; commands never redefine them.
// With no subcommand the program opens the REPL, which parses each line with a fresh program.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError, Option } from "commander";
import { EXIT_OK, EXIT_USAGE, UsageError } from "./core/errors.ts";
import { Runtime } from "./core/runtime.ts";
import { Output } from "./utils/output.ts";
import { ReplSkin } from "./utils/repl-skin.ts";
import { registerApi } from "./commands/api.ts";
import { registerAudit } from "./commands/audit.ts";
import { registerBalance } from "./commands/balance.ts";
import { registerDetect } from "./commands/detect.ts";
import { registerPing, registerTrace } from "./commands/diag.ts";
import { registerFirmware } from "./commands/firmware.ts";
import { registerInfo } from "./commands/info.ts";
import { registerLogs } from "./commands/logs.ts";
import { registerRoutes } from "./commands/routes.ts";
import { registerSession } from "./commands/session.ts";
import { registerWan } from "./commands/wan.ts";
import { registerWatch } from "./commands/watch.ts";

const REGISTRARS: Array<(program: Command, rt: Runtime) => void> = [
  registerSession,
  registerInfo,
  registerWan,
  registerBalance,
  registerDetect,
  registerRoutes,
  registerPing,
  registerTrace,
  registerAudit,
  registerFirmware,
  registerWatch,
  registerLogs,
  registerApi,
];

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  version: string;
  repository?: string | { url?: string };
};

function skillRepo(): string | undefined {
  const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  return url?.match(/github\.com[/:]([^/]+\/[^/.]+)/)?.[1];
}

export function buildProgram(rt: Runtime, json = false): Command {
  const program = new Command();
  program
    .name("rcli")
    .description("Control and diagnose a TP-Link ER8411 router. With no command, opens the REPL.")
    .version(rt.version)
    .option("--json", "print one JSON document per command on stdout")
    .option("--env-file <path>", "read settings from this file (overrides ./.env.local)")
    .option("--url <url>", "router address, for example https://192.168.0.1 (ER8411_URL)")
    .option("--username <name>", "router login name (ER8411_USERNAME)")
    .addOption(new Option("--insecure", "do not verify the router's TLS certificate (ER8411_VERIFY_TLS=false)"))
    .addOption(new Option("--verify-tls", "verify the router's TLS certificate (ER8411_VERIFY_TLS=true)"))
    .option("--timeout <seconds>", "seconds to wait for each router answer (ER8411_TIMEOUT, default 20)")
    .option("--dry-run", "print changes without sending them")
    .option("--yes", "do not ask before changes (required for changes under --json or piped input)")
    .showHelpAfterError(!json)
    .exitOverride()
    .configureOutput({
      // Under --json, commander's own error text is replaced by the JSON error (see main()).
      outputError: (str, write) => {
        if (!json) write(str);
      },
    });
  for (const register of REGISTRARS) register(program, rt);
  // Words that are not a command reach this action as excess arguments.
  program.allowExcessArguments();
  program.action(
    rt.action(async (ctx, _opts: unknown) => {
      if (program.args.length) {
        throw new UsageError(`unknown command '${program.args[0]}'; commands: ${program.commands.map((c) => c.name()).join(", ")}`);
      }
      if (rt.inRepl) {
        ctx.out.info("Already in the REPL. Type help for commands.");
        return;
      }
      await repl(rt, ctx.opts.json === true);
    }),
  );
  return program;
}

/** Splits a REPL line like a POSIX shell: whitespace separates, '...' and "..." quote, \ escapes. */
export function splitLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < line.length && /["\\$`]/.test(line[i + 1])) cur += line[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      has = true;
    } else if (ch === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = "";
      has = false;
    } else cur += ch;
  }
  if (quote) throw new UsageError(`unclosed ${quote} quote`);
  if (has || cur) out.push(cur);
  return out;
}

/** Runs one command line (already split). Returns the exit code. */
export async function runArgs(rt: Runtime, args: string[]): Promise<number> {
  const json = args.includes("--json");
  const program = buildProgram(rt, json);
  rt.exitCode = EXIT_OK;
  try {
    await program.parseAsync(args, { from: "user" });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (["commander.helpDisplayed", "commander.help", "commander.version"].includes(err.code)) return EXIT_OK;
      if (json) {
        const message = err.message.replace(/^error:\s*/i, "");
        rt.fail(new UsageError(message, { commander_code: err.code }), new Output(rt.skin, true));
      }
      rt.exitCode = EXIT_USAGE;
    } else {
      rt.fail(err, new Output(rt.skin, json));
    }
  }
  if (!json) rt.skin.endOutput();
  return rt.exitCode;
}

/**
 * True when a command that has subcommands also runs on its own (`watch` polls; `watch history`
 * is its subcommand). Commander has no public accessor for this, so it reads `_actionHandler`.
 */
export function hasOwnAction(cmd: Command): boolean {
  return Boolean((cmd as unknown as { _actionHandler?: unknown })._actionHandler);
}

function replHelp(rt: Runtime): void {
  const program = buildProgram(rt);
  const commands: Record<string, string> = {};
  const walk = (cmd: Command, prefix: string) => {
    for (const sub of cmd.commands) {
      const name = `${prefix}${sub.name()}`;
      if (sub.commands.length) {
        if (hasOwnAction(sub)) commands[name] = sub.description();
        walk(sub, `${name} `);
      } else commands[`${name}${sub.registeredArguments.map((a) => (a.required ? ` <${a.name()}>` : ` [${a.name()}]`)).join("")}`] = sub.description();
    }
  };
  walk(program, "");
  commands["help"] = "show this list (`<command> --help` for details)";
  commands["quit"] = "leave the REPL (also exit, Ctrl+D)";
  rt.skin.help(commands);
}

async function repl(rt: Runtime, json: boolean): Promise<void> {
  const skin = rt.skin;
  if (!json) skin.printBanner();
  const rl = skin.createInterface();
  rt.rl = rl;
  const interactive = Boolean(process.stdin.isTTY);
  const promptText = () => {
    try {
      const s = rt.settings({ ...programGlobals(rt) });
      return skin.prompt(`${s.username}@${new URL(s.url).host}`);
    } catch {
      return skin.prompt();
    }
  };
  rl.setPrompt(promptText());
  if (interactive) rl.prompt();
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (line === "quit" || line === "exit") break;
      if (line === "help" || line === "?") replHelp(rt);
      else if (line && !line.startsWith("#")) {
        let args: string[];
        try {
          args = splitLine(line);
        } catch (err) {
          rt.fail(err, new Output(skin, json));
          if (interactive) rl.prompt();
          continue;
        }
        await runArgs(rt, [...rt.replArgs, ...args]);
      }
      rl.setPrompt(promptText());
      if (interactive) rl.prompt();
    }
  } finally {
    rl.close();
    rt.rl = undefined;
  }
  if (!json) skin.printGoodbye();
}

/** The global options the REPL was started with, parsed again for the prompt. */
function programGlobals(rt: Runtime): Record<string, unknown> {
  const p = buildProgram(rt);
  p.parseOptions(rt.replArgs);
  return p.opts();
}

async function main(): Promise<void> {
  const skin = new ReplSkin("rcli", { version: pkg.version, displayName: "TP-Link ER8411", skillRepo: skillRepo() });
  const rt = new Runtime(skin, pkg.version);
  skin.historyFile = rt.historyFile();
  const args = process.argv.slice(2);
  // Global options given with no command start the REPL and apply to each of its lines.
  rt.replArgs = args;
  const code = await runArgs(rt, args);
  process.exitCode = code;
}

function invokedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (invokedDirectly()) await main();
