// WAN ports: which ports are WANs, their connection state and address, their Online Detection
// verdict, and which hold a default route. Read-only `get` calls, checked on firmware 1.2.1:
//   interface_wan?form=wanmode            wan_numbers (port indexes set as WAN), wan_names (index -> label)
//   interface?form=status2                per interface: t_name, t_label, t_proto, t_isup, ipaddr, netmask, gateway, dns1, dns2
//   interface_wan?form=wanconfig {wan_id}  one WAN's settings: proto, mtu, hostname, dns1, dns2, uplink, downlink, ...
//   interface_wan?form=status {wan_id, proto}  one WAN's connection: t_isup, ipaddr, netmask, gateway, dns1, dns2
//   online?form=online                    Online Detection per WAN: mode, gateway (ping target), dns, state
//   routing?form=system_routetbl          the system routing table: dest, mask, gateway, interface, metric
// `t_isup` is what the web interface's System Status page shows as "Link Up" / "Link Down"
// (system_state.html); the router reports no separate physical-link state for WAN ports.
//
// A WAN's identity is settled here and nowhere else:
//   name   the canonical name, "WAN<index>", as in t_name and the `interface` fields ("WAN5");
//   label  the port name the web interface shows ("SFP+ WAN1", "WAN/LAN5");
//   alias  the name the user gave the WAN: the "Host Name" box of the WAN page
//          (interface_wan.html, field `hostname` of interface_wan?form=wanconfig). The page shows
//          it for DHCP only, and the router also sends it to the ISP as the DHCP host name. Other
//          connection types, and an empty box, have no alias (null).
// Aliases cost one wanconfig read per WAN, so they are kept in <state dir>/wan-aliases.json for
// ALIAS_TTL_MS, per router URL. A missing or stale entry is read again on use; a WAN's settings
// read for any other reason (wanDetail) refresh its entry. A failed alias read gives null and is
// not kept; it never fails the command.
import fs from "node:fs";
import path from "node:path";
import { toCliError, UsageError } from "./errors.ts";
import { asList, isRecord, type JsonRecord } from "./changes.ts";
import { num, readOptional, readRequired, str, type Unavailable } from "./reads.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

export interface WanRef {
  /** Canonical name, "WAN1". */
  name: string;
  /** The port index the API's `wan_id` takes, "1". */
  id: string;
  /** The port name the web interface shows, "SFP+ WAN1". */
  label: string;
  /** The user's name for the WAN (the WAN page's Host Name, DHCP only); null when it has none. */
  alias: string | null;
}

/** Any interface a command shows or accepts: WANs, and the LAN and VPN interfaces some commands take too. */
export interface InterfaceRef {
  name: string;
  label: string;
  /** A WAN's alias; null for a WAN without one and for every other interface. */
  alias: string | null;
}

const WAN_NAME = /^WAN\d+$/;

// ---------------------------------------------------------------------------------------------
// Aliases and their cache

export const ALIAS_CACHE_FILE = "wan-aliases.json";
export const ALIAS_TTL_MS = 5 * 60_000;

interface AliasEntry {
  alias: string | null;
  /** When it was read, in milliseconds since the epoch. */
  read_at: number;
}

interface AliasCache {
  version: 1;
  /** Router URL -> WAN name -> entry. */
  routers: Record<string, Record<string, AliasEntry>>;
}

/** The alias file sits next to the login cache, in the client's state directory; none without one. */
export function aliasCacheFile(client: Er8411Client): string | undefined {
  return client.store ? path.join(path.dirname(client.store.file), ALIAS_CACHE_FILE) : undefined;
}

function readAliasCache(file: string): AliasCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AliasCache>;
    if (parsed?.version === 1 && isRecord(parsed.routers)) return { version: 1, routers: parsed.routers as AliasCache["routers"] };
  } catch {
    // Missing or unreadable: start empty; the cost is one read per WAN.
  }
  return { version: 1, routers: {} };
}

function storeAliases(client: Er8411Client, entries: Record<string, AliasEntry>): void {
  const file = aliasCacheFile(client);
  if (!file || !Object.keys(entries).length) return;
  try {
    const cache = readAliasCache(file);
    cache.routers[client.settings.url] = { ...cache.routers[client.settings.url], ...entries };
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // A cache that cannot be written only costs reads next time.
  }
}

/** A WAN's alias from its settings (interface_wan?form=wanconfig): the Host Name of a DHCP WAN, else null. */
export function aliasFromConfig(config: unknown): string | null {
  if (!isRecord(config) || config.proto !== "dhcp") return null;
  return str(config.hostname)?.trim() || null;
}

/** Records a WAN's alias from settings just read, so the next command needs no read for it. */
export function rememberAlias(client: Er8411Client, wan: string, config: unknown, now: () => number = Date.now): string | null {
  const alias = aliasFromConfig(config);
  if (isRecord(config)) storeAliases(client, { [wan]: { alias, read_at: now() } });
  return alias;
}

/**
 * The aliases of these WAN names (other names are skipped): from the cache when fresh, else read
 * from the router. A failed read gives null and is not kept; only a refused login is thrown.
 */
export async function wanAliases(client: Er8411Client, names: Iterable<string>, now: () => number = Date.now): Promise<Map<string, string | null>> {
  const wanted = [...new Set(names)].filter((n) => WAN_NAME.test(n));
  const out = new Map<string, string | null>();
  if (!wanted.length) return out;
  const file = aliasCacheFile(client);
  const cached = file ? (readAliasCache(file).routers[client.settings.url] ?? {}) : {};
  const fresh: Record<string, AliasEntry> = {};
  for (const name of wanted) {
    const e = cached[name];
    const age = e && typeof e.read_at === "number" ? now() - e.read_at : Number.NaN;
    if (age >= 0 && age < ALIAS_TTL_MS) {
      out.set(name, e.alias ?? null);
      continue;
    }
    try {
      const config = await client.call("interface_wan", "wanconfig", "get", { wan_id: name.slice(3) });
      const alias = aliasFromConfig(config);
      out.set(name, alias);
      if (isRecord(config)) fresh[name] = { alias, read_at: now() };
    } catch (err) {
      if (toCliError(err).type === "login_refused") throw err;
      out.set(name, null);
    }
  }
  storeAliases(client, fresh);
  return out;
}

/** The list with each entry's alias (null for names that are not WANs), through wanAliases(). */
export async function withAliases<T extends { name: string }>(client: Er8411Client, list: T[]): Promise<Array<T & { alias: string | null }>> {
  const aliases = await wanAliases(client, list.map((i) => i.name));
  return list.map((i) => ({ ...i, alias: aliases.get(i.name) ?? null }));
}

// ---------------------------------------------------------------------------------------------
// Listing, naming and resolving WANs

/** The ports set as WAN in Network > WAN > WAN Mode, in port order, with their aliases. */
export async function listWans(client: Er8411Client): Promise<WanRef[]> {
  const unavailable: Unavailable[] = [];
  const mode = await readOptional<JsonRecord>(client, "interface_wan", "wanmode", unavailable);
  let refs: Omit<WanRef, "alias">[];
  if (isRecord(mode) && Array.isArray(mode.wan_numbers)) {
    const names = asList(mode.wan_names);
    refs = mode.wan_numbers.map(String).map((id) => {
      const n = names.find((w) => String(w.index) === id);
      return { name: `WAN${id}`, id, label: str(n?.name) ?? `WAN${id}` };
    });
  } else {
    // Without wanmode, fall back to the interfaces whose name is WAN<n>.
    const status = await readRequired<JsonRecord>(client, "interface", "status2");
    refs = asList(status.normal)
      .filter((i) => WAN_NAME.test(String(i.t_name)))
      .map((i) => ({ name: String(i.t_name), id: String(i.t_name).slice(3), label: str(i.t_label) ?? String(i.t_name) }));
  }
  return withAliases(client, refs);
}

/** The WANs, for naming them in output only: an empty list when they cannot be read, so the command still runs. */
export async function wansForDisplay(client: Er8411Client): Promise<WanRef[]> {
  try {
    return await listWans(client);
  } catch (err) {
    if (toCliError(err).type === "login_refused") throw err;
    return [];
  }
}

/** How prose names a WAN: "WAN5 (LTE)" with an alias, else "WAN1 (SFP+ WAN1)", else "WAN2". */
export function wanText(w: { name: string; label?: string | null; alias?: string | null }): string {
  if (w.alias) return `${w.name} (${w.alias})`;
  return w.label && w.label !== w.name ? `${w.name} (${w.label})` : w.name;
}

/** wanText() for a name looked up in `list`; a name not in it is returned as it is. */
export function wanTextOf(name: string, list: InterfaceRef[]): string {
  const w = list.find((i) => i.name === name);
  return w ? wanText(w) : name;
}

/** The alias of a name in `list`; null when it has none or is not in it. */
export function aliasOf(name: string | null | undefined, list: InterfaceRef[]): string | null {
  return (name && list.find((i) => i.name === name)?.alias) || null;
}

/** Labels for interface names (WAN1 -> "SFP+ WAN1"), for showing lists that hold names. */
export function labelOf(name: string, list: InterfaceRef[]): string {
  return list.find((w) => w.name === name)?.label ?? name;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface Mention {
  wan: WanRef;
  index: number;
  length: number;
}

/** Each mention of a WAN's label or name in a text, longest terms first ("SFP+ WAN1" before "WAN1"). */
function mentions(text: string, wans: WanRef[]): Mention[] {
  const terms = wans.flatMap((w) => [w.label, w.name].filter(Boolean).map((t) => ({ t, w })));
  if (!terms.length) return [];
  terms.sort((a, b) => b.t.length - a.t.length);
  const re = new RegExp(`(?<![\\w/+])(?:${terms.map((x) => escapeRegExp(x.t)).join("|")})(?![\\w/+])`, "gi");
  const out: Mention[] = [];
  for (const m of text.matchAll(re)) {
    const hit = terms.find((x) => x.t.toLowerCase() === m[0].toLowerCase());
    if (hit) out.push({ wan: hit.w, index: m.index, length: m[0].length });
  }
  return out;
}

/** The WANs a text mentions by label or name ("WAN/LAN5: DHCP ..."), in order of first mention. */
export function wansMentioned(text: string, wans: WanRef[]): WanRef[] {
  const out: WanRef[] = [];
  for (const m of mentions(text, wans)) if (!out.includes(m.wan)) out.push(m.wan);
  return out;
}

/**
 * Adds the alias after each WAN label or name in a text: "WAN/LAN5: DHCP ..." becomes
 * "WAN/LAN5 (LTE): DHCP ...". A mention already followed by its alias is left alone.
 */
export function annotateWans(text: string, wans: WanRef[]): string {
  let out = "";
  let at = 0;
  for (const m of mentions(text, wans)) {
    const end = m.index + m.length;
    out += text.slice(at, end);
    at = end;
    if (m.wan.alias && !text.startsWith(` (${m.wan.alias})`, end)) out += ` (${m.wan.alias})`;
  }
  return out + text.slice(at);
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, "");
}

/** Where a note about how a name was resolved goes: an Output, which leaves info lines out under --json. */
export interface Notify {
  info(message: string): void;
}

/**
 * Finds an interface given as its name ("wan1", "WAN1", "wan 1", "wan01"), a bare number (WAN<n>), its
 * label ("SFP+ WAN1") or a WAN's alias ("lte"); case, spaces, dashes and underscores are
 * ignored. Names, numbers and labels win over aliases. An alias two WANs share is a usage error
 * naming both. A match by label or alias is told to `notify`: "lte -> WAN5 (LTE)".
 * Returns undefined when nothing matches.
 */
export function findInterface<T extends InterfaceRef>(input: string, list: T[], notify?: Notify): T | undefined {
  const q = squash(input);
  const number = /^(?:wan)?(\d+)$/.exec(q);
  const byName = list.find((i) => squash(i.name) === q) ?? (number ? list.find((i) => squash(i.name) === `wan${Number(number[1])}`) : undefined);
  if (byName) return byName;
  const byLabel = list.find((i) => squash(i.label) === q);
  const byAlias = byLabel ? [] : list.filter((i) => i.alias && squash(i.alias) === q);
  if (byAlias.length > 1) {
    throw new UsageError(`"${input}" names ${byAlias.length} WANs: ${byAlias.map(wanText).join(" and ")}; give one as ${byAlias.map((i) => i.name).join(" or ")}`, {
      matches: byAlias.map((i) => ({ wan: i.name, label: i.label, alias: i.alias })),
    });
  }
  const hit = byLabel ?? byAlias[0];
  if (hit) notify?.info(`${input.trim()} -> ${wanText(hit)}`);
  return hit;
}

/** The choices for an error message: "WAN1 (SFP+ WAN1), WAN5 (LTE)". */
export function choicesText(list: InterfaceRef[]): string {
  return list.map(wanText).join(", ") || "none";
}

/**
 * Resolves a WAN given as "wan1", "WAN1", "1", its label ("SFP+ WAN1") or its alias.
 * Throws a usage error listing the WANs when nothing matches.
 */
export function resolveWan(input: string, wans: WanRef[], notify?: Notify): WanRef {
  const hit = findInterface(input, wans, notify);
  if (hit) return hit;
  throw new UsageError(`"${input}" is not a WAN port on this router; the WANs are: ${choicesText(wans)}`, { wans });
}

export function resolveWans(inputs: string[], wans: WanRef[], notify?: Notify): WanRef[] {
  const out: WanRef[] = [];
  for (const i of inputs.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean)) {
    const w = resolveWan(i, wans, notify);
    if (!out.some((o) => o.name === w.name)) out.push(w);
  }
  return out;
}

export interface Route {
  dest: string;
  mask: string;
  gateway: string;
  interface: string;
  label: string;
  /** The interface's alias when it is a WAN with one; null otherwise. */
  alias: string | null;
  metric: number | null;
}

export function isDefaultRoute(r: Route): boolean {
  return r.dest === "0.0.0.0" && r.mask === "0.0.0.0";
}

export async function routingTable(client: Er8411Client): Promise<Route[]> {
  const rows = asList(await readRequired(client, "routing", "system_routetbl"));
  const aliases = await wanAliases(client, rows.map((r) => String(r.interface ?? "")));
  return rows.map((r) => ({
    dest: String(r.dest ?? ""),
    mask: String(r.mask ?? ""),
    gateway: String(r.gateway ?? ""),
    interface: String(r.interface ?? ""),
    label: str(r.t_label) ?? String(r.interface ?? ""),
    alias: aliases.get(String(r.interface ?? "")) ?? null,
    metric: num(r.metric) ?? null,
  }));
}

export interface DetectionState {
  /** auto, manual or always_on. */
  mode: string | null;
  /** The ping target; 0.0.0.0 means ping detection is off. */
  ping: string | null;
  /** The DNS lookup target; 0.0.0.0 means DNS detection is off. */
  dns: string | null;
  /** The verdict: "up" (online) or "down" (offline). */
  state: string | null;
}

export interface WanSummary extends WanRef {
  /** The port is set as a WAN in WAN Mode (every port listed here is). */
  enabled: boolean;
  /** "up" or "down": the web interface's Link Up / Link Down (t_isup). */
  link: "up" | "down" | null;
  /** Connection type: dhcp, static, pppoe, l2tp or pptp. */
  connection_type: string | null;
  ip: string | null;
  netmask: string | null;
  gateway: string | null;
  dns: string[];
  default_route: boolean;
  default_route_metric: number | null;
  detection: DetectionState | null;
}

export interface WanListResult {
  wans: WanSummary[];
  unavailable: Unavailable[];
}

function detectionFor(name: string, online: JsonRecord[] | undefined): DetectionState | null {
  const d = online?.find((o) => o.interface === name);
  if (!d) return null;
  return { mode: str(d.mode) ?? null, ping: str(d.gateway) ?? null, dns: str(d.dns) ?? null, state: str(d.state) ?? null };
}

function dnsList(r: JsonRecord | undefined): string[] {
  return [str(r?.dns1), str(r?.dns2)].filter((d): d is string => d !== undefined && d !== "0.0.0.0");
}

function linkOf(v: unknown): "up" | "down" | null {
  return v === true || v === "true" || v === 1 || v === "1" ? "up" : v === false || v === "false" || v === 0 || v === "0" ? "down" : null;
}

export async function wanList(client: Er8411Client, only?: WanRef[]): Promise<WanListResult> {
  const unavailable: Unavailable[] = [];
  const wans = only ?? (await listWans(client));
  const status = await readOptional<JsonRecord>(client, "interface", "status2", unavailable);
  const online = await readOptional<unknown>(client, "online", "online", unavailable);
  const routes = await routingTable(client).catch((err) => {
    unavailable.push({ endpoint: "routing?form=system_routetbl", error: (err as Error).message });
    return undefined;
  });
  const ifaces = asList(status?.normal);
  const onlineList = online === undefined ? undefined : asList(online);
  const result = wans.map((w): WanSummary => {
    const s = ifaces.find((i) => i.t_name === w.name);
    const def = routes?.filter((r) => r.interface === w.name && isDefaultRoute(r));
    const metrics = (def ?? []).map((r) => r.metric).filter((m): m is number => m !== null);
    return {
      ...w,
      label: str(s?.t_label) ?? w.label,
      enabled: true,
      link: linkOf(s?.t_isup),
      connection_type: str(s?.t_proto) ?? null,
      ip: str(s?.ipaddr) ?? null,
      netmask: str(s?.netmask) ?? null,
      gateway: str(s?.gateway) ?? null,
      dns: dnsList(s),
      default_route: Boolean(def?.length),
      default_route_metric: metrics.length ? Math.min(...metrics) : null,
      detection: detectionFor(w.name, onlineList),
    };
  });
  return { wans: result, unavailable };
}

export interface WanDetail extends WanSummary {
  /** The WAN's settings from Network > WAN (interface_wan?form=wanconfig), as the router returns them. */
  config: JsonRecord | null;
}

export async function wanDetail(client: Er8411Client, wan: WanRef): Promise<{ wan: WanDetail; unavailable: Unavailable[] }> {
  const { wans, unavailable } = await wanList(client, [wan]);
  const base = wans[0];
  const config = await readOptional<JsonRecord>(client, "interface_wan", "wanconfig", unavailable, { wan_id: wan.id });
  const proto = str(config?.proto) ?? base.connection_type ?? undefined;
  const live = proto ? await readOptional<JsonRecord>(client, "interface_wan", "status", unavailable, { wan_id: wan.id, proto }) : undefined;
  const detail: WanDetail = { ...base, config: isRecord(config) ? config : null };
  // The settings were just read: their Host Name is the freshest alias, and refreshes the cache.
  if (isRecord(config)) detail.alias = rememberAlias(client, wan.name, config);
  if (isRecord(live)) {
    detail.link = linkOf(live.t_isup) ?? detail.link;
    detail.connection_type = proto ?? detail.connection_type;
    detail.ip = str(live.ipaddr) ?? (detail.link === "down" ? null : detail.ip);
    detail.netmask = str(live.netmask) ?? (detail.link === "down" ? null : detail.netmask);
    detail.gateway = str(live.gateway) ?? (detail.link === "down" ? null : detail.gateway);
    const d = dnsList(live);
    if (d.length || detail.link === "down") detail.dns = d;
  }
  return { wan: detail, unavailable };
}

/** Reads one WAN's connection state (t_isup) the way the WAN page polls it. */
export async function wanLink(client: Er8411Client, wan: WanRef, proto: string): Promise<"up" | "down" | null> {
  const live = await client.call("interface_wan", "status", "get", { wan_id: wan.id, proto });
  return isRecord(live) ? linkOf(live.t_isup) : null;
}

export interface ActiveRoutes {
  default_routes: Route[];
  /** The lowest metric among the default routes. */
  lowest_metric: number | null;
  /** The WANs whose default route has the lowest metric. */
  preferred: string[];
  /** The alias of each of `preferred`, in the same order (null for none). */
  preferred_aliases: (string | null)[];
  /** More than one default route shares the lowest metric. */
  equal_metric: boolean;
}

export async function activeRoutes(client: Er8411Client): Promise<ActiveRoutes> {
  return summarizeDefaultRoutes(await routingTable(client));
}

/** The default routes of a routing table, and which WANs hold the lowest metric. Pure. */
export function summarizeDefaultRoutes(table: Route[]): ActiveRoutes {
  const def = table.filter(isDefaultRoute);
  const metrics = def.map((r) => r.metric ?? Number.POSITIVE_INFINITY);
  const lowest = def.length ? Math.min(...metrics) : null;
  const best = def.filter((r) => (r.metric ?? Number.POSITIVE_INFINITY) === lowest);
  const preferred = [...new Set(best.map((r) => r.interface))];
  return {
    default_routes: def,
    lowest_metric: lowest === null || !Number.isFinite(lowest) ? null : lowest,
    preferred,
    preferred_aliases: preferred.map((n) => def.find((r) => r.interface === n)?.alias ?? null),
    equal_metric: best.length > 1,
  };
}

/** Connection types whose WAN page shows Connect and Disconnect buttons (interface_wan_standalone.html). */
export const CONNECTABLE_TYPES = ["dhcp", "pppoe", "l2tp", "pptp", "bigpond"];

/** Seconds the WAN page waits for a connection to come up after Connect, per connection type. */
export function connectWaitSeconds(proto: string): number {
  if (proto === "dhcp") return 15;
  if (proto === "l2tp") return 45;
  return 30;
}
