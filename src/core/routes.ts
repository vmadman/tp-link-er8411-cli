// Static routes and policy routes (Transmission > Routing), from static_routing.html and
// policy_routing.html. The system routing table is read in src/core/wan.ts (routingTable).
//   routing?form=static_routing   [{name, target, netmask, gateway, interface, metric, note, enable, key?}]
//       interface: any interface in interface?form=status (LAN1, WAN1, VPN tunnels); metric 0 to 15;
//       target is stored as the network address (target AND netmask), as the page computes it.
//   policy_route?form=policy_route  [{name, service_type, src_ipgroup, dst_ipgroup, interfaces[],
//       timeobj, mode, comment, state, index}]
//       interfaces: WANs (and VPN tunnels) from interface?form=status, LAN excluded;
//       mode: "Priority" (the rule applies while any of its WANs is online) or "Only" (always applies);
//       index: the rule's ID; a smaller ID takes effect first.
//   service?form=service, ipgroup?form=ipgroup_list, time_mngt?form=timeobj_list: the names the
//       service, address and schedule fields take.
// The pages send `note` and `comment` through JavaScript's escape() (js/su/widget/form/form.js).
import { UsageError } from "./errors.ts";
import { asList, type JsonRecord } from "./changes.ts";
import { networkOf, parseIp, parseMask } from "./net.ts";
import { readRequired, str, strList } from "./reads.ts";
import { choicesText, findInterface, wanAliases, withAliases, type InterfaceRef, type Notify } from "./wan.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

/** JavaScript's escape(), which the web forms apply to note and comment fields. */
export function jsEscape(s: string): string {
  return (globalThis as unknown as { escape: (s: string) => string }).escape(s);
}

export function jsUnescape(s: string): string {
  try {
    return (globalThis as unknown as { unescape: (s: string) => string }).unescape(s);
  } catch {
    return s;
  }
}

/** Interfaces the routing pages offer (interface?form=status, normal and VPN), WANs with their aliases. */
export async function routeInterfaces(client: Er8411Client): Promise<InterfaceRef[]> {
  const s = await readRequired<JsonRecord>(client, "interface", "status");
  return withAliases(client, [...asList(s.normal), ...asList(s.vpn)].map((i) => ({ name: String(i.t_name), label: str(i.t_label) ?? String(i.t_name) })));
}

/** Resolves an interface given by name (WAN1, wan1, LAN1), label or WAN alias; a bare number means WAN<n>. */
export function resolveInterface(input: string, ifaces: InterfaceRef[], notify?: Notify): InterfaceRef {
  const hit = findInterface(input, ifaces, notify);
  if (!hit) throw new UsageError(`"${input}" is not an interface the routing pages offer; they are: ${choicesText(ifaces)}`);
  return hit;
}

export interface StaticRoute {
  /** 1-based position, as the web interface numbers the entries. */
  id: number;
  name: string;
  dest: string;
  mask: string;
  gateway: string;
  interface: string;
  /** The interface's alias when it is a WAN with one; null otherwise. */
  alias: string | null;
  metric: string;
  note: string;
  enabled: boolean;
  raw: JsonRecord;
}

export async function staticRoutes(client: Er8411Client): Promise<StaticRoute[]> {
  const rows = asList(await readRequired(client, "routing", "static_routing"));
  const aliases = await wanAliases(client, rows.map((r) => String(r.interface ?? "")));
  return rows.map((r, i) => ({
    id: i + 1,
    name: String(r.name ?? ""),
    dest: String(r.target ?? ""),
    mask: String(r.netmask ?? ""),
    gateway: String(r.gateway ?? ""),
    interface: String(r.interface ?? ""),
    alias: aliases.get(String(r.interface ?? "")) ?? null,
    metric: String(r.metric ?? ""),
    note: jsUnescape(String(r.note ?? "")).trim(),
    enabled: r.enable === "on",
    raw: r,
  }));
}

export interface StaticRouteInput {
  name: string;
  dest: string;
  mask?: string;
  gateway: string;
  interface: string;
  metric?: string;
  note?: string;
  disabled?: boolean;
}

/** Builds a static route entry as the page's editor sends it. Accepts --dest as 10.0.0.0/8. */
export function buildStaticRoute(o: StaticRouteInput, ifaces: InterfaceRef[], existing: StaticRoute[], notify?: Notify): JsonRecord {
  if (!o.name || o.name.length > 32) throw new UsageError("--name is required, at most 32 characters");
  if (existing.some((r) => r.name === o.name)) throw new UsageError(`a static route named "${o.name}" exists already`);
  let [dest, prefix] = o.dest.split("/");
  if (prefix !== undefined && o.mask !== undefined) throw new UsageError("give the mask either as --dest a.b.c.d/nn or as --mask, not both");
  const mask = parseMask(prefix ?? o.mask ?? "", prefix !== undefined ? "--dest prefix" : "--mask");
  dest = networkOf(parseIp(dest, "--dest"), mask);
  const metric = o.metric ?? "0";
  if (!/^\d+$/.test(metric) || Number(metric) > 15) throw new UsageError(`--metric is 0 to 15; got "${metric}"`);
  const note = o.note ?? "";
  if (note.length > 32) throw new UsageError("--note is at most 32 characters");
  return {
    name: o.name,
    target: dest,
    netmask: mask,
    gateway: parseIp(o.gateway, "--gateway"),
    interface: resolveInterface(o.interface, ifaces, notify).name,
    metric,
    note: jsEscape(note || " "),
    enable: o.disabled ? "off" : "on",
  };
}

export interface PolicyRoute {
  id: number;
  name: string;
  service: string;
  src: string;
  dst: string;
  wans: string[];
  /** The alias of each of `wans`, in the same order (null for none). */
  wan_aliases: (string | null)[];
  schedule: string;
  mode: string;
  comment: string;
  enabled: boolean;
  rule_id: string;
  raw: JsonRecord;
}

export async function policyRoutes(client: Er8411Client): Promise<PolicyRoute[]> {
  const rows = asList(await readRequired(client, "policy_route", "policy_route"));
  const aliases = await wanAliases(client, rows.flatMap((r) => strList(r.interfaces)));
  return rows.map((r, i) => ({
    id: i + 1,
    name: String(r.name ?? ""),
    service: String(r.service_type ?? ""),
    src: String(r.src_ipgroup ?? ""),
    dst: String(r.dst_ipgroup ?? ""),
    wans: strList(r.interfaces),
    wan_aliases: strList(r.interfaces).map((w) => aliases.get(w) ?? null),
    schedule: String(r.timeobj ?? ""),
    mode: String(r.mode ?? ""),
    comment: jsUnescape(String(r.comment ?? "")),
    enabled: r.state === "on",
    rule_id: String(r.index ?? ""),
    raw: r,
  }));
}

function pickName(input: string, names: string[], what: string): string {
  const hit = names.find((n) => n === input) ?? names.find((n) => n.toLowerCase() === input.toLowerCase());
  if (!hit) throw new UsageError(`no ${what} named "${input}"; the router has: ${names.join(", ")}`);
  return hit;
}

export interface PolicyRouteInput {
  name: string;
  wans: string[];
  service?: string;
  src?: string;
  dst?: string;
  schedule?: string;
  mode?: string;
  comment?: string;
  ruleId?: string;
  disabled?: boolean;
}

export async function policyChoices(client: Er8411Client): Promise<{ services: string[]; groups: string[]; schedules: string[] }> {
  const services = asList(await readRequired(client, "service", "service")).map((s) => String(s.name));
  const groups = asList(await readRequired(client, "ipgroup", "ipgroup_list")).map((g) => String(g.name));
  const schedules = asList(await readRequired(client, "time_mngt", "timeobj_list")).map((t) => String(t.entry_name));
  return { services, groups, schedules };
}

export function parsePolicyMode(text: string): string {
  const t = text.toLowerCase();
  if (t === "priority") return "Priority";
  if (t === "only") return "Only";
  throw new UsageError(`--mode is priority or only; got "${text}"`);
}

/** Builds a policy route entry as the page's editor sends it. */
export function buildPolicyRoute(
  o: PolicyRouteInput,
  wanIfaces: InterfaceRef[],
  choices: { services: string[]; groups: string[]; schedules: string[] },
  existing: PolicyRoute[],
  notify?: Notify,
): JsonRecord {
  if (!o.name) throw new UsageError("--name is required");
  if (existing.some((r) => r.name === o.name)) throw new UsageError(`a policy route named "${o.name}" exists already`);
  const wans = [...new Set(o.wans.flatMap((w) => w.split(",")).map((w) => w.trim()).filter(Boolean).map((w) => resolveInterface(w, wanIfaces, notify).name))];
  if (!wans.length) throw new UsageError("--wan needs at least one WAN");
  const comment = o.comment ?? "";
  if (comment.length > 50) throw new UsageError("--comment is at most 50 characters");
  if (o.ruleId !== undefined && !/^\d+$/.test(o.ruleId)) throw new UsageError(`--id is a whole number; got "${o.ruleId}"`);
  const dstGroups = choices.groups.filter((g) => g !== "IPGROUP_LAN");
  return {
    name: o.name,
    service_type: pickName(o.service ?? "ALL", choices.services, "service type"),
    src_ipgroup: pickName(o.src ?? "IPGROUP_ANY", choices.groups, "IP group"),
    dst_ipgroup: pickName(o.dst ?? "IPGROUP_ANY", dstGroups, "IP group (IPGROUP_LAN is not offered as a destination)"),
    interfaces: wans.length === 1 ? wans[0] : wans,
    timeobj: pickName(o.schedule ?? "Any", choices.schedules, "schedule"),
    mode: parsePolicyMode(o.mode ?? "priority"),
    comment: jsEscape(comment),
    state: o.disabled ? "off" : "on",
    index: o.ruleId ?? "",
  };
}

/** Finds an entry by its number (as listed) or its name. */
export function findEntry<T extends { id: number; name: string }>(text: string, list: T[], what: string): T {
  const n = Number(text);
  const hit = (Number.isInteger(n) ? list.find((r) => r.id === n) : undefined) ?? list.find((r) => r.name === text);
  if (!hit) throw new UsageError(`no ${what} "${text}"; give its number or name from the list (${list.length} entries)`);
  return hit;
}
