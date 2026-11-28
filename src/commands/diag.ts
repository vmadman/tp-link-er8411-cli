// `diag`: ping and traceroute run by the router itself, through a chosen interface (src/core/diag.ts
// has the protocol). `--via` takes a WAN as wan1, WAN1, 1 or its label; the answer says what it
// resolved to. These are tests, not configuration changes, so they ask no confirmation; --dry-run
// prints the start request instead of sending it.
import type { Command } from "commander";
import {
  LIMITS,
  PING_DEFAULTS,
  TRACE_DEFAULTS,
  checkRange,
  validateTarget,
  listInterfaces,
  ping,
  pingWaitMs,
  resolveInterface,
  traceWaitMs,
  traceroute,
  type PingResult,
  type ResolvedInterface,
  type RouterInterface,
  type TraceResult,
} from "../core/diag.ts";
import { UsageError } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { formatValue } from "../utils/output.ts";

interface PingOpts {
  via?: string;
  count?: string;
  size?: string;
  maxWait?: string;
}

interface TraceOpts {
  via?: string;
  maxHops?: string;
  maxWait?: string;
}

function maxWaitMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1 || n > 600) throw new UsageError(`--max-wait must be a number of seconds from 1 to 600; got "${value}"`);
  return n * 1000;
}

function describeVia(i: ResolvedInterface): Record<string, unknown> {
  return {
    input: i.input,
    interface: i.name,
    label: i.label,
    kind: i.kind,
    up: i.up ?? null,
    ...(i.input === null ? { default: "no --via: sent from the LAN interface, so the router's routing table chooses the WAN" } : {}),
  };
}

/**
 * The interface to send through. Without --via: the first LAN interface, so the routing table picks
 * the WAN. An empty `iface` is not an option: on firmware 1.2.1 every probe then times out.
 */
async function resolveVia(ctx: CommandContext, via: string | undefined): Promise<ResolvedInterface> {
  const ifaces = await listInterfaces(ctx.client());
  if (via === undefined) {
    const lan = ifaces.find((i) => i.kind === "lan");
    if (!lan) throw new UsageError(`the router lists no LAN interface to send from; pass --via (one of: ${ifaces.map((i) => i.name).join(", ")})`);
    return { ...lan, input: null };
  }
  const iface = resolveInterface(via, ifaces);
  if (iface.input !== null && iface.input.toLowerCase() !== iface.name.toLowerCase()) ctx.out.info(`--via ${iface.input}: ${iface.name} (${iface.label})`);
  if (iface.up === false) ctx.out.warning(`${iface.name} (${iface.label}) is down; the test will most likely fail`);
  return iface;
}

function dryRun(ctx: CommandContext, params: Record<string, string>, extra: Record<string, unknown>): void {
  const request = ctx.client().preview("diagnostic", "diag", "start", params);
  ctx.out.result({ dry_run: true, sent: false, request, ...extra }, () => {
    ctx.out.info("Dry run: nothing was sent. The test would start with:");
    ctx.out.skin.hint(`POST ${request.url}`);
    ctx.out.skin.hint(`data=${JSON.stringify(request.body)}`);
  });
}

const ms = (v: number | null) => (v === null ? "" : `${v} ms`);

function renderPing(ctx: CommandContext, r: PingResult, via: RouterInterface): void {
  const skin = ctx.out.skin;
  skin.section(`Ping ${r.target} through ${via.name} (${via.label})${via.kind === "lan" ? ", the routing table chooses the WAN" : ""}`);
  if (r.replies.length) {
    skin.table(
      ["seq", "from", "bytes", "ttl", "time"],
      r.replies.map((p) => [formatValue(p.seq), p.from ?? "timed out", formatValue(p.bytes), formatValue(p.ttl), p.time_ms === null ? "" : `${p.time_below ? "<" : ""}${p.time_ms} ms`]),
    );
  }
  const s = r.summary;
  skin.statusBlock({
    Sent: String(s.sent),
    Received: String(s.received),
    Loss: `${s.loss_percent}%`,
    "Min/avg/max": s.received ? `${s.min_ms} / ${s.avg_ms} / ${s.max_ms} ms` : "",
  });
  for (const m of r.messages) ctx.out.warning(m);
  if (r.stopped) ctx.out.warning(`the test did not finish within ${Math.round(r.elapsed_ms / 1000)} s and was stopped`);
}

function renderTrace(ctx: CommandContext, r: TraceResult, via: RouterInterface): void {
  const skin = ctx.out.skin;
  skin.section(`Traceroute ${r.target} through ${via.name} (${via.label})${via.kind === "lan" ? ", the routing table chooses the WAN" : ""}`);
  skin.table(
    ["hop", "address", "times"],
    r.hops.map((h) => [
      String(h.hop),
      h.addresses.length ? h.addresses.join(", ") : "*",
      h.probes.map((p) => (p.time_ms === null ? "*" : `${p.time_ms} ms${p.flag ? ` ${p.flag}` : ""}`)).join("  "),
    ]),
  );
  for (const m of r.messages) ctx.out.warning(m);
  if (r.reached) ctx.out.success(`reached ${r.target} in ${r.hops.length} hops`);
  else ctx.out.warning(`${r.target} did not answer within ${r.max_hops} hops`);
  if (r.stopped) ctx.out.warning(`the trace did not finish within ${Math.round(r.elapsed_ms / 1000)} s and was stopped`);
}

export function registerDiag(program: Command, rt: Runtime): void {
  const diag = program.command("diag").description("Ping and traceroute run by the router, through a chosen WAN");

  diag
    .command("ping")
    .description("Ping a host from the router, optionally through one WAN")
    .argument("<target>", "IP address or domain name")
    .option("--via <wan>", "interface to send through: wan1, WAN1, 1, or its label (default: the LAN, so the routing table chooses the WAN)")
    .option("--count <n>", `packets to send, ${LIMITS.count.join("-")} (default ${PING_DEFAULTS.count})`)
    .option("--size <bytes>", `packet size, ${LIMITS.size.join("-")} (default ${PING_DEFAULTS.size})`)
    .option("--max-wait <seconds>", "stop the test after this long (default: 2 s per packet plus 20 s)")
    .action(
      rt.action(async (ctx, rawTarget: string, o: PingOpts) => {
        const target = validateTarget(rawTarget);
        const count = checkRange(o.count, "--count", LIMITS.count, PING_DEFAULTS.count);
        const size = checkRange(o.size, "--size", LIMITS.size, PING_DEFAULTS.size);
        const wait = maxWaitMs(o.maxWait);
        const iface = await resolveVia(ctx, o.via);
        if (ctx.opts.dryRun) {
          dryRun(ctx, { type: "0", ipaddr: target, iface: iface.name, count: String(count), pktsize: String(size) }, { via: describeVia(iface) });
          return;
        }
        ctx.out.info(`Pinging ${target} ${count} times through ${iface.name}...`);
        const r = await ping(ctx.client(), { target, iface, count, size }, { maxWaitMs: wait ?? pingWaitMs(count) });
        ctx.out.result({ ...r, via: describeVia(iface) }, () => renderPing(ctx, r, iface));
      }),
    );

  diag
    .command("traceroute")
    .alias("trace")
    .description("Trace the route to a host from the router, optionally through one WAN")
    .argument("<target>", "IP address or domain name")
    .option("--via <wan>", "interface to send through: wan1, WAN1, 1, or its label (default: the LAN, so the routing table chooses the WAN)")
    .option("--max-hops <n>", `maximum hops, ${LIMITS.maxHops.join("-")} (default ${TRACE_DEFAULTS.maxHops})`)
    .option("--max-wait <seconds>", "stop the trace after this long (default: 3 s per hop plus 20 s)")
    .action(
      rt.action(async (ctx, rawTarget: string, o: TraceOpts) => {
        const target = validateTarget(rawTarget);
        const maxHops = checkRange(o.maxHops, "--max-hops", LIMITS.maxHops, TRACE_DEFAULTS.maxHops);
        const wait = maxWaitMs(o.maxWait);
        const iface = await resolveVia(ctx, o.via);
        if (ctx.opts.dryRun) {
          dryRun(ctx, { type: "1", ipaddr: target, iface: iface.name, ttl: String(maxHops) }, { via: describeVia(iface) });
          return;
        }
        ctx.out.info(`Tracing the route to ${target} through ${iface.name} (up to ${maxHops} hops)...`);
        const r = await traceroute(ctx.client(), { target, iface, maxHops }, { maxWaitMs: wait ?? traceWaitMs(maxHops) });
        ctx.out.result({ ...r, via: describeVia(iface) }, () => renderTrace(ctx, r, iface));
      }),
    );

  diag
    .command("ping-all")
    .description("Ping a host through every WAN that is up, one after another, side by side")
    .argument("<target>", "IP address or domain name")
    .option("--count <n>", `packets per WAN, ${LIMITS.count.join("-")} (default ${PING_DEFAULTS.count})`)
    .option("--size <bytes>", `packet size, ${LIMITS.size.join("-")} (default ${PING_DEFAULTS.size})`)
    .option("--max-wait <seconds>", "stop each WAN's test after this long (default: 2 s per packet plus 20 s)")
    .action(
      rt.action(async (ctx, rawTarget: string, o: Omit<PingOpts, "via">) => {
        const target = validateTarget(rawTarget);
        const count = checkRange(o.count, "--count", LIMITS.count, PING_DEFAULTS.count);
        const size = checkRange(o.size, "--size", LIMITS.size, PING_DEFAULTS.size);
        const wait = maxWaitMs(o.maxWait);
        const wans = (await listInterfaces(ctx.client())).filter((i) => i.kind === "wan");
        const up = wans.filter((w) => w.up !== false);
        const skipped = wans.filter((w) => w.up === false).map((w) => ({ interface: w.name, label: w.label, reason: "down" }));
        if (!up.length) throw new UsageError(`no WAN is up (${wans.map((w) => w.name).join(", ") || "the router listed none"})`, { skipped });
        if (ctx.opts.dryRun) {
          const requests = up.map((w) => ctx.client().preview("diagnostic", "diag", "start", { type: "0", ipaddr: target, iface: w.name, count: String(count), pktsize: String(size) }));
          ctx.out.result({ dry_run: true, sent: false, requests, skipped }, () => {
            ctx.out.info(`Dry run: nothing was sent. One test would start per WAN: ${up.map((w) => w.name).join(", ")}`);
            for (const r of requests) ctx.out.skin.hint(`data=${JSON.stringify(r.body)}`);
          });
          return;
        }
        // One at a time: the router keeps one test's output, so tests cannot overlap.
        const results: PingResult[] = [];
        for (const [i, w] of up.entries()) {
          ctx.out.progress(i, up.length, `pinging ${target} through ${w.name}`);
          results.push(await ping(ctx.client(), { target, iface: w, count, size }, { maxWaitMs: wait ?? pingWaitMs(count) }));
        }
        ctx.out.progressDone();
        const rows = results.map((r, i) => ({ interface: up[i].name, label: up[i].label, ...r.summary, messages: r.messages, stopped: r.stopped }));
        ctx.out.result({ target, count, size_bytes: size, results: results.map((r, i) => ({ ...r, via: { interface: up[i].name, label: up[i].label } })), summary: rows, skipped }, () => {
          ctx.out.skin.section(`Ping ${target} through each WAN (${count} packets each)`);
          ctx.out.skin.table(
            ["WAN", "label", "sent", "received", "loss", "min", "avg", "max"],
            rows.map((r) => [r.interface, r.label, String(r.sent), String(r.received), `${r.loss_percent}%`, ms(r.min_ms), ms(r.avg_ms), ms(r.max_ms)]),
          );
          for (const r of rows) for (const m of r.messages) ctx.out.warning(`${r.interface}: ${m}`);
          for (const r of rows) if (r.stopped) ctx.out.warning(`${r.interface}: the test did not finish in time and was stopped`);
          for (const s of skipped) ctx.out.info(`${s.interface} (${s.label}) skipped: down`);
        });
      }),
    );
}
