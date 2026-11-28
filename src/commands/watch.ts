// `watch`: polls WAN state and logs every change; `watch history`: WAN events from the router's
// own log. Read-only. Parsing, diffing and timing live in src/core/watch.ts.
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { resolvePrimary } from "../core/audit.ts";
import { backupRules } from "../core/balance.ts";
import { toCliError, UsageError } from "../core/errors.ts";
import { checkFirmware, readFirmware } from "../core/firmware.ts";
import { readLog } from "../core/logs.ts";
import { displayPath, stateDir } from "../core/paths.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { annotateWans, listWans, wanText, wanTextOf } from "../core/wan.ts";
import {
  diffSnapshots,
  outagesFrom,
  parseLogLine,
  parseSeconds,
  parseSince,
  readSnapshot,
  RENEWAL_KINDS,
  routerClock,
  startEvent,
  summarizeWatch,
  WATCH_DEFAULT_INTERVAL_S,
  WATCH_LOG_FILE,
  WATCH_MIN_INTERVAL_S,
  type HistoryEvent,
  type WatchEvent,
  type WatchSnapshot,
} from "../core/watch.ts";

/** Log lines per page for `watch history`: 500 reads the whole log in seconds, 50 (the web page's size) takes minutes. */
const HISTORY_PAGE_SIZE = 500;

function positiveInt(text: string, flag: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${flag} takes a whole number, 1 or more; got "${text}"`);
  return n;
}

function localTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

interface WatchOptions {
  interval: string;
  duration?: string;
  log?: string;
  primary?: string;
}

async function runWatch(ctx: CommandContext, o: WatchOptions): Promise<void> {
  const intervalS = parseSeconds(o.interval, "--interval", WATCH_MIN_INTERVAL_S);
  const durationS = o.duration !== undefined ? parseSeconds(o.duration, "--duration", 1) : undefined;
  const logPath = path.resolve(o.log ?? path.join(stateDir(), WATCH_LOG_FILE));
  fs.mkdirSync(path.dirname(logPath), { recursive: true });

  const client = ctx.client();
  const wans = await listWans(client);
  const rules = await backupRules(client).catch(() => []);
  const primary = resolvePrimary(o.primary, wans, rules, ctx.out);
  const primaryText = wanText({ name: primary.wan, label: primary.label, alias: primary.alias });

  const events: WatchEvent[] = [];
  const emit = (e: WatchEvent) => {
    events.push(e);
    fs.appendFileSync(logPath, JSON.stringify(e) + "\n");
    if (!ctx.out.json) ctx.out.skin.status(localTime(e.time), e.message);
  };

  let stopping = false;
  let wake: (() => void) | undefined;
  const stop = () => {
    stopping = true;
    wake?.();
  };
  process.on("SIGINT", stop);
  ctx.rt.rl?.on("SIGINT", stop);
  const started = Date.now();
  let polls = 0;
  let failed = 0;
  let failing = false;
  let prev: WatchSnapshot | undefined;
  try {
    if (!ctx.out.json) {
      ctx.out.info(`Primary: ${primaryText}. Logging to ${displayPath(logPath)}. Ctrl+C stops.`);
    }
    while (!stopping) {
      const t0 = Date.now();
      try {
        const snap = await readSnapshot(client, wans);
        polls++;
        if (failing) {
          failing = false;
          emit({ time: snap.time, type: "poll_recovered", message: "router answers again" });
        }
        if (!prev) emit(startEvent(snap, primary.wan, intervalS));
        else for (const e of diffSnapshots(prev, snap)) emit(e);
        prev = snap;
      } catch (err) {
        const e = toCliError(err);
        if (e.type === "login_refused" || e.type === "usage") throw e;
        polls++;
        failed++;
        if (!failing) {
          failing = true;
          emit({ time: new Date().toISOString(), type: "poll_failed", error: e.message, message: `poll failed: ${e.message}` });
        }
      }
      if (durationS !== undefined && Date.now() - started >= durationS * 1000) break;
      // Never poll faster than the interval, which is at least WATCH_MIN_INTERVAL_S.
      let waitMs = Math.max(0, intervalS * 1000 - (Date.now() - t0));
      if (durationS !== undefined) waitMs = Math.min(waitMs, Math.max(0, started + durationS * 1000 - Date.now()));
      if (stopping) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      if (durationS !== undefined && Date.now() - started >= durationS * 1000) break;
    }
  } finally {
    process.off("SIGINT", stop);
    ctx.rt.rl?.off("SIGINT", stop);
  }

  const summary = summarizeWatch(events, primary.wan, polls, failed);
  emit({
    time: new Date().toISOString(),
    type: "watch_stopped",
    polls,
    failed_polls: failed,
    events: summary.events,
    switches: summary.switches,
    message: `stopped after ${polls} poll(s); ${summary.events} change(s)`,
  });
  summary.stopped_at = events[events.length - 1].time;
  ctx.out.result({ primary, log: logPath, summary, events }, () => {
    const skin = ctx.out.skin;
    skin.section("Watch summary");
    skin.statusBlock({
      Primary: primaryText,
      Polls: `${polls}${failed ? ` (${failed} failed)` : ""}`,
      Changes: summary.events ? Object.entries(summary.by_type).map(([k, v]) => `${k} ${v}`).join(", ") : "none",
      Log: displayPath(logPath),
    });
    if (summary.switches.length) {
      skin.section("Switch times");
      skin.table(
        ["kind", "primary changed", "default route moved", "seconds"],
        summary.switches.map((s) => [s.kind, `${localTime(s.started_at)} (${s.trigger})`, s.route_moved_at ? `${localTime(s.route_moved_at)} to ${s.route_to?.map((n) => wanTextOf(n, wans)).join(", ") || "no WAN"}` : "not by the end", s.seconds === null ? "" : String(s.seconds)]),
      );
    } else {
      skin.hint(`No failover or failback of ${primaryText} was seen.`);
    }
  });
}

interface HistoryOptions {
  since?: string;
  limit: string;
  maxPages: string;
  renewals?: boolean;
  web?: boolean;
}

async function runHistory(ctx: CommandContext, o: HistoryOptions): Promise<void> {
  const client = ctx.client();
  const limit = positiveInt(o.limit, "--limit");
  const maxPages = positiveInt(o.maxPages, "--max-pages");
  const wans = await listWans(client);
  const clock = o.since !== undefined ? await routerClock(client) : null;
  let since: string | undefined;
  if (o.since !== undefined) {
    // The router's clock decides "today" and durations; this computer's clock is the fallback.
    const now = clock ?? localTime(new Date().toISOString());
    since = parseSince(o.since, now);
  }
  const includeWeb = o.web !== false;
  const parsed = new Map<string, HistoryEvent>();
  const keep = (e: HistoryEvent | null): e is HistoryEvent =>
    e !== null && (o.renewals || !RENEWAL_KINDS.includes(e.kind)) && (includeWeb || !e.kind.startsWith("web_"));
  const log = await readLog(client, {
    limit,
    maxPages,
    pageSize: HISTORY_PAGE_SIZE,
    since,
    match: (l) => {
      const e = parseLogLine(l, wans);
      if (!keep(e)) return false;
      parsed.set(`${l.time}\u0000${l.type}\u0000${l.content}`, e);
      return true;
    },
    onPage: (scanned, total) => ctx.out.progress(scanned, total ?? scanned, "reading the router log"),
  });
  ctx.out.progressDone();
  const events = log.lines.map((l) => parsed.get(`${l.time}\u0000${l.type}\u0000${l.content}`) ?? parseLogLine(l, wans)!).reverse();
  const outages = outagesFrom(events);
  const notes: string[] = [];
  try {
    const fw = checkFirmware(await readFirmware(client));
    if (fw.before_first_safe_for_link_backup) {
      notes.push(`Firmware ${fw.installed.version} is older than 1.4.1, whose fix 22 is "some logs could be lost while Link Backup was enabled": the log may have gaps.`);
    }
  } catch {
    // The note is optional.
  }
  if (log.truncated) notes.push(`Stopped after ${maxPages} pages of ${HISTORY_PAGE_SIZE} lines; raise --max-pages to read further back.`);
  const data = {
    since: since ?? null,
    router_clock: clock,
    events,
    outages,
    scanned: log.scanned,
    total: log.total,
    truncated: log.truncated,
    notes,
  };
  ctx.out.result(data, () => {
    const skin = ctx.out.skin;
    if (!events.length) ctx.out.info("No WAN events in the lines read.");
    else
      skin.table(
        ["router time", "wan", "name", "event", "detail"],
        events.map((e) => [
          e.time,
          e.wan ?? (e.client_ip ? "web" : ""),
          e.alias ?? "",
          e.kind,
          e.kind.startsWith("web_") ? (e.client_ip ?? e.message) : [e.ip ? `ip ${e.ip}` : "", e.gateway ? `gateway ${e.gateway}` : "", e.kind === "wan_other" || e.kind === "dhcp_failed" ? annotateWans(e.message, wans) : ""].filter(Boolean).join(", "),
        ]),
        { maxColWidth: 70, dropEmpty: ["name"] },
      );
    if (outages.length) {
      skin.section("Outages (down or offline until detected online)");
      skin.table(
        ["wan", "name", "down at", "online at", "seconds"],
        outages.map((x) => [x.wan, x.alias ?? "", x.down_at, x.online_at ?? "not in the lines read", x.seconds === null ? "" : String(x.seconds)]),
        { dropEmpty: ["name"] },
      );
    }
    skin.hint(`${events.length} event(s) from ${log.scanned} line(s) read of ${log.total ?? "?"}; times are the router's clock.`);
    for (const n of notes) ctx.out.warning(n);
  });
}

export function registerWatch(program: Command, rt: Runtime): void {
  const watch = program
    .command("watch")
    .description("Poll WAN state and log every change (link, online detection, default route); `watch history` reads the router's log")
    .option("--interval <seconds>", `seconds between polls (default ${WATCH_DEFAULT_INTERVAL_S}, minimum ${WATCH_MIN_INTERVAL_S})`, String(WATCH_DEFAULT_INTERVAL_S))
    .option("--duration <seconds>", "stop after this many seconds (default: until Ctrl+C)")
    .option("--log <path>", `append events to this JSON Lines file (default: ${WATCH_LOG_FILE} in the state directory)`)
    .option("--primary <wan>", "the WAN whose failover and failback are timed: wan1, its label or its name (default: the first Link Backup rule's primary, else WAN1)")
    .addHelpText(
      "after",
      "\nEach poll reads the WAN link state, the Online Detection verdict and the routing table\n" +
        "(three `get` calls) and logs an event when a WAN goes up or down, online or offline, or the\n" +
        "lowest-metric default route moves. One login serves the whole run. Ctrl+C stops and prints a\n" +
        "summary with the measured failover and failback times (primary down or back, to the default\n" +
        "route moving). Under --json, one JSON document is printed at the end; the log file has one\n" +
        "JSON object per line as events happen (for `tail -f`).",
    )
    .action(rt.action(async (ctx, o: WatchOptions) => runWatch(ctx, o)));

  watch
    .command("history")
    .description("WAN events from the router's own log (up/down, online/offline, DHCP), with web logins and logouts")
    .option("--since <time>", 'only events after this router time: "YYYY-MM-DD HH:MM", "HH:MM" (today), or 30m, 2h, 1d')
    .option("--limit <n>", "events to show at most, newest kept (default 100)", "100")
    .option("--max-pages <n>", `pages of ${HISTORY_PAGE_SIZE} log lines to read at most (default 40)`, "40")
    .option("--renewals", "include DHCP lease renewals (left out by default; a DHCP WAN renews every few minutes)")
    .option("--no-web", "leave out web logins and logouts")
    .addHelpText("after", "\nEvents are oldest first; times are the router's own clock. Web logins explain manual changes.")
    .action(rt.action(async (ctx, o: HistoryOptions) => runHistory(ctx, o)));
}
