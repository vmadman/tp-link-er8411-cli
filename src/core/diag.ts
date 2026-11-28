// Ping and traceroute run by the router (System Tools > Diagnostics > Diagnostics,
// pages/userrpm/diagnostic.html; backend luci/controller/admin/diagnostic.lua).
//
// Protocol, as the web page drives it, all on `diagnostic?form=diag`:
//   start     {"method":"start","params":{"type","ipaddr","iface",...}} starts the test
//   continue  the same params; answers `my_result` (the whole output so far) and `finish` (1 when done)
//   stop      the same params; kills the running test
// Params: `type` "0" ping or "1" traceroute; `ipaddr` the target (IP or domain); `iface` the
// interface's `t_name` from `interface?form=status` ("WAN1" sends through WAN1; "LAN1" sends from
// the LAN, so the routing table chooses the WAN; "" fails on 1.2.1: every probe times out); ping
// `count` (1-50) and `pktsize` (4-1472 bytes); traceroute `ttl`, the maximum hops (1-30).
// The page polls once a second. `finish` comes back as "1" or 1.
//
// What `start` changes: it stores count, pktsize, timeout and ttl in the router's `diagnostic`
// configuration (uci `diagnostic.params`), which only this diagnostic tool reads; the web page does
// the same on every test. It changes no network setting.
//
// Seen on firmware 1.2.1: a traceroute `start` answers only when the trace has finished, and its
// body is two answers run together (`{...}Status: 200 OK ... {...}`), which is not JSON. The
// trace has run; the next `continue` returns its whole output.
import { TransportError, UsageError } from "./errors.ts";
import { choicesText, findInterface, withAliases, type Notify } from "./wan.ts";
import { Er8411Client } from "../utils/er8411-backend.ts";

const MODULE = "diagnostic";
const FORM = "diag";
const POLL_MS = 1000;

export const PING_DEFAULTS = { count: 4, size: 64 };
export const TRACE_DEFAULTS = { maxHops: 20 };
export const LIMITS = { count: [1, 50], size: [4, 1472], maxHops: [1, 30] } as const;

// ---------------------------------------------------------------------------------------------
// Interfaces the router can send a test through

export interface RouterInterface {
  /** The router's name, sent as `iface`: "WAN1", "LAN1", or a VPN interface name. */
  name: string;
  /** The web interface's label, for example "SFP+ WAN1". */
  label: string;
  /** A WAN's alias (src/core/wan.ts); null for a WAN without one and for LAN and VPN interfaces. */
  alias: string | null;
  kind: "wan" | "lan" | "vpn";
  /** `t_isup`; undefined when the router does not say. */
  up: boolean | undefined;
  /** The interface's gateway; null when it has none (a LAN, or a WAN that is down). */
  gateway: string | null;
}

function entries(v: unknown): Record<string, unknown>[] {
  const list = Array.isArray(v) ? v : v && typeof v === "object" ? Object.values(v) : [];
  return list.filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object");
}

/**
 * Lists the interfaces the diagnostics page offers, with their up state.
 * Reads `interface?form=status2` (`get`): the same lists as the page's `interface?form=status`,
 * plus `t_isup`. WAN aliases come from src/core/wan.ts.
 */
export async function listInterfaces(client: Er8411Client): Promise<RouterInterface[]> {
  const data = (await client.call("interface", "status2", "get")) as Record<string, unknown> | undefined;
  const out: Omit<RouterInterface, "alias">[] = [];
  for (const [group, isVpn] of [["normal", false], ["vpn", true]] as const) {
    for (const e of entries(data?.[group])) {
      const name = typeof e.t_name === "string" ? e.t_name : undefined;
      if (!name) continue;
      out.push({
        name,
        label: typeof e.t_label === "string" ? e.t_label : name,
        kind: isVpn ? "vpn" : /^WAN\d+$/i.test(name) ? "wan" : "lan",
        up: typeof e.t_isup === "boolean" ? e.t_isup : e.t_isup === undefined ? undefined : String(e.t_isup) === "true" || String(e.t_isup) === "1",
        gateway: typeof e.gateway === "string" && e.gateway && e.gateway !== "0.0.0.0" ? e.gateway : null,
      });
    }
  }
  return withAliases(client, out);
}

export interface ResolvedInterface extends RouterInterface {
  /** What the user typed; null when the interface was chosen by default. */
  input: string | null;
}

/**
 * Resolves a user's interface name: "wan1", "WAN1", "1" (a WAN number), the label ("SFP+ WAN1") or
 * a WAN's alias, all case-insensitive (findInterface() in src/core/wan.ts). Throws a usage error
 * listing the choices when nothing matches.
 */
export function resolveInterface(input: string, ifaces: RouterInterface[], notify?: Notify): ResolvedInterface {
  const raw = input.trim();
  const match = findInterface(raw, ifaces, notify);
  if (!match) throw new UsageError(`no interface "${raw}"; choose one of: ${choicesText(ifaces)}`, { interfaces: ifaces.map((i) => i.name) });
  return { ...match, input: raw };
}

// ---------------------------------------------------------------------------------------------
// Parsing the router's output

export interface PingReply {
  seq: number | null;
  /** null when the probe timed out. */
  time_ms: number | null;
  /** True when the router printed "time<..." (faster than it can measure). */
  time_below: boolean;
  ttl: number | null;
  bytes: number | null;
  from: string | null;
}

export interface PingSummary {
  sent: number;
  received: number;
  lost: number;
  loss_percent: number;
  min_ms: number | null;
  avg_ms: number | null;
  max_ms: number | null;
}

export interface PingParsed {
  replies: PingReply[];
  summary: PingSummary;
  /** Lines that are neither replies nor statistics, such as "Network is unreachable." */
  messages: string[];
}

const num = (s: string | undefined): number | null => (s === undefined || s === "" || !Number.isFinite(Number(s)) ? null : Number(s));

/**
 * Parses ping output in the router's format:
 *   Reply from 1.1.1.1:  bytes=64  ttl=53  seq=1  time=14.625 ms
 *   Request timed out!
 *   Packets: Sent=3, Received=3, Lost=0 (0.00% loss)
 *   Round-trip min/avg/max = 14.188/14.421/14.625 ms
 */
export function parsePing(text: string): PingParsed {
  const replies: PingReply[] = [];
  const messages: string[] = [];
  let stats: Partial<PingSummary> = {};
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
    if (!line || /^PING\b/.test(line) || /^--- Ping Statistic/.test(line)) continue;
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^Reply from (.+?):\s+bytes=(\d+)\s+ttl=(\d+)\s+seq=(\d+)\s+time([=<])([\d.]+) ms/))) {
      replies.push({ from: m[1], bytes: num(m[2]), ttl: num(m[3]), seq: num(m[4]), time_below: m[5] === "<", time_ms: num(m[6]) });
    } else if (/^Request timed out/i.test(line)) {
      replies.push({ from: null, bytes: null, ttl: null, seq: replies.length + 1, time_below: false, time_ms: null });
    } else if ((m = line.match(/^Packets: Sent=(\d+), Received=(\d+), Lost=(\d+) \(([\d.]+)% loss\)/))) {
      stats = { ...stats, sent: Number(m[1]), received: Number(m[2]), lost: Number(m[3]), loss_percent: Number(m[4]) };
    } else if ((m = line.match(/^Round-trip min\/avg\/max = ([\d.]+)\/([\d.]+)\/([\d.]+) ms/))) {
      stats = { ...stats, min_ms: Number(m[1]), avg_ms: Number(m[2]), max_ms: Number(m[3]) };
    } else messages.push(line);
  }
  const times = replies.map((r) => r.time_ms).filter((t): t is number => t !== null);
  const sent = stats.sent ?? replies.length;
  const received = stats.received ?? times.length;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const summary: PingSummary = {
    sent,
    received,
    lost: stats.lost ?? sent - received,
    // With no packet count in the output (the router gave up, e.g. on a WAN that is down), nothing
    // came back, so the loss is 100%, not 0%.
    loss_percent: stats.loss_percent ?? (sent ? round(((sent - received) / sent) * 100) : received ? 0 : 100),
    min_ms: stats.min_ms ?? (times.length ? Math.min(...times) : null),
    avg_ms: stats.avg_ms ?? (times.length ? round(times.reduce((a, b) => a + b, 0) / times.length) : null),
    max_ms: stats.max_ms ?? (times.length ? Math.max(...times) : null),
  };
  return { replies, summary, messages };
}

export interface TraceProbe {
  /** null for a probe that got no answer ("*"). */
  address: string | null;
  host: string | null;
  time_ms: number | null;
  /** traceroute's flag after the time, such as "!H" (host unreachable). */
  flag: string | null;
}

export interface TraceHop {
  hop: number;
  probes: TraceProbe[];
  /** The addresses that answered at this hop, in order, without repeats. */
  addresses: string[];
}

export interface TraceParsed {
  hops: TraceHop[];
  /** True when the router printed "Trace Complete." */
  complete: boolean;
  /** Lines that are not hops, such as "Network is Unreachable." */
  messages: string[];
}

/**
 * Parses traceroute output:
 *    1  192.168.0.1 (192.168.0.1)  0.732 ms  0.740 ms  0.338 ms
 *    5  *  *  *
 *    6  a (a)  16.087 ms  b (b)  10.380 ms  c (c)  15.412 ms
 *   Trace Complete.
 */
export function parseTraceroute(text: string): TraceParsed {
  const hops: TraceHop[] = [];
  const messages: string[] = [];
  let complete = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^traceroute to /.test(line)) continue;
    if (/^Trace Complete/i.test(line)) {
      complete = true;
      continue;
    }
    const m = line.match(/^(\d+)\s+(.*)$/);
    if (!m) {
      messages.push(line);
      continue;
    }
    const probes: TraceProbe[] = [];
    let host: string | null = null;
    let address: string | null = null;
    const token = /\*|(\S+) \(([^)]+)\)|([\d.]+) ms(?:\s+(![A-Z0-9]*))?|(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+:[0-9a-f:]+)/gi;
    let t: RegExpExecArray | null;
    while ((t = token.exec(m[2]))) {
      if (t[0] === "*") probes.push({ address: null, host: null, time_ms: null, flag: null });
      else if (t[1] !== undefined) {
        host = t[1];
        address = t[2];
      } else if (t[3] !== undefined) probes.push({ address, host, time_ms: Number(t[3]), flag: t[4] ?? null });
      else if (t[5] !== undefined) {
        host = null;
        address = t[5];
      }
    }
    const addresses = [...new Set(probes.map((p) => p.address).filter((a): a is string => a !== null))];
    hops.push({ hop: Number(m[1]), probes, addresses });
  }
  return { hops, complete, messages };
}

// ---------------------------------------------------------------------------------------------
// Running a test

export interface RunOptions {
  /** The longest the whole test may take before it is stopped, in milliseconds. */
  maxWaitMs: number;
  /** Called after each poll with the output so far. */
  onProgress?: (text: string, elapsedMs: number) => void;
}

export interface RunResult {
  text: string;
  finished: boolean;
  /** True when the test did not finish within the wait and was stopped. */
  stopped: boolean;
  elapsed_ms: number;
}

export function validateTarget(target: string): string {
  const t = target.trim();
  // The router's own check (diagnostic.lua): ^[a-zA-Z0-9%-%.:_]+$
  if (!t || t.length > 253 || !/^[a-zA-Z0-9.:_-]+$/.test(t)) {
    throw new UsageError(`"${target}" is not an IP address or domain name the router accepts (letters, digits, . : _ -; at most 253 characters)`);
  }
  return t;
}

export function checkRange(value: string | number | undefined, name: string, [min, max]: readonly [number, number], fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}; got "${value}"`);
  return n;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True for the firmware 1.2.1 traceroute `start` answer that is two answers run together. */
function isDoubledAnswer(err: unknown): boolean {
  return err instanceof TransportError && err.status === 200 && /^\s*\{/.test(String(err.details.body ?? "")) && /not JSON/.test(err.message);
}

/** Starts a test, polls `continue` until `finish` is 1 or the wait runs out (then sends `stop`). */
async function runTest(client: Er8411Client, params: Record<string, string>, opts: RunOptions): Promise<RunResult> {
  const began = Date.now();
  const elapsed = () => Date.now() - began;
  let text = "";
  let finished = false;
  const read = (result: unknown) => {
    const r = (result ?? {}) as Record<string, unknown>;
    if (typeof r.my_result === "string" && r.my_result.trim()) text = r.my_result;
    finished = String(r.finish) === "1";
  };
  try {
    read(await client.call(MODULE, FORM, "start", params));
    // A `start` answer with finish 1 and no output is not the end: the output arrives by `continue`.
    if (finished && !text) finished = false;
  } catch (err) {
    if (!isDoubledAnswer(err)) throw err;
  }
  opts.onProgress?.(text, elapsed());
  while (!finished && elapsed() < opts.maxWaitMs) {
    await sleep(POLL_MS);
    read(await client.call(MODULE, FORM, "continue", params));
    opts.onProgress?.(text, elapsed());
  }
  let stopped = false;
  if (!finished) {
    await client.call(MODULE, FORM, "stop", params);
    stopped = true;
  }
  return { text, finished, stopped, elapsed_ms: elapsed() };
}

/** A client whose per-request timeout covers `ms`: a traceroute `start` answers only at the end. */
export function clientWithTimeout(client: Er8411Client, ms: number): Er8411Client {
  if (client.settings.timeoutMs >= ms) return client;
  return new Er8411Client({ ...client.settings, timeoutMs: ms }, client.store);
}

export interface PingRequest {
  target: string;
  iface?: RouterInterface;
  count?: number;
  size?: number;
}

export interface PingResult extends PingParsed {
  test: "ping";
  target: string;
  via: string | null;
  count: number;
  size_bytes: number;
  finished: boolean;
  stopped: boolean;
  elapsed_ms: number;
  raw: string;
}

/** Default wait for a ping: about 2 s per packet, plus 20 s. */
export function pingWaitMs(count: number): number {
  return (count * 2 + 20) * 1000;
}

export async function ping(client: Er8411Client, req: PingRequest, opts: Partial<RunOptions> = {}): Promise<PingResult> {
  const target = validateTarget(req.target);
  const count = checkRange(req.count, "--count", LIMITS.count, PING_DEFAULTS.count);
  const size = checkRange(req.size, "--size", LIMITS.size, PING_DEFAULTS.size);
  const run = await runTest(
    client,
    { type: "0", ipaddr: target, iface: req.iface?.name ?? "", count: String(count), pktsize: String(size) },
    { maxWaitMs: opts.maxWaitMs ?? pingWaitMs(count), onProgress: opts.onProgress },
  );
  return { test: "ping", target, via: req.iface?.name ?? null, count, size_bytes: size, ...parsePing(run.text), finished: run.finished, stopped: run.stopped, elapsed_ms: run.elapsed_ms, raw: run.text };
}

export interface TraceRequest {
  target: string;
  iface?: RouterInterface;
  maxHops?: number;
}

export interface TraceResult extends TraceParsed {
  test: "traceroute";
  target: string;
  via: string | null;
  max_hops: number;
  /** True when the last hop answered from the target's address. */
  reached: boolean;
  finished: boolean;
  stopped: boolean;
  elapsed_ms: number;
  raw: string;
}

/** Default wait for a traceroute: 3 probes of up to 1 s per hop, plus 20 s. */
export function traceWaitMs(maxHops: number): number {
  return (maxHops * 3 + 20) * 1000;
}

export async function traceroute(client: Er8411Client, req: TraceRequest, opts: Partial<RunOptions> = {}): Promise<TraceResult> {
  const target = validateTarget(req.target);
  const maxHops = checkRange(req.maxHops, "--max-hops", LIMITS.maxHops, TRACE_DEFAULTS.maxHops);
  const maxWaitMs = opts.maxWaitMs ?? traceWaitMs(maxHops);
  const run = await runTest(
    clientWithTimeout(client, maxWaitMs),
    { type: "1", ipaddr: target, iface: req.iface?.name ?? "", ttl: String(maxHops) },
    { maxWaitMs, onProgress: opts.onProgress },
  );
  const parsed = parseTraceroute(run.text);
  const last = parsed.hops[parsed.hops.length - 1];
  const reached = Boolean(last && (last.addresses.includes(target) || last.probes.some((p) => p.host === target)));
  return { test: "traceroute", target, via: req.iface?.name ?? null, max_hops: maxHops, ...parsed, reached, finished: run.finished, stopped: run.stopped, elapsed_ms: run.elapsed_ms, raw: run.text };
}

// ---------------------------------------------------------------------------------------------
// One word per result, and which WAN a test sent from the LAN went out of

/** "ok": every packet answered; "loss": some did not; "no reply": none did. */
export type PingStatus = "ok" | "loss" | "no reply";

export function pingStatus(s: PingSummary): PingStatus {
  if (s.received === 0) return "no reply";
  return s.received < s.sent || s.loss_percent > 0 ? "loss" : "ok";
}

export interface RoutedVia {
  /** The interface that carried the test, "WAN1"; null when it cannot be told. */
  interface: string | null;
  label: string | null;
  alias: string | null;
  /** How it was told, or why it could not be. */
  basis: string;
}

const ipv4 = (s: string): number | null => {
  const m = s.trim().match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.some((p) => p > 255) ? null : parts.reduce((a, p) => a * 256 + p, 0);
};

const prefixLen = (mask: number) => (mask.toString(2).match(/1/g) ?? []).length;

interface RouteLike {
  dest: string;
  mask: string;
  interface: string;
  metric: number | null;
}

/**
 * Which interface the routing table sends `target` out of: the longest matching prefix, then the
 * lowest metric. A domain name matches only the default routes. Policy routes are not read, so a
 * policy route can still send the test elsewhere; `basis` says so. Pure.
 */
export function routeFor(target: string, table: RouteLike[], ifaces: RouterInterface[]): RoutedVia {
  const addr = ipv4(target);
  const matches = table
    .map((r) => ({ r, dest: ipv4(r.dest), mask: ipv4(r.mask) }))
    .filter((x): x is { r: RouteLike; dest: number; mask: number } => x.dest !== null && x.mask !== null)
    .filter((x) => (addr === null ? x.mask === 0 : ((addr & x.mask) >>> 0) === ((x.dest & x.mask) >>> 0)));
  if (!matches.length) return { interface: null, label: null, alias: null, basis: "no route in the routing table matches the target" };
  const longest = Math.max(...matches.map((x) => prefixLen(x.mask)));
  const best = matches.filter((x) => prefixLen(x.mask) === longest);
  const lowest = Math.min(...best.map((x) => x.r.metric ?? Number.POSITIVE_INFINITY));
  const chosen = [...new Set(best.filter((x) => (x.r.metric ?? Number.POSITIVE_INFINITY) === lowest).map((x) => x.r.interface))];
  if (chosen.length !== 1) {
    return { interface: null, label: null, alias: null, basis: `the routing table has equal routes through ${chosen.join(" and ")} (load balancing), so the router picked one and does not say which` };
  }
  const name = chosen[0];
  const iface = ifaces.find((i) => i.name === name);
  return { interface: name, label: iface?.label ?? name, alias: iface?.alias ?? null, basis: "the routing table's route to the target (policy routes not checked)" };
}

/** The WAN whose gateway answered a trace's first hop; null when none did. Pure. */
export function wanFromFirstHop(hops: TraceHop[], ifaces: RouterInterface[]): RoutedVia | null {
  const first = hops.find((h) => h.hop === 1);
  const wan = first && ifaces.find((i) => i.kind === "wan" && i.gateway !== null && first.addresses.includes(i.gateway));
  return wan ? { interface: wan.name, label: wan.label, alias: wan.alias, basis: `the first hop is ${wan.name}'s gateway` } : null;
}
