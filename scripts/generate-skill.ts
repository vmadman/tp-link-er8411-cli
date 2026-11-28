// Generates skills/rcli/SKILL.md from the commander program in src/cli.ts.
// Port of a Python skill generator (see ER8411.md): the Python version
// reads Click metadata and renders a Jinja2 template; this one reads commander metadata and fills a
// plain template literal. Run with `npm run skill`.
//
// Packaging: HARNESS.md also wants a copy of SKILL.md inside the package. Here the repository root
// is the package and package.json `files` already lists `skills`, so the canonical file ships with
// the npm package as it is. A second copy would only be able to drift from the first.
//
// Hand-written advice goes in skills/rcli/SKILL.extra.md; its content is added to
// the "For AI Agents" section. Everything else is generated, so edit the commands' own
// descriptions, not SKILL.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { buildProgram, hasOwnAction } from "../src/cli.ts";
import { EXIT_AUDIT_PROBLEMS, EXIT_OK, EXIT_ROUTER, EXIT_USAGE } from "../src/core/errors.ts";
import { Runtime } from "../src/core/runtime.ts";
import { ReplSkin } from "../src/utils/repl-skin.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillDir = path.join(root, "skills", "rcli");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { name: string; version: string; engines?: { node?: string } };

const BIN = "rcli";

interface OptionInfo {
  flags: string;
  description: string;
  defaultValue?: string;
}
interface CommandInfo {
  path: string; // "wan list"
  usage: string; // "wan list <wan>"
  description: string;
  options: OptionInfo[];
}
interface Group {
  name: string;
  description: string;
  commands: CommandInfo[];
}
interface Example {
  title: string;
  description: string;
  code: string;
  needs: string; // a command path that must exist; "" for none
}

function optionInfo(cmd: Command): OptionInfo[] {
  return cmd.options
    .filter((o) => !o.hidden)
    .map((o) => ({
      flags: o.flags,
      description: o.description,
      defaultValue: o.defaultValue === undefined ? undefined : String(o.defaultValue),
    }));
}

function argText(cmd: Command): string {
  return cmd.registeredArguments
    .map((a) => {
      const name = `${a.name()}${a.variadic ? "..." : ""}`;
      return a.required ? `<${name}>` : `[${name}]`;
    })
    .join(" ");
}

function leaf(cmd: Command, names: string[]): CommandInfo {
  return {
    path: names.join(" "),
    usage: [names.join(" "), argText(cmd)].filter(Boolean).join(" "),
    description: cmd.description(),
    options: optionInfo(cmd),
  };
}

/** Collects every command with no subcommands, with its full path. */
function walk(cmd: Command, prefix: string[], out: CommandInfo[]): void {
  for (const sub of cmd.commands) {
    const names = [...prefix, sub.name()];
    if (sub.commands.length) {
      if (hasOwnAction(sub)) out.push(leaf(sub, names));
      walk(sub, names, out);
    } else out.push(leaf(sub, names));
  }
}

function groupsOf(program: Command): Group[] {
  return program.commands.map((top) => {
    const commands: CommandInfo[] = [];
    if (top.commands.length) {
      if (hasOwnAction(top)) commands.push(leaf(top, [top.name()]));
      walk(top, [top.name()], commands);
    } else commands.push(leaf(top, [top.name()]));
    return { name: top.name(), description: top.description(), commands };
  });
}

/** Reads the keys and their comments from .env.local.example. */
function configKeys(): Array<{ key: string; example: string; comment: string }> {
  const lines = fs.readFileSync(path.join(root, ".env.local.example"), "utf8").split(/\r?\n/);
  const keys: Array<{ key: string; example: string; comment: string }> = [];
  let comment: string[] = [];
  for (const line of lines) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m) {
      keys.push({ key: m[1], example: m[2], comment: comment.join(" ").replace(/`/g, "") });
      comment = [];
    } else if (line.startsWith("#")) comment.push(line.replace(/^#\s?/, "").trim());
    else comment = [];
  }
  return keys;
}

// Candidate examples; only those whose command path exists in the program are written.
const CANDIDATE_EXAMPLES: Example[] = [
  { needs: "audit", title: "Audit the multi-WAN setup", description: "Check the configuration for problems; run this first.", code: `${BIN} --json audit` },
  { needs: "wan list", title: "List the WAN ports", description: "Show each WAN port's state.", code: `${BIN} --json wan list` },
  { needs: "wan active", title: "See which WAN carries traffic", description: "Show the WAN connections that currently carry routed traffic.", code: `${BIN} --json wan active` },
  { needs: "ping", title: "Ping through every WAN", description: "Ping a well-known public address through each WAN that is up; one row per WAN, down ones included.", code: `${BIN} --json ping` },
  { needs: "trace", title: "Trace the route through one WAN", description: "Traceroute run by the router through WAN1.", code: `${BIN} --json trace 8.8.8.8 --via wan1` },
  { needs: "watch", title: "Watch WAN state", description: "Poll WAN state and log each change, to time a failover.", code: `${BIN} watch` },
  { needs: "firmware", title: "Check the firmware", description: "Show the installed version and which known failover fixes it lacks.", code: `${BIN} firmware` },
  { needs: "api list", title: "Browse the endpoint catalog", description: "List every endpoint the web interface uses.", code: `${BIN} --json api list` },
  { needs: "wan disable", title: "Preview a change", description: "Print the request without sending it.", code: `${BIN} --dry-run wan disable WAN1` },
  { needs: "", title: "Interactive REPL session", description: "With no command, the CLI opens a REPL.", code: `${BIN}\n# Type help for commands, quit to leave` },
];

function hasPath(groups: Group[], p: string): boolean {
  if (!p) return true;
  return groups.some((g) => g.name === p || g.commands.some((c) => c.path === p || c.path.startsWith(`${p} `)));
}

function optionLine(o: OptionInfo): string {
  return `  - \`${o.flags}\`: ${o.description}${o.defaultValue !== undefined ? ` (default: ${o.defaultValue})` : ""}`;
}

function generate(): string {
  const skin = new ReplSkin("er8411", { version: pkg.version, displayName: "ER8411" });
  const program = buildProgram(new Runtime(skin, pkg.version));
  const groups = groupsOf(program);
  const keys = configKeys();
  const node = pkg.engines?.node ?? ">=22";
  const examples = CANDIDATE_EXAMPLES.filter((e) => hasPath(groups, e.needs));
  const jsonSample = hasPath(groups, "wan list") ? "wan list" : (groups[0]?.commands[0]?.path ?? "--help");

  const extraPath = path.join(skillDir, "SKILL.extra.md");
  const extra = fs.existsSync(extraPath) ? fs.readFileSync(extraPath, "utf8").trim() : "";

  const description =
    "Command-line control and diagnostics for the TP-Link ER8411 VPN router: WAN state, load balancing, link detection, routes, logs, firmware and every endpoint of the web interface, with JSON output for agents.";

  const groupSections = groups
    .map((g) => {
      const cmds = g.commands
        .map((c) => {
          const opts = c.options.length ? `\n${c.options.map(optionLine).join("\n")}` : "";
          return `- \`${BIN} ${c.usage}\`: ${c.description}${opts}`;
        })
        .join("\n");
      return `### ${g.name}\n\n${g.description}\n\n${cmds}\n`;
    })
    .join("\n");

  const exampleSections = examples
    .map((e) => `### ${e.title}\n\n${e.description}\n\n\`\`\`bash\n${e.code}\n\`\`\`\n`)
    .join("\n");

  return `---
name: "rcli"
description: >-
  ${description}
---

# rcli

${program.description()} It covers what the router's web interface does, plus diagnostics beyond it.

## Installation

\`\`\`bash
npm install -g ${pkg.name}
\`\`\`

**Prerequisites:**
- Node.js ${node}
- A reachable TP-Link ER8411 and an admin account on it

The package installs two commands, \`${BIN}\` and \`er8411\`.

## Configuration

Settings come from, highest priority first: command-line flags, \`ER8411_*\` environment variables, the file named by \`--env-file\`, \`./.env.local\`, and \`<config dir>/rcli/.env\`.

${keys.map((k) => `- \`${k.key}\` (example: \`${k.example || "(empty)"}\`): ${k.comment}`).join("\n")}

Keep the password in \`.env.local\` or the environment, never on the command line.

## Usage

\`\`\`bash
# Show help
${BIN} --help

# Start the interactive REPL (the default with no command)
${BIN}

# Run one command with JSON output (for agent consumption)
${BIN} --json ${jsonSample}
\`\`\`

### Global options

${program.options.filter((o) => !o.hidden).map((o) => optionLine({ flags: o.flags, description: o.description })).join("\n")}

### REPL Mode

When invoked without a command, the CLI opens a REPL with history. Global options given with no command apply to every line typed in it.

## Command Groups

${groupSections}
## Examples

${exampleSections}
## State Management

- **Login**: the token and cookie are cached in a file in the user's state directory, so later commands do not log in again. A token the router rejects causes exactly one fresh login.
- **No project files**: each change goes straight to the router, and the CLI reads the record back and reports whether it took effect.

## Output Formats

- **Human-readable** (default): tables and text.
- **Machine-readable** (\`--json\`): one JSON document per command on stdout.

\`\`\`json
{ "ok": true, "data": {} }
{ "ok": false, "error": { "type": "usage", "message": "..." } }
\`\`\`

## For AI Agents

1. **Always use \`--json\`** for parseable output. Success is \`{ "ok": true, "data": ... }\`; failure is \`{ "ok": false, "error": ... }\`.
2. **Check the exit code**: ${EXIT_OK} success; ${EXIT_ROUTER} router or API error (network, timeout, TLS, an \`error_code\` other than 0); ${EXIT_USAGE} usage error, missing settings, or the router refused the login; ${EXIT_AUDIT_PROBLEMS} \`audit\` found at least one finding of severity \`problem\` (the result is still printed).
3. **Preview changes with \`--dry-run\`**, which prints the request without sending it.
4. **Pass \`--yes\` for any change under \`--json\`** (or piped input): without it the CLI cannot ask for confirmation and refuses.
5. **Never retry a refused login.** A wrong login counts toward an account lockout on the router. On exit code ${EXIT_USAGE} with error type \`login_refused\`, stop and report; do not loop.
${extra ? `\n${extra}\n` : ""}
## More Information

- Full documentation: ER8411.md and README.md in the package

## Version

${pkg.version}
`;
}

fs.mkdirSync(skillDir, { recursive: true });
const out = path.join(skillDir, "SKILL.md");
fs.writeFileSync(out, generate());
console.log(`Wrote ${path.relative(root, out)}`);
