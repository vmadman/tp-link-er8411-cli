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
// A WAN's canonical name is "WAN<index>", as in t_name and the `interface` fields; its label is
// the port name the web interface shows ("SFP+ WAN1", "WAN/LAN4").
import { UsageError } from "./errors.ts";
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
}

/** Interface names other than WANs that commands accept (static routes take LAN and VPN interfaces too). */
export interface InterfaceRef {
  name: string;
  label: string;
}

/** The ports set as WAN in Network > WAN > WAN Mode, in port order. */
export async function listWans(client: Er8411Client): Promise<WanRef[]> {
  const unavailable: Unavailable[] = [];
  const mode = await readOptional<JsonRecord>(client, "interface_wan", "wanmode", unavailable);
  if (isRecord(mode) && Array.isArray(mode.wan_numbers)) {
    const names = asList(mode.wan_names);
    return mode.wan_numbers.map(String).map((id) => {
      const n = names.find((w) => String(w.index) === id);
      return { name: `WAN${id}`, id, label: str(n?.name) ?? `WAN${id}` };
    });
  }
  // Without wanmode, fall back to the interfaces whose name is WAN<n>.
  const status = await readRequired<JsonRecord>(client, "interface", "status2");
  return asList(status.normal)
    .filter((i) => /^WAN\d+$/.test(String(i.t_name)))
    .map((i) => ({ name: String(i.t_name), id: String(i.t_name).slice(3), label: str(i.t_label) ?? String(i.t_name) }));
}

function squash(s: string): string {
  return s.toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * Resolves a WAN given as "wan1", "WAN1", "1" or its label ("SFP+ WAN1", case and spaces ignored).
 * Throws a usage error listing the WANs when nothing matches.
 */
export function resolveWan(input: string, wans: WanRef[]): WanRef {
  const q = squash(input);
  const hit =
    wans.find((w) => squash(w.name) === q) ??
    wans.find((w) => w.id === q) ??
    wans.find((w) => squash(w.label) === q);
  if (hit) return hit;
  const choices = wans.map((w) => `${w.name} (${w.label})`).join(", ");
  throw new UsageError(`"${input}" is not a WAN port on this router; the WANs are: ${choices || "none"}`, { wans });
}

export function resolveWans(inputs: string[], wans: WanRef[]): WanRef[] {
  const out: WanRef[] = [];
  for (const i of inputs.flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean)) {
    const w = resolveWan(i, wans);
    if (!out.some((o) => o.name === w.name)) out.push(w);
  }
  return out;
}

/** Labels for interface names (WAN1 -> "SFP+ WAN1"), for showing lists that hold names. */
export function labelOf(name: string, wans: WanRef[]): string {
  return wans.find((w) => w.name === name)?.label ?? name;
}

export interface Route {
  dest: string;
  mask: string;
  gateway: string;
  interface: string;
  label: string;
  metric: number | null;
}

export function isDefaultRoute(r: Route): boolean {
  return r.dest === "0.0.0.0" && r.mask === "0.0.0.0";
}

export async function routingTable(client: Er8411Client): Promise<Route[]> {
  const rows = asList(await readRequired(client, "routing", "system_routetbl"));
  return rows.map((r) => ({
    dest: String(r.dest ?? ""),
    mask: String(r.mask ?? ""),
    gateway: String(r.gateway ?? ""),
    interface: String(r.interface ?? ""),
    label: str(r.t_label) ?? String(r.interface ?? ""),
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
  return {
    default_routes: def,
    lowest_metric: lowest === null || !Number.isFinite(lowest) ? null : lowest,
    preferred: [...new Set(best.map((r) => r.interface))],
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
