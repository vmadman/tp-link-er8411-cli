// Load balancing and Link Backup (Transmission > Load Balancing), from balance_basic.html and
// line_backup.html. Endpoints:
//   balance?form=balance_global  {global_state: on|off}             "Enable Load Balancing", the master switch
//   balance?form=balance_basic   {special_state, balance_state, use_iface}
//       special_state  on|off  "Enable Application Optimized Routing"
//       balance_state  on|off  "Enable Bandwidth Based Balance Routing on port(s)"
//       use_iface      the WANs that bandwidth-based balance routing uses (absent while balance_state is off)
//   balance?form=interface       [{interface, t_label, balance}]       WANs the pages offer (balance "1")
//   balance?form=line_backup     [{master_iface[], slave_iface, mode, timeobj, state, ...}]   Link Backup rules
//   time_mngt?form=timeobj_list  [{entry_name}]                          schedules ("Any" = always)
// Link Backup needs load balancing enabled (TP-Link: "Enable Load Balancing must be checked if you
// want to configure link backup", https://support.omadanetworks.com/co/document/12979/).
import { UsageError } from "./errors.ts";
import { asList, isRecord, type JsonRecord } from "./changes.ts";
import { readOptional, readRequired, str, strList, type Unavailable } from "./reads.ts";
import { resolveWans, wanAliases, wanTextOf, withAliases, type Notify, type WanRef } from "./wan.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

/** Link Backup modes, with the web interface's own words for each (locale/en_US/lan.js, help.js). */
export const BACKUP_MODES: Record<string, { label: string; meaning: string }> = {
  timer: {
    label: "Timing",
    meaning: "traffic moves from the primary to the backup WAN during the schedule (--schedule), and back after it; not a failover mode",
  },
  fault_one: {
    label: "Failover: backup when any primary WAN fails",
    meaning: "the backup WAN takes over when any one primary WAN is detected offline",
  },
  fault_all: {
    label: "Failover: backup when all primary WANs fail",
    meaning: "the backup WAN takes over only when every primary WAN is detected offline",
  },
};

const MODE_ALIASES: Record<string, string> = {
  timer: "timer",
  timing: "timer",
  time: "timer",
  schedule: "timer",
  faultone: "fault_one",
  one: "fault_one",
  any: "fault_one",
  failoverany: "fault_one",
  faultall: "fault_all",
  all: "fault_all",
  failoverall: "fault_all",
};

/** Accepts timer/timing, fault_one/fault-one/any, fault_all/fault-all/all; returns the API value. */
export function parseBackupMode(text: string): string {
  const m = MODE_ALIASES[text.toLowerCase().replace(/[\s_-]+/g, "")];
  if (!m) throw new UsageError(`unknown Link Backup mode "${text}"; use timer, fault_one or fault_all`);
  return m;
}

export function parseOnOff(text: string, flag: string): "on" | "off" {
  const t = text.toLowerCase();
  if (["on", "enable", "enabled", "true", "yes", "1"].includes(t)) return "on";
  if (["off", "disable", "disabled", "false", "no", "0"].includes(t)) return "off";
  throw new UsageError(`${flag} takes on or off; got "${text}"`);
}

export interface BackupRule {
  /** 1-based position, as the web interface numbers the rules. */
  id: number;
  primary: string[];
  /** The alias of each primary WAN, in the same order (null for none). */
  primary_aliases: (string | null)[];
  backup: string | null;
  backup_alias: string | null;
  mode: string | null;
  mode_label: string | null;
  schedule: string | null;
  state: "on" | "off" | null;
  raw: JsonRecord;
}

export interface BalanceState {
  load_balancing: "on" | "off" | null;
  bandwidth_balance: "on" | "off" | null;
  members: string[];
  /** The alias of each member, in the same order (null for none). */
  member_aliases: (string | null)[];
  application_optimized_routing: "on" | "off" | null;
  /** WANs the Load Balancing pages offer. */
  available: { wan: string; label: string; alias: string | null }[];
  backup_rules: BackupRule[];
  unavailable: Unavailable[];
}

function onOff(v: unknown): "on" | "off" | null {
  return v === "on" ? "on" : v === "off" ? "off" : null;
}

type Aliases = Map<string, string | null>;
const aliasIn = (aliases: Aliases, name: string | null) => (name ? (aliases.get(name) ?? null) : null);

/** A Link Backup rule from the router's entry; `aliases` names its WANs (wanAliases()). */
export function toBackupRule(r: JsonRecord, position: number, aliases: Aliases = new Map()): BackupRule {
  const mode = str(r.mode) ?? null;
  const schedule = str(r.timeobj);
  const primary = strList(r.master_iface);
  const backup = str(r.slave_iface) ?? null;
  return {
    id: position + 1,
    primary,
    primary_aliases: primary.map((n) => aliasIn(aliases, n)),
    backup,
    backup_alias: aliasIn(aliases, backup),
    mode,
    mode_label: mode ? (BACKUP_MODES[mode]?.label ?? mode) : null,
    schedule: schedule === undefined || schedule === "--" ? null : schedule,
    state: onOff(r.state),
    raw: r,
  };
}

const ruleWans = (rows: JsonRecord[]) => rows.flatMap((r) => [...strList(r.master_iface), ...strList(r.slave_iface)]);

export async function backupRules(client: Er8411Client): Promise<BackupRule[]> {
  const rows = asList(await readRequired(client, "balance", "line_backup"));
  const aliases = await wanAliases(client, ruleWans(rows));
  return rows.map((r, i) => toBackupRule(r, i, aliases));
}

export async function balanceState(client: Er8411Client): Promise<BalanceState> {
  const unavailable: Unavailable[] = [];
  const global = await readOptional<JsonRecord>(client, "balance", "balance_global", unavailable);
  const basic = await readOptional<JsonRecord>(client, "balance", "balance_basic", unavailable);
  const ifaces = await readOptional<unknown>(client, "balance", "interface", unavailable);
  const rules = await readOptional<unknown>(client, "balance", "line_backup", unavailable);
  const ruleRows = rules === undefined ? [] : asList(rules);
  const members = strList(basic?.use_iface);
  const offered = asList(ifaces).filter((i) => String(i.balance) === "1");
  const aliases = await wanAliases(client, [...members, ...offered.map((i) => String(i.interface)), ...ruleWans(ruleRows)]);
  return {
    load_balancing: onOff(global?.global_state),
    bandwidth_balance: onOff(basic?.balance_state),
    members,
    member_aliases: members.map((m) => aliasIn(aliases, m)),
    application_optimized_routing: onOff(basic?.special_state),
    available: offered.map((i) => ({ wan: String(i.interface), label: str(i.t_label) ?? String(i.interface), alias: aliasIn(aliases, String(i.interface)) })),
    backup_rules: ruleRows.map((r, i) => toBackupRule(r, i, aliases)),
    unavailable,
  };
}

/** The WANs the Load Balancing pages offer, as WanRefs (balance?form=interface, balance "1"). */
export async function balanceWans(client: Er8411Client): Promise<WanRef[]> {
  const offered = asList(await readRequired(client, "balance", "interface"))
    .filter((i) => String(i.balance) === "1")
    .map((i) => ({ name: String(i.interface), id: String(i.interface).replace(/^WAN/, ""), label: str(i.t_label) ?? String(i.interface) }));
  return withAliases(client, offered);
}

export async function schedules(client: Er8411Client): Promise<string[]> {
  return asList(await readRequired(client, "time_mngt", "timeobj_list")).map((t) => String(t.entry_name));
}

export function resolveSchedule(input: string, names: string[]): string {
  const hit = names.find((n) => n === input) ?? names.find((n) => n.toLowerCase() === input.toLowerCase());
  if (!hit) throw new UsageError(`no schedule (time range) named "${input}"; the router has: ${names.join(", ")}`);
  return hit;
}

export interface BackupRuleInput {
  primary?: string[];
  backup?: string;
  mode?: string;
  schedule?: string;
  state?: "on" | "off";
}

/**
 * Builds the Link Backup editor's fields (`new`) from the current rule (or none, for add) and the
 * requested changes, checking them the way line_backup.html does: a WAN may belong to one rule
 * only, and the backup WAN may not also be a primary.
 */
export function buildBackupRule(
  input: BackupRuleInput,
  current: BackupRule | undefined,
  others: BackupRule[],
  wans: WanRef[],
  scheduleNames: string[],
  notify?: Notify,
): JsonRecord {
  const primary = input.primary ? resolveWans(input.primary, wans, notify).map((w) => w.name) : (current?.primary ?? []);
  const backup = input.backup !== undefined ? resolveWans([input.backup], wans, notify)[0]?.name : (current?.backup ?? undefined);
  const mode = input.mode !== undefined ? parseBackupMode(input.mode) : (current?.mode ?? "fault_all");
  const state = input.state ?? current?.state ?? "on";
  if (!primary.length) throw new UsageError("a Link Backup rule needs at least one primary WAN (--primary)");
  if (!backup) throw new UsageError("a Link Backup rule needs a backup WAN (--backup)");
  if (primary.includes(backup)) throw new UsageError(`${wanTextOf(backup, wans)} cannot be both a primary and the backup WAN`);
  for (const o of others) {
    const used = [...o.primary, ...(o.backup ? [o.backup] : [])];
    const clash = [...primary, backup].filter((w) => used.includes(w));
    if (clash.length) throw new UsageError(`${clash.map((w) => wanTextOf(w, wans)).join(", ")} already belongs to Link Backup rule ${o.id}; a WAN can be in one rule only`);
  }
  const entry: JsonRecord = { master_iface: primary.length === 1 ? primary[0] : primary, slave_iface: backup, mode };
  // The page disables the schedule field in the failover modes, so the form does not send it.
  if (mode === "timer") {
    const wanted = input.schedule ?? (current?.schedule && current.schedule !== "--" ? current.schedule : "Any");
    entry.timeobj = resolveSchedule(wanted, scheduleNames);
  } else if (input.schedule !== undefined) {
    throw new UsageError(`--schedule applies only to the timer mode; mode ${mode} ignores it`);
  }
  entry.state = state;
  return entry;
}

/** The store fields of line_backup.html: they make up `old` when a rule is edited. */
export const BACKUP_STORE_FIELDS = ["master_iface", "slave_iface", "mode", "timeobj", "state", "t_master_label", "t_slave_label"];

export function maxBackupRules(others: unknown): number | undefined {
  return isRecord(others) && typeof others.max_rules === "number" ? others.max_rules : undefined;
}
