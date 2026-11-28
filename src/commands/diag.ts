// `ping` and `trace` (alias `traceroute`): tests run by the router itself (src/core/diag.ts has the
// protocol). Without --via they run through every WAN that is up, one after another, and list the
// down ones too; `--via <wan>` runs through one WAN (wan1, WAN1, 1, its label or its name); `--via auto` sends
// from the LAN, so the routing table picks the WAN. Without a target, one of the well-known public
// addresses in src/core/ping-targets.ts is picked at random, the same one for every WAN.
// These are tests, not configuration changes, so they ask no confirmation; --dry-run prints the start
// requests instead of sending them.
import type { Command } from "commander";
import {
  LIMITS,
  PING_DEFAULTS,
  TRACE_DEFAULTS,
  checkRange,
  listInterfaces,
  ping,
  pingStatus,
  pingWaitMs,
  resolveInterface,
  routeFor,
  traceWaitMs,
  traceroute,
  validateTarget,
  wanFromFirstHop,
  type PingResult,
  type RoutedVia,
  type RouterInterface,
  type TraceResult,
} from "../core/diag.ts";
import { EXIT_ROUTER, UsageError } from "../core/errors.ts";
import { chooseTarget, describeTarget, type ChosenTarget } from "../core/ping-targets.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { routingTable, wanText } from "../core/wan.ts";
import type { Tone } from "../utils/repl-skin.ts";

type Mode = "every-wan" | "one-wan" | "auto";

interface Plan {
  mode: Mode;
  /** Every row of the answer, in port order: the interfaces tested, and (every-wan) the WANs that are down. */
  rows: Array<{ iface: RouterInterface; test: boolean }>;
  ifaces: RouterInterface[];
}

const VIA_HELP = "wan1, WAN1, 1, its label or its name: test through that WAN only; auto: send from the LAN, so the routing table picks the WAN (default: every WAN that is up)";

function maxWaitMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 600) throw new UsageError(`--max-wait must be a number of seconds from 1 to 600; got "${value}"`);
  return n * 1000;
}

/**
 * The interfaces to test through. An empty `iface` is not an option for `auto`: on firmware 1.2.1
 * every probe then times out, so auto sends from the first LAN interface.
 */
async function planRuns(ctx: CommandContext, via: string | undefined): Promise<Plan> {
  const ifaces = await listInterfaces(ctx.client());
  if (via === undefined) {
    const wans = ifaces.filter((i) => i.kind === "wan");
    if (!wans.length) throw new UsageError("the router lists no WAN interface", { interfaces: ifaces.map((i) => i.name) });
    return { mode: "every-wan", rows: wans.map((iface) => ({ iface, test: iface.up !== false })), ifaces };
  }
  if (via.trim().toLowerCase() === "auto") {
    const lan = ifaces.find((i) => i.kind === "lan");
    if (!lan) throw new UsageError(`the router lists no LAN interface to send from; pass --via with one of: ${ifaces.map((i) => i.name).join(", ")}`);
    return { mode: "auto", rows: [{ iface: lan, test: true }], ifaces };
  }
  const iface = resolveInterface(via, ifaces, ctx.out);
  if (iface.up === false) ctx.out.warning(`${wanText(iface)} is down; the test will most likely fail`);
  return { mode: "one-wan", rows: [{ iface, test: true }], ifaces };
}

/** For `auto`: which WAN carried the test, from the trace's first hop or else the routing table. */
async function routedVia(ctx: CommandContext, target: string, ifaces: RouterInterface[], trace?: TraceResult): Promise<RoutedVia> {
  const hop = trace ? wanFromFirstHop(trace.hops, ifaces) : null;
  if (hop) return hop;
  try {
    return routeFor(target, await routingTable(ctx.client()), ifaces);
  } catch {
    return { interface: null, label: null, alias: null, basis: "the routing table could not be read" };
  }
}

function targetFields(t: ChosenTarget): Record<string, unknown> {
  return { target: t.target, target_name: t.target_name, target_operator: t.target_operator, target_source: t.target_source };
}

function ifaceFields(i: RouterInterface): { interface: string; label: string; alias: string | null; up: boolean | null } {
  return { interface: i.name, label: i.label, alias: i.alias, up: i.up ?? null };
}

function dryRun(ctx: CommandContext, plan: Plan, chosen: ChosenTarget, extra: Record<string, unknown>, params: (i: RouterInterface) => Record<string, string>): void {
  const tested = plan.rows.filter((r) => r.test).map((r) => r.iface);
  const down = plan.rows.filter((r) => !r.test).map((r) => ({ interface: r.iface.name, label: r.iface.label, alias: r.iface.alias }));
  const requests = tested.map((i) => ({ interface: i.name, label: i.label, alias: i.alias, request: ctx.client().preview("diagnostic", "diag", "start", params(i)) }));
  ctx.out.result({ dry_run: true, sent: false, mode: plan.mode, ...targetFields(chosen), ...extra, requests, down }, () => {
    ctx.out.info(`Dry run: nothing was sent. Target ${describeTarget(chosen)}; one test would start per interface: ${tested.map(wanText).join(", ") || "none"}`);
    for (const r of requests) ctx.out.skin.hint(`${wanText({ name: r.interface, alias: r.alias })}: data=${JSON.stringify(r.request.body)}`);
    for (const d of down) ctx.out.skin.hint(`${wanText({ name: d.interface, label: d.label, alias: d.alias })}: down, not tested`);
  });
}

const ms1 = (v: number) => v.toFixed(1);

/** The WAN, name and label columns of a row; for `auto`, the WAN the routing table chose when known. */
function wanCells(mode: Mode, iface: RouterInterface, routed: RoutedVia | null): [string, string, string] {
  if (mode !== "auto") return [iface.name, iface.alias ?? "", iface.label];
  return routed?.interface ? [`auto: ${routed.interface}`, routed.alias ?? "", routed.label ?? routed.interface] : ["auto", "", "unknown WAN"];
}

/** The WAN of a row as prose: "WAN5 (LTE)"; for `auto`, the WAN the routing table chose. */
function wanProse(mode: Mode, iface: RouterInterface, routed: RoutedVia | null): string {
  if (mode !== "auto") return wanText(iface);
  return routed?.interface ? `auto: ${wanText({ name: routed.interface, label: routed.label, alias: routed.alias })}` : "auto (unknown WAN)";
}

function autoNote(ctx: CommandContext, iface: RouterInterface, routed: RoutedVia | null): void {
  if (!routed) return;
  if (routed.interface) ctx.out.skin.hint(`Sent from ${iface.name}; it went out of ${wanText({ name: routed.interface, label: routed.label, alias: routed.alias })}: ${routed.basis}.`);
  else ctx.out.skin.hint(`Sent from ${iface.name}; which WAN carried it is unknown: ${routed.basis}.`);
}

const PING_JSON_HELP = `
JSON (--json): {
  test: "ping", mode: "every-wan" | "one-wan" | "auto",
  target, target_name, target_operator,     the name and operator are null for an unknown target
  target_source: "given" | "random",
  count, size_bytes,
  results: [{                                one per WAN, down ones included
    interface, label, alias, up,             the interface the test was sent through ("LAN1" for auto); alias: the WAN's name or null
    tested,                                  false for a WAN that is down
    status: "ok" | "loss" | "no reply" | "down",
    routed_via: { interface, label, alias, basis }, auto only: the WAN that carried it (interface null when unknown)
    summary: { sent, received, lost, loss_percent, min_ms, avg_ms, max_ms } | null,
    replies: [{ seq, from, bytes, ttl, time_ms, time_below }],
    messages, finished, stopped, elapsed_ms,
    raw                                      the router's own output
  }]
}`;

const TRACE_JSON_HELP = `
JSON (--json): {
  test: "traceroute", mode: "every-wan" | "one-wan" | "auto",
  target, target_name, target_operator, target_source: "given" | "random",
  max_hops,
  results: [{                                one per WAN, down ones included
    interface, label, alias, up, tested,
    status: "reached" | "not reached" | "down",
    routed_via: { interface, label, alias, basis }, auto only
    reached, complete,
    hops: [{ hop, addresses, probes: [{ address, host, time_ms, flag }] }],
    messages, finished, stopped, elapsed_ms,
    raw                                      the router's own output
  }]
}`;

const PING_TONE: Record<string, Tone> = { ok: "good", loss: "warn", "no reply": "bad", down: "bad" };
const TRACE_TONE: Record<string, Tone> = { reached: "good", "not reached": "warn", down: "bad" };

export function registerPing(program: Command, rt: Runtime): void {
  program
    .command("ping")
    .description("Ping a host from the router through every WAN that is up, or through one")
    .argument("[target]", "IP address or domain name (default: a well-known public address, picked at random)")
    .option("--via <wan>", VIA_HELP)
    .option("--count <n>", `packets per WAN, ${LIMITS.count.join("-")} (default ${PING_DEFAULTS.count})`)
    .option("--size <bytes>", `packet size, ${LIMITS.size.join("-")} (default ${PING_DEFAULTS.size})`)
    .option("--max-wait <seconds>", "stop each WAN's test after this long (default: 2 s per packet plus 20 s)")
    .addHelpText("after", PING_JSON_HELP)
    .action(
      rt.action(async (ctx, rawTarget: string | undefined, o: { via?: string; count?: string; size?: string; maxWait?: string }) => {
        const chosen = chooseTarget(rawTarget === undefined ? undefined : validateTarget(rawTarget));
        const count = checkRange(o.count, "--count", LIMITS.count, PING_DEFAULTS.count);
        const size = checkRange(o.size, "--size", LIMITS.size, PING_DEFAULTS.size);
        const wait = maxWaitMs(o.maxWait) ?? pingWaitMs(count);
        const plan = await planRuns(ctx, o.via);
        const params = (i: RouterInterface) => ({ type: "0", ipaddr: chosen.target, iface: i.name, count: String(count), pktsize: String(size) });
        if (ctx.opts.dryRun) return dryRun(ctx, plan, chosen, { count, size_bytes: size }, params);

        // One at a time: the router keeps one test's output, so tests cannot overlap.
        const tested = plan.rows.filter((r) => r.test);
        const runs = new Map<string, PingResult>();
        for (const [n, r] of tested.entries()) {
          ctx.out.progress(n, tested.length, `pinging ${chosen.target} through ${wanText(r.iface)}`);
          runs.set(r.iface.name, await ping(ctx.client(), { target: chosen.target, iface: r.iface, count, size }, { maxWaitMs: wait }));
        }
        ctx.out.progressDone();
        const routed = plan.mode === "auto" ? await routedVia(ctx, chosen.target, plan.ifaces) : null;

        const results = plan.rows.map(({ iface }) => {
          const r = runs.get(iface.name);
          const base = { ...ifaceFields(iface), tested: Boolean(r), ...(routed ? { routed_via: routed } : {}) };
          if (!r) return { ...base, status: "down", summary: null, replies: [], messages: [], finished: false, stopped: false, elapsed_ms: 0, raw: "" };
          return { ...base, status: pingStatus(r.summary), summary: r.summary, replies: r.replies, messages: r.messages, finished: r.finished, stopped: r.stopped, elapsed_ms: r.elapsed_ms, raw: r.raw };
        });
        if (!runs.size) ctx.exitCode = EXIT_ROUTER;

        ctx.out.result({ test: "ping", mode: plan.mode, ...targetFields(chosen), count, size_bytes: size, results }, () => {
          const skin = ctx.out.skin;
          skin.section(`Ping ${describeTarget(chosen)}, ${count} packet${count === 1 ? "" : "s"}${plan.mode === "every-wan" ? " per WAN" : ""}`);
          skin.table(
            ["WAN", "name", "label", "avg", "range", "loss", "status"],
            results.map((r, i) => {
              const s = r.summary;
              const [wan, name, label] = wanCells(plan.mode, plan.rows[i].iface, routed);
              const times = s && s.received && s.avg_ms !== null && s.min_ms !== null && s.max_ms !== null;
              return [wan, name, label, times ? `${ms1(s.avg_ms!)} ms` : "", times ? `${ms1(s.min_ms!)}–${ms1(s.max_ms!)} ms` : "", s ? `${Number(s.loss_percent.toFixed(1))}%` : "", r.status];
            }),
            { rowTones: results.map((r) => PING_TONE[r.status]), dropEmpty: ["name"] },
          );
          if (plan.mode === "auto") autoNote(ctx, plan.rows[0].iface, routed);
          for (const [i, r] of results.entries()) for (const m of r.messages) ctx.out.warning(`${wanProse(plan.mode, plan.rows[i].iface, routed)}: ${m}`);
          for (const [i, r] of results.entries()) if (r.stopped) ctx.out.warning(`${wanProse(plan.mode, plan.rows[i].iface, routed)}: the test did not finish within ${Math.round(wait / 1000)} s and was stopped`);
          if (!runs.size) ctx.out.warning("no WAN is up, so nothing was tested");
        });
      }),
    );
}

export function registerTrace(program: Command, rt: Runtime): void {
  program
    .command("trace")
    .alias("traceroute")
    .description("Trace the route to a host from the router through every WAN that is up, or through one")
    .argument("[target]", "IP address or domain name (default: a well-known public address, picked at random)")
    .option("--via <wan>", VIA_HELP)
    .option("--max-hops <n>", `maximum hops, ${LIMITS.maxHops.join("-")} (default ${TRACE_DEFAULTS.maxHops})`)
    .option("--max-wait <seconds>", "stop each WAN's trace after this long (default: 3 s per hop plus 20 s)")
    .addHelpText("after", TRACE_JSON_HELP)
    .action(
      rt.action(async (ctx, rawTarget: string | undefined, o: { via?: string; maxHops?: string; maxWait?: string }) => {
        const chosen = chooseTarget(rawTarget === undefined ? undefined : validateTarget(rawTarget));
        const maxHops = checkRange(o.maxHops, "--max-hops", LIMITS.maxHops, TRACE_DEFAULTS.maxHops);
        const wait = maxWaitMs(o.maxWait) ?? traceWaitMs(maxHops);
        const plan = await planRuns(ctx, o.via);
        const params = (i: RouterInterface) => ({ type: "1", ipaddr: chosen.target, iface: i.name, ttl: String(maxHops) });
        if (ctx.opts.dryRun) return dryRun(ctx, plan, chosen, { max_hops: maxHops }, params);

        const tested = plan.rows.filter((r) => r.test);
        const runs = new Map<string, TraceResult>();
        for (const [n, r] of tested.entries()) {
          ctx.out.progress(n, tested.length, `tracing ${chosen.target} through ${wanText(r.iface)} (up to ${maxHops} hops)`);
          runs.set(r.iface.name, await traceroute(ctx.client(), { target: chosen.target, iface: r.iface, maxHops }, { maxWaitMs: wait }));
        }
        ctx.out.progressDone();
        const autoRun = plan.mode === "auto" ? runs.get(plan.rows[0].iface.name) : undefined;
        const routed = plan.mode === "auto" ? await routedVia(ctx, chosen.target, plan.ifaces, autoRun) : null;

        const results = plan.rows.map(({ iface }) => {
          const r = runs.get(iface.name);
          const base = { ...ifaceFields(iface), tested: Boolean(r), ...(routed ? { routed_via: routed } : {}) };
          if (!r) return { ...base, status: "down", reached: false, complete: false, hops: [], messages: [], finished: false, stopped: false, elapsed_ms: 0, raw: "" };
          return { ...base, status: r.reached ? "reached" : "not reached", reached: r.reached, complete: r.complete, hops: r.hops, messages: r.messages, finished: r.finished, stopped: r.stopped, elapsed_ms: r.elapsed_ms, raw: r.raw };
        });
        if (!runs.size) ctx.exitCode = EXIT_ROUTER;

        ctx.out.result({ test: "traceroute", mode: plan.mode, ...targetFields(chosen), max_hops: maxHops, results }, () => {
          const skin = ctx.out.skin;
          for (const [i, r] of results.entries()) {
            if (!r.tested) continue;
            skin.section(`Trace ${describeTarget(chosen)} through ${wanProse(plan.mode, plan.rows[i].iface, routed)}`);
            skin.table(
              ["hop", "address", "times"],
              r.hops.map((h) => {
                const times = h.probes.map((p) => (p.time_ms === null ? "*" : `${ms1(p.time_ms)}${p.flag ? ` ${p.flag}` : ""}`));
                return [String(h.hop), h.addresses.length ? h.addresses.join(", ") : "*", `${times.join("  ")}${h.probes.some((p) => p.time_ms !== null) ? " ms" : ""}`];
              }),
            );
            if (plan.mode === "auto") autoNote(ctx, plan.rows[i].iface, routed);
            for (const m of r.messages) ctx.out.warning(m);
            if (r.reached) ctx.out.success(`reached ${chosen.target} in ${r.hops.length} hop${r.hops.length === 1 ? "" : "s"}`);
            else ctx.out.warning(`${chosen.target} did not answer within ${maxHops} hops`);
            if (r.stopped) ctx.out.warning(`the trace did not finish within ${Math.round(wait / 1000)} s and was stopped`);
          }
          if (results.length > 1 || !runs.size) {
            skin.section(`Trace ${describeTarget(chosen)}, up to ${maxHops} hops per WAN`);
            skin.table(
              ["WAN", "name", "label", "hops", "last hop", "status"],
              results.map((r, i) => {
                const [wan, name, label] = wanCells(plan.mode, plan.rows[i].iface, routed);
                const last = r.hops[r.hops.length - 1];
                const best = last?.probes.map((p) => p.time_ms).filter((t): t is number => t !== null);
                return [wan, name, label, r.tested ? String(r.hops.length) : "", best?.length ? `${ms1(Math.min(...best))} ms` : "", r.status];
              }),
              { rowTones: results.map((r) => TRACE_TONE[r.status]), dropEmpty: ["name"] },
            );
          }
          if (!runs.size) ctx.out.warning("no WAN is up, so nothing was tested");
        });
      }),
    );
}
