// `logs`: the router's own system log, and its log settings. Endpoints: src/core/logs.ts.
import type { Command } from "commander";
import { UsageError } from "../core/errors.ts";
import type { Runtime } from "../core/runtime.ts";
import { LOG_LEVELS, logSettings, parseLevel, readLog } from "../core/logs.ts";

function positiveInt(text: string, flag: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${flag} takes a whole number, 1 or more; got "${text}"`);
  return n;
}

export function registerLogs(program: Command, rt: Runtime): void {
  const logs = program.command("logs").description("The router's system log and log settings");

  logs
    .command("show")
    .description("Show the newest log lines, optionally of some types or levels only")
    .option("--limit <n>", "lines to show (default 50)", "50")
    .option("--type <types>", "only these types, comma-separated, as the log names them (WEB, DHCP_CLIENT, ...)")
    .option("--level <level>", `only this level and more severe ones (${LOG_LEVELS.join(", ")})`)
    .option("--max-pages <n>", "pages of 50 lines to read at most while filtering (default 20)", "20")
    .addHelpText("after", "\nTimes are the router's own clock. Lines are newest first.")
    .action(
      rt.action(async (ctx, o: { limit: string; type?: string; level?: string; maxPages: string }) => {
        const data = await readLog(ctx.client(), {
          limit: positiveInt(o.limit, "--limit"),
          types: o.type?.split(",").map((t) => t.trim()).filter(Boolean),
          level: o.level ? parseLevel(o.level) : undefined,
          maxPages: positiveInt(o.maxPages, "--max-pages"),
        });
        ctx.out.result(data, () => {
          if (!data.lines.length) ctx.out.info("No matching log lines.");
          else ctx.out.skin.table(["time", "type", "level", "message"], data.lines.map((l) => [l.time, l.type, l.level, l.content]), { maxColWidth: 100 });
          ctx.out.skin.hint(`${data.lines.length} line(s) shown, ${data.scanned} read, ${data.total ?? "?"} on the router`);
          if (data.truncated) ctx.out.warning(`stopped after ${o.maxPages} pages; raise --max-pages to search further back.`);
        });
      }),
    );

  logs
    .command("settings")
    .description("Show the log settings: severity and module filters, remote log server")
    .action(
      rt.action(async (ctx) => {
        const { raw: _raw, ...s } = await logSettings(ctx.client());
        ctx.out.result(s, () =>
          ctx.out.skin.statusBlock(
            {
              "Severity filter": `${s.severity_filter ?? "?"}${s.severity_filter === "on" ? ` (${s.severity})` : ""}`,
              "Module filter": `${s.module_filter ?? "?"}${s.module_filter === "on" ? ` (${s.module})` : ""}`,
              "Send to server": `${s.send_to_server ?? "?"}${s.send_to_server === "on" ? ` (${s.server})` : ""}`,
              "Auto refresh": s.auto_refresh ?? "?",
            },
            "Log settings",
          ),
        );
      }),
    );
}
