// `watch`: WAN state over time, from two sources.
//
// 1. Live polling (`watch`): every poll reads the WANs through wanList() (src/core/wan.ts:
//    interface?form=status2 for the link, online?form=online for the Online Detection verdict,
//    routing?form=system_routetbl for the default routes) and compares it with the previous poll.
//    A change becomes an event: link up/down, online/offline, or the lowest-metric default route
//    moving to other WANs. Events are JSON Lines in the user's state directory.
// 2. The router's own log (`watch history`): logger?form=loglist through readLog()
//    (src/core/logs.ts), parsed into WAN events. Line shapes seen on firmware 1.2.1:
//      DHCP_CLIENT     "<label>: DHCP client getting IP succeeded. (IP-Address=a, Mask=m, Gateway=g)"
//                      "<label>: DHCP client releasing IP address succeeded. (IP-Address=a)"
//                      "<label>: DHCP client renewing IP succeeded. (...)"
//                      "<label>: DHCP client lease expired. Began renewing the lease."
//                      "<label>: DHCP client sending DHCP-DISCOVERY timeout."
//                      "[<mac>] failed to obtain the IP address for <label> because no response from the server."
//      LOGGER          "[<label>] of [<mac>] is up." / "... is down."
//      ONLINE_DECTION  "[<mac>]: The online detection result of [<label>] was online." / "... was offline."
//                      (the router's own spelling of the type)
//      WEB             "<ip> logged into the web interface successfully." / "<ip> logged out from the web interface."
//    <label> is the port name the web interface shows ("SFP+ WAN1", "WAN/LAN5"). Lines of other
//    types that name a WAN label are kept as `wan_other`, so unknown WAN events are not lost.
// Router log times are the router's clock ("YYYY-MM-DD HH:MM:SS"), compared as text.
// Everything here except readSnapshot() and routerClock() is pure.
import { UsageError } from "./errors.ts";
import { isRecord, type JsonRecord } from "./changes.ts";
import type { LogLine } from "./logs.ts";
import { aliasOf, wanList, wanText, type WanRef, type WanSummary } from "./wan.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

// ---------------------------------------------------------------------------------------------
// Live polling

export const WATCH_MIN_INTERVAL_S = 2;
export const WATCH_DEFAULT_INTERVAL_S = 5;
export const WATCH_LOG_FILE = "watch.jsonl";

export interface WanState {
  wan: string;
  label: string;
  alias: string | null;
  link: "up" | "down" | null;
  online: "online" | "offline" | null;
  default_route: boolean;
  metric: number | null;
}

export interface WatchSnapshot {
  /** ISO time on this computer's clock. */
  time: string;
  wans: WanState[];
  /** The WANs whose default route has the lowest metric (sorted). Empty when no WAN has one. */
  route_wans: string[];
}

export type WatchEventType =
  | "watch_started"
  | "link_up"
  | "link_down"
  | "online"
  | "offline"
  | "default_route_moved"
  | "poll_failed"
  | "poll_recovered"
  | "watch_stopped";

export interface WatchEvent {
  time: string;
  type: WatchEventType;
  wan?: string;
  label?: string;
  alias?: string | null;
  from?: unknown;
  to?: unknown;
  message: string;
  [extra: string]: unknown;
}

export function snapshotFrom(wans: WanSummary[], time: Date): WatchSnapshot {
  const states = wans.map(
    (w): WanState => ({
      wan: w.name,
      label: w.label,
      alias: w.alias,
      link: w.link,
      online: w.detection?.state === "up" ? "online" : w.detection?.state === "down" ? "offline" : null,
      default_route: w.default_route,
      metric: w.default_route_metric,
    }),
  );
  const withRoute = states.filter((s) => s.default_route && s.metric !== null);
  const lowest = withRoute.length ? Math.min(...withRoute.map((s) => s.metric!)) : null;
  const route_wans = lowest === null ? states.filter((s) => s.default_route).map((s) => s.wan) : withRoute.filter((s) => s.metric === lowest).map((s) => s.wan);
  return { time: time.toISOString(), wans: states, route_wans: [...route_wans].sort() };
}

/** One poll: the state of the given WANs (read once at the start, so each poll costs three `get`s). */
export async function readSnapshot(client: Er8411Client, wans: WanRef[], now: () => Date = () => new Date()): Promise<WatchSnapshot> {
  const { wans: list } = await wanList(client, wans);
  return snapshotFrom(list, now());
}

/** A WAN of a snapshot as prose: "WAN5 (LTE)". */
const stateText = (s: WanState) => wanText({ name: s.wan, label: s.label, alias: s.alias });
const namesIn = (names: string[], states: WanState[]) => names.map((n) => states.find((s) => s.wan === n)).map((s, i) => (s ? stateText(s) : names[i]));
const routeText = (names: string[], states: WanState[]) => (names.length ? namesIn(names, states).join(", ") : "no WAN");
const aliasesIn = (names: string[], states: WanState[]) => names.map((n) => states.find((s) => s.wan === n)?.alias ?? null);

/** The events between two polls. A value the router did not report (null) is not a change. */
export function diffSnapshots(prev: WatchSnapshot, next: WatchSnapshot): WatchEvent[] {
  const out: WatchEvent[] = [];
  for (const n of next.wans) {
    const p = prev.wans.find((w) => w.wan === n.wan);
    if (!p) continue;
    if (p.link && n.link && p.link !== n.link) {
      out.push({ time: next.time, type: n.link === "up" ? "link_up" : "link_down", wan: n.wan, label: n.label, alias: n.alias, from: p.link, to: n.link, message: `${stateText(n)} link ${n.link}` });
    }
    if (p.online && n.online && p.online !== n.online) {
      out.push({ time: next.time, type: n.online, wan: n.wan, label: n.label, alias: n.alias, from: p.online, to: n.online, message: `${stateText(n)} detected ${n.online}` });
    }
  }
  if (prev.route_wans.join() !== next.route_wans.join()) {
    out.push({
      time: next.time,
      type: "default_route_moved",
      from: prev.route_wans,
      to: next.route_wans,
      from_aliases: aliasesIn(prev.route_wans, next.wans),
      to_aliases: aliasesIn(next.route_wans, next.wans),
      message: `default route moved from ${routeText(prev.route_wans, next.wans)} to ${routeText(next.route_wans, next.wans)}`,
    });
  }
  return out;
}

export function startEvent(s: WatchSnapshot, primary: string, intervalS: number): WatchEvent {
  const parts = s.wans.map((w) => `${stateText(w)} ${w.link ?? "?"}/${w.online ?? "?"}`);
  return {
    time: s.time,
    type: "watch_started",
    primary,
    primary_alias: s.wans.find((w) => w.wan === primary)?.alias ?? null,
    interval_s: intervalS,
    state: s.wans,
    route_wans: s.route_wans,
    route_wans_aliases: aliasesIn(s.route_wans, s.wans),
    message: `watching every ${intervalS} s; ${parts.join(", ")}; default route on ${routeText(s.route_wans, s.wans)}`,
  };
}

export interface SwitchTiming {
  /** failover: the primary went down and the default route left it; failback: it came back and the route returned. */
  kind: "failover" | "failback";
  primary: string;
  /** When the primary was seen going down (failover) or coming back (failback). */
  started_at: string;
  trigger: WatchEventType;
  /** When the default route moved; null when it had not moved by the end of the watch. */
  route_moved_at: string | null;
  route_to: string[] | null;
  /** The alias of each of `route_to`, in the same order (null for none). */
  route_to_aliases: (string | null)[] | null;
  seconds: number | null;
}

/**
 * Measures switch times from the events: failover from the primary's first link_down/offline to
 * the default route leaving it; failback from the primary's first online or link_up after that
 * to the route returning to it.
 */
export function measureSwitches(events: WatchEvent[], primary: string): SwitchTiming[] {
  const out: SwitchTiming[] = [];
  let pending: SwitchTiming | undefined;
  let primaryDown = false;
  const seconds = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 100) / 10;
  for (const e of events) {
    if (e.wan === primary && (e.type === "link_down" || e.type === "offline")) {
      if (!primaryDown) {
        primaryDown = true;
        pending = { kind: "failover", primary, started_at: e.time, trigger: e.type, route_moved_at: null, route_to: null, route_to_aliases: null, seconds: null };
        out.push(pending);
      }
    } else if (e.wan === primary && (e.type === "online" || e.type === "link_up")) {
      if (primaryDown) {
        primaryDown = false;
        pending = { kind: "failback", primary, started_at: e.time, trigger: e.type, route_moved_at: null, route_to: null, route_to_aliases: null, seconds: null };
        out.push(pending);
      }
    } else if (e.type === "default_route_moved" && pending && pending.route_moved_at === null) {
      const to = (e.to as string[]) ?? [];
      const done = pending.kind === "failover" ? !to.includes(primary) : to.includes(primary);
      if (done) {
        pending.route_moved_at = e.time;
        pending.route_to = to;
        pending.route_to_aliases = (e.to_aliases as (string | null)[] | undefined) ?? to.map(() => null);
        pending.seconds = seconds(pending.started_at, e.time);
        pending = undefined;
      }
    }
  }
  return out;
}

export interface WatchSummary {
  started_at: string;
  stopped_at: string;
  polls: number;
  failed_polls: number;
  /** Change events seen (start and stop lines excluded). */
  events: number;
  by_type: Record<string, number>;
  switches: SwitchTiming[];
}

export function summarizeWatch(events: WatchEvent[], primary: string, polls: number, failedPolls: number): WatchSummary {
  const changes = events.filter((e) => e.type !== "watch_started" && e.type !== "watch_stopped");
  const by_type: Record<string, number> = {};
  for (const e of changes) by_type[e.type] = (by_type[e.type] ?? 0) + 1;
  return {
    started_at: events[0]?.time ?? "",
    stopped_at: events[events.length - 1]?.time ?? "",
    polls,
    failed_polls: failedPolls,
    events: changes.length,
    by_type,
    switches: measureSwitches(changes, primary),
  };
}

/** Parses --interval / --duration seconds. */
export function parseSeconds(text: string, flag: string, min: number): number {
  const n = Number(text);
  if (!Number.isFinite(n) || n < min) throw new UsageError(`${flag} takes seconds, ${min} or more; got "${text}"`);
  return n;
}

// ---------------------------------------------------------------------------------------------
// The router's log

export type HistoryKind =
  | "link_up"
  | "link_down"
  | "online"
  | "offline"
  | "dhcp_obtained"
  | "dhcp_released"
  | "dhcp_renewed"
  | "dhcp_lease_expired"
  | "dhcp_discover_timeout"
  | "dhcp_failed"
  | "wan_other"
  | "web_login"
  | "web_logout"
  | "web_other";

/** Kinds left out unless asked for: a DHCP WAN renews every few minutes. */
export const RENEWAL_KINDS: HistoryKind[] = ["dhcp_renewed", "dhcp_lease_expired"];

export interface HistoryEvent {
  /** Router clock, "YYYY-MM-DD HH:MM:SS". */
  time: string;
  kind: HistoryKind;
  wan: string | null;
  label: string | null;
  /** The WAN's alias; null for none, and for events about no WAN. */
  alias: string | null;
  /** Log type and level as the router wrote them. */
  type: string;
  level: string;
  /** The log line's text, unchanged. */
  message: string;
  mac?: string;
  ip?: string;
  gateway?: string;
  /** For web logins and logouts: the address the browser came from. */
  client_ip?: string;
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, "");
}

/** Maps a port label from the log ("SFP+ WAN1", "WAN/LAN5") to a WAN name; falls back to the label's trailing number. */
export function wanFromLabel(label: string, wans: WanRef[]): string | null {
  const q = squash(label);
  const hit = wans.find((w) => squash(w.label) === q) ?? wans.find((w) => squash(w.name) === q);
  if (hit) return hit.name;
  const m = /WAN\D*?(\d+)\s*$/i.exec(label) ?? /WAN.*?(\d+)/i.exec(label);
  return m ? `WAN${m[1]}` : null;
}

const MAC = /[0-9A-Fa-f]{2}(?:[-:][0-9A-Fa-f]{2}){5}/;

/** Parses one log line into a WAN or web event; null for lines about neither. */
export function parseLogLine(l: LogLine, wans: WanRef[]): HistoryEvent | null {
  const base = { time: l.time, type: l.type, level: l.level, message: l.content };
  const type = l.type.toUpperCase();
  const c = l.content;
  const mac = MAC.exec(c)?.[0];
  const ev = (kind: HistoryKind, label: string | null, extra: Partial<HistoryEvent> = {}): HistoryEvent => {
    const wan = label ? wanFromLabel(label, wans) : null;
    return { ...base, kind, label, wan, alias: aliasOf(wan, wans), ...(mac ? { mac } : {}), ...extra };
  };
  let m: RegExpExecArray | null;

  if (type === "WEB") {
    if ((m = /^\s*(\S+) logged into the web interface/i.exec(c))) return { ...ev("web_login", null), client_ip: m[1] };
    if ((m = /^\s*(\S+) logged out from the web interface/i.exec(c))) return { ...ev("web_logout", null), client_ip: m[1] };
    return ev("web_other", null);
  }
  if ((m = /^\[([^\]]+)\] of \[[^\]]*\] is (up|down)/i.exec(c))) return ev(m[2].toLowerCase() === "up" ? "link_up" : "link_down", m[1]);
  if ((m = /online detection result of \[([^\]]+)\] was (online|offline)/i.exec(c))) return ev(m[2].toLowerCase() === "online" ? "online" : "offline", m[1]);
  if ((m = /^([^:[\]]+): DHCP client (getting|releasing|renewing) IP(?: address)? succeeded/i.exec(c))) {
    const ip = /IP-Address=([\d.]+)/.exec(c)?.[1];
    const gateway = /Gateway=([\d.]+)/.exec(c)?.[1];
    const kind: HistoryKind = m[2].toLowerCase() === "getting" ? "dhcp_obtained" : m[2].toLowerCase() === "releasing" ? "dhcp_released" : "dhcp_renewed";
    return ev(kind, m[1].trim(), { ...(ip ? { ip } : {}), ...(gateway ? { gateway } : {}) });
  }
  if ((m = /^([^:[\]]+): DHCP client lease expired/i.exec(c))) return ev("dhcp_lease_expired", m[1].trim());
  if ((m = /^([^:[\]]+): DHCP client sending DHCP-DISCOVERY timeout/i.exec(c))) return ev("dhcp_discover_timeout", m[1].trim());
  if ((m = /failed to obtain the IP address for (.+?) because/i.exec(c))) return ev("dhcp_failed", m[1].trim());

  // Any other line naming a WAN port label (PPPoE, Link Backup, ... on firmware not seen yet).
  if (type !== "DHCP_SERVER") {
    const named = wans.find((w) => c.includes(w.label));
    if (named) return ev("wan_other", named.label);
  }
  return null;
}

export interface Outage {
  wan: string;
  label: string | null;
  alias: string | null;
  /** The first link_down or offline. */
  down_at: string;
  /** The next online; null when the log holds none after it. */
  online_at: string | null;
  seconds: number | null;
}

/** Router clock text to milliseconds, reading it as UTC (only differences are used). */
export function routerTimeMs(t: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(t);
  if (!m) return Number.NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
}

export function formatRouterTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** Pairs each WAN's going down with its next "online", from events in time order (oldest first). */
export function outagesFrom(events: HistoryEvent[]): Outage[] {
  const out: Outage[] = [];
  const open = new Map<string, Outage>();
  for (const e of events) {
    if (!e.wan) continue;
    if (e.kind === "link_down" || e.kind === "offline") {
      if (!open.has(e.wan)) {
        const o: Outage = { wan: e.wan, label: e.label, alias: e.alias, down_at: e.time, online_at: null, seconds: null };
        open.set(e.wan, o);
        out.push(o);
      }
    } else if (e.kind === "online") {
      const o = open.get(e.wan);
      if (o) {
        o.online_at = e.time;
        o.seconds = Math.round((routerTimeMs(e.time) - routerTimeMs(o.down_at)) / 1000);
        open.delete(e.wan);
      }
    }
  }
  return out;
}

/** The router's clock from time?form=settings ({date: "MM/DD/YYYY", time: "HH:MM:SS"}), as router log text. */
export function routerClockText(settings: unknown): string | null {
  if (!isRecord(settings)) return null;
  const s = settings as JsonRecord;
  const d = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(s.date ?? ""));
  const t = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(String(s.time ?? ""));
  if (!d || !t) return null;
  const p = (n: string) => n.padStart(2, "0");
  return `${d[3]}-${p(d[1])}-${p(d[2])} ${p(t[1])}:${t[2]}:${t[3]}`;
}

/** Reads the router's clock; null when the endpoint does not answer as expected. */
export async function routerClock(client: Er8411Client): Promise<string | null> {
  try {
    return routerClockText(await client.call("time", "settings", "get"));
  } catch {
    return null;
  }
}

/**
 * Parses --since into router log time text. Accepts "2026-11-27 21:00[:00]" (or with T),
 * "2026-11-27" (midnight), "21:00[:00]" (today on the router's clock), and "90s", "30m", "2h",
 * "1d" (that long before the router's clock).
 */
export function parseSince(text: string, routerNow: string): string {
  const t = text.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t))) {
    const p = (n: string | undefined) => (n ?? "00").padStart(2, "0");
    return `${m[1]} ${p(m[2])}:${p(m[3])}:${p(m[4])}`;
  }
  if ((m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(t))) {
    return `${routerNow.slice(0, 10)} ${m[1].padStart(2, "0")}:${m[2]}:${m[3] ?? "00"}`;
  }
  if ((m = /^(\d+(?:\.\d+)?)\s*(s|sec|m|min|h|hr|d|day)s?$/i.exec(t))) {
    const unit = m[2][0].toLowerCase();
    const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit as "s" | "m" | "h" | "d"];
    return formatRouterTime(routerTimeMs(routerNow) - ms);
  }
  throw new UsageError(`--since takes "YYYY-MM-DD HH:MM", "YYYY-MM-DD", "HH:MM" (today) or a duration like 30m, 2h, 1d; got "${text}"`);
}
