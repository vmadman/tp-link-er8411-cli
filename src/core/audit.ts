// `audit`: checks the multi-WAN setup against what strict primary/backup failover needs, and says
// which commands of this CLI would fix each finding. Nothing is changed.
//
// The rules come from the project's research report "Tuning the ER8411 for fast, clean failover"
// (sections "Configuration that makes the primary carry everything", "Known bugs, and which
// firmware fixes them" and "What the CLI should expose"); each rule cites the report's source.
//
// readAuditInput() does the reads (all `get`, through the existing core modules); auditFindings()
// is pure, so the rules can be tested on recorded inputs.
import { balanceState, type BackupRule, type BalanceState } from "./balance.ts";
import { detections, type Detection } from "./detect.ts";
import { toCliError } from "./errors.ts";
import { checkFirmware, readFirmware, type FirmwareCheck } from "./firmware.ts";
import { ipToInt } from "./net.ts";
import type { Unavailable } from "./reads.ts";
import { policyRoutes, type PolicyRoute } from "./routes.ts";
import { CONNECTABLE_TYPES, listWans, resolveWan, routingTable, summarizeDefaultRoutes, wanList, wanText, wanTextOf, type ActiveRoutes, type Notify, type WanRef, type WanSummary } from "./wan.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

/** The command name used in fix suggestions. */
export const CLI = "rcli";

/** Public detection targets the report gives as its example ("for example 8.8.8.8 and 1.1.1.1"). */
export const RECOMMENDED_TARGETS = { ping: "8.8.8.8", dns: "1.1.1.1" };

export type Severity = "problem" | "warning" | "info";

export interface Finding {
  /** Stable kebab-case identifier; several findings share an id when it applies to several WANs. */
  id: string;
  severity: Severity;
  title: string;
  /** The WAN the finding is about, when it is about one. */
  wan?: string;
  /** That WAN's alias (null for none); present when `wan` is. */
  alias?: string | null;
  /** The values read that triggered the finding. */
  evidence: Record<string, unknown>;
  why: string;
  /** Commands of this CLI that would fix it, in order. Empty when the fix is outside the router. */
  fix: string[];
  fix_note?: string;
}

export interface PrimaryChoice {
  wan: string;
  label: string;
  alias: string | null;
  /** "option": --primary; "link_backup": the first Link Backup rule's first primary; "default": WAN1 (or the first WAN). */
  source: "option" | "link_backup" | "default";
}

export interface AuditInput {
  wans: WanSummary[];
  balance: BalanceState;
  detections: Detection[] | null;
  routes: ActiveRoutes | null;
  firmware: FirmwareCheck | null;
  policies: PolicyRoute[] | null;
  primary: PrimaryChoice;
  unavailable: Unavailable[];
}

export interface AuditResult {
  primary: PrimaryChoice;
  /** Every WAN with its label and alias, for reading the WAN names in titles and evidence. */
  wans: { wan: string; label: string; alias: string | null }[];
  findings: Finding[];
  counts: Record<Severity, number>;
  unavailable: Unavailable[];
}

/** Picks the primary WAN: --primary, else the first Link Backup rule's first primary, else WAN1. */
export function resolvePrimary(option: string | undefined, wans: WanRef[], rules: BackupRule[], notify?: Notify): PrimaryChoice {
  if (option !== undefined) {
    const w = resolveWan(option, wans, notify);
    return { wan: w.name, label: w.label, alias: w.alias, source: "option" };
  }
  const first = rules[0]?.primary[0];
  const fromRule = first ? wans.find((w) => w.name === first) : undefined;
  if (fromRule) return { wan: fromRule.name, label: fromRule.label, alias: fromRule.alias, source: "link_backup" };
  const w = wans.find((x) => x.name === "WAN1") ?? wans[0];
  return { wan: w?.name ?? "WAN1", label: w?.label ?? "WAN1", alias: w?.alias ?? null, source: "default" };
}

export function describePrimary(p: PrimaryChoice): string {
  const how = p.source === "option" ? "given with --primary" : p.source === "link_backup" ? "the first Link Backup rule's primary" : "WAN1, as no Link Backup rule names one";
  return `${wanText({ name: p.wan, label: p.label, alias: p.alias })}, ${how}`;
}

/** Where an IPv4 address lives: RFC 1918 private, RFC 6598 shared (carrier-grade NAT), or public. */
export function addressScope(ip: string | null | undefined): "private" | "shared" | "public" | "unknown" {
  const n = ip ? ipToInt(ip) : undefined;
  if (n === undefined) return "unknown";
  const inNet = (base: string, bits: number) => {
    const b = ipToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  };
  if (inNet("10.0.0.0", 8) || inNet("172.16.0.0", 12) || inNet("192.168.0.0", 16)) return "private";
  if (inNet("100.64.0.0", 10)) return "shared";
  if (inNet("0.0.0.0", 8) || inNet("127.0.0.0", 8) || inNet("169.254.0.0", 16) || inNet("224.0.0.0", 3)) return "unknown";
  return "public";
}

const isOff = (t: string | null | undefined) => !t || t === "0.0.0.0";
const isFailoverRule = (r: BackupRule) => r.state === "on" && (r.mode === "fault_one" || r.mode === "fault_all");

function online(w: WanSummary | undefined, d: Detection | undefined): "online" | "offline" | null {
  const s = d?.state ?? w?.detection?.state ?? null;
  return s === "up" ? "online" : s === "down" ? "offline" : null;
}

function detectFix(wan: string): string {
  return `${CLI} detect set ${wan} --mode manual --ping ${RECOMMENDED_TARGETS.ping} --dns ${RECOMMENDED_TARGETS.dns}`;
}

/** Applies every rule. Pure: no router call. */
export function auditFindings(input: AuditInput): Finding[] {
  const out: Finding[] = [];
  const { wans, balance } = input;
  const p = input.primary.wan;
  const wan = (name: string) => wans.find((w) => w.name === name);
  const det = (name: string) => input.detections?.find((d) => d.wan === name);
  const rules = balance.backup_rules;
  const failover = rules.filter(isFailoverRule);
  const inFailover = new Set(failover.flatMap((r) => [...r.primary, ...(r.backup ? [r.backup] : [])]));
  const primaryRule = failover.find((r) => r.primary.includes(p));
  const backupsOfPrimary = primaryRule?.backup ? [primaryRule.backup] : [];
  const isUp = (w: WanSummary | undefined) => w?.link === "up";
  const linkBackupInEffect = balance.load_balancing === "on" && failover.length > 0;
  const pw = wan(p);
  /** A WAN as titles name it: "WAN5 (LTE)". */
  const named = (name: string) => wanTextOf(name, wans);
  const namedList = (names: string[]) => names.map(named).join(", ");

  // Link Backup needs load balancing: "Enable Load Balancing must be checked if you want to configure
  // link backup" (https://support.omadanetworks.com/co/document/12979/); Online Detection "cannot take
  // effect if Load Balance is disabled" (https://community.tp-link.com/en/business/forum/topic/860786).
  if (balance.load_balancing === "off" && rules.some((r) => r.state === "on")) {
    out.push({
      id: "load-balancing-off",
      severity: "problem",
      title: "Load balancing is off while a Link Backup rule is on, so Link Backup and Online Detection do not take effect",
      evidence: { load_balancing: balance.load_balancing, link_backup_rules_on: rules.filter((r) => r.state === "on").map((r) => r.id) },
      why: "TP-Link: \"Enable Load Balancing must be checked if you want to configure link backup\", and Online Detection \"cannot take effect if Load Balance is disabled\". Every WAN with a default route can then carry traffic.",
      fix: [`${CLI} balance enable`],
    });
  }

  // Failover mode is what keeps the primary carrying all traffic (same guide, document 12979).
  if (!failover.length) {
    const candidate = wans.find((w) => w.name !== p && isUp(w)) ?? wans.find((w) => w.name !== p);
    out.push({
      id: "no-failover-rule",
      severity: "problem",
      title: "No Link Backup rule in a failover mode is on, so nothing makes the primary carry all traffic",
      evidence: { rules: rules.map((r) => ({ id: r.id, primary: r.primary, backup: r.backup, mode: r.mode, state: r.state })) },
      why: "Link Backup in Failover mode keeps the primary carrying all traffic while it is online and moves sessions to the backup when it is detected offline (https://support.omadanetworks.com/co/document/12979/).",
      fix: [
        ...(balance.load_balancing === "off" ? [`${CLI} balance enable`] : []),
        `${CLI} balance backup add --primary ${p} --backup ${candidate?.name ?? "<backup wan>"} --mode fault_all`,
      ],
    });
  } else if (!primaryRule) {
    const asBackup = failover.find((r) => r.backup === p);
    out.push({
      id: "primary-not-in-link-backup",
      severity: "problem",
      title: `${named(p)} is not the primary of any Link Backup rule${asBackup ? ` (it is rule ${asBackup.id}'s backup)` : ""}`,
      wan: p,
      evidence: { primary: p, rules: failover.map((r) => ({ id: r.id, primary: r.primary, backup: r.backup })) },
      why: "Only the primary WANs of a failover rule carry traffic while they are online (https://support.omadanetworks.com/co/document/12979/).",
      fix: [`${CLI} balance backup edit ${(asBackup ?? failover[0]).id} --primary ${p} --backup ${asBackup ? asBackup.primary[0] : (failover[0].backup ?? "<backup wan>")}`],
    });
  }

  for (const r of rules) {
    if (r.state === "off") {
      out.push({
        id: "link-backup-rule-off",
        severity: "warning",
        title: `Link Backup rule ${r.id} is turned off`,
        evidence: { rule: r.id, primary: r.primary, backup: r.backup, mode: r.mode, state: r.state },
        why: "A rule that is off moves no traffic on failure.",
        fix: [`${CLI} balance backup edit ${r.id} --state on`],
      });
    } else if (r.mode === "timer") {
      // Timing "is not a failover mode": "if an online WAN fails, an offline WAN remains offline" (document 12979).
      out.push({
        id: "link-backup-timer-mode",
        severity: "warning",
        title: `Link Backup rule ${r.id} is in Timing mode, which does not fail over`,
        evidence: { rule: r.id, mode: r.mode, schedule: r.schedule },
        why: "In Timing mode, \"if an online WAN fails, an offline WAN remains offline\" (https://support.omadanetworks.com/co/document/12979/).",
        fix: [`${CLI} balance backup edit ${r.id} --mode fault_all`],
      });
    }
  }

  if (primaryRule) {
    if (primaryRule.primary.length > 1) {
      out.push({
        id: "several-primaries",
        severity: "warning",
        title: `Link Backup rule ${primaryRule.id} has several primary WANs (${namedList(primaryRule.primary)}), so they share traffic`,
        evidence: { rule: primaryRule.id, primary: primaryRule.primary, mode: primaryRule.mode },
        why: "Every primary WAN of a failover rule carries traffic while online; for one preferred WAN, it must be the only primary (https://support.omadanetworks.com/co/document/12979/).",
        fix: [`${CLI} balance backup edit ${primaryRule.id} --primary ${p}`],
        fix_note: "The WANs taken out of the rule then belong to no rule; see the wan-outside-link-backup finding for where to put them.",
      });
    }
    // Report: "For one primary, either works; 'all' is the safer choice if you add a second primary later."
    if (primaryRule.mode === "fault_one") {
      out.push({
        id: "link-backup-mode",
        severity: primaryRule.primary.length > 1 ? "warning" : "info",
        title: `Link Backup rule ${primaryRule.id} uses "backup when any primary WAN fails" (fault_one)`,
        evidence: { rule: primaryRule.id, mode: primaryRule.mode, primary: primaryRule.primary },
        why:
          primaryRule.primary.length > 1
            ? "With several primaries, fault_one moves traffic to the backup as soon as any one primary fails, although another primary is still online (https://support.omadanetworks.com/co/document/12979/)."
            : "With one primary both failover modes behave the same; fault_all stays correct if a second primary is added later (project research report, from https://support.omadanetworks.com/co/document/12979/).",
        fix: [`${CLI} balance backup edit ${primaryRule.id} --mode fault_all`],
      });
    }
  }

  // The primary's current state: failover is in progress or the primary cannot carry traffic.
  const pOnline = online(pw, det(p));
  if (pw && (pw.link === "down" || pOnline === "offline")) {
    out.push({
      id: "primary-down",
      severity: "problem",
      title: `The primary ${named(p)} is ${pw.link === "down" ? "link down" : "detected offline"}`,
      wan: p,
      evidence: { link: pw.link, online_detection: pOnline },
      why: "While the primary is down, traffic depends on the backup; once it returns, standalone failback may be slow (see standalone-failback).",
      fix: [`${CLI} wan show ${p}`, `${CLI} watch history --limit 30`],
    });
  }

  // Backups that cannot take over.
  for (const r of failover) {
    if (!r.backup) continue;
    const b = wan(r.backup);
    const bOnline = online(b, det(r.backup));
    if (b && (b.link === "down" || bOnline === "offline")) {
      const spare = wans.find((w) => w.name !== p && !inFailover.has(w.name) && isUp(w) && online(w, det(w.name)) !== "offline");
      out.push({
        id: "backup-wan-down",
        severity: "problem",
        title: `Backup ${named(r.backup)} of Link Backup rule ${r.id} is ${b.link === "down" ? "link down" : "detected offline"}, so a failover has nowhere to go`,
        wan: r.backup,
        evidence: { rule: r.id, link: b.link, online_detection: bOnline, connection_type: b.connection_type },
        why: "Link Backup moves traffic to the rule's backup WAN only; when it is down, losing the primary loses the internet.",
        fix: [
          ...(b.link === "down" && CONNECTABLE_TYPES.includes(b.connection_type ?? "") ? [`${CLI} wan enable ${r.backup}`] : []),
          ...(spare ? [`${CLI} balance backup edit ${r.id} --backup ${spare.name}`] : []),
        ],
        fix_note: spare ? `${wanText(spare)} is up and in no rule; it can be the backup instead.` : "Check the backup's cable and upstream device.",
      });
    }
  }

  // An up WAN outside every failover rule keeps a route and can carry traffic: the report's
  // "backup set to carry traffic in normal state" and "standby WAN carrying traffic" reports.
  for (const w of wans) {
    if (inFailover.has(w.name) || w.name === p) continue;
    const up = isUp(w);
    const brokenBackup = primaryRule?.backup && (wan(primaryRule.backup)?.link === "down" || online(wan(primaryRule.backup), det(primaryRule.backup)) === "offline");
    const fix: string[] = [];
    if (primaryRule) fix.push(`${CLI} balance backup edit ${primaryRule.id} --backup ${w.name}`);
    else if (!failover.length) fix.push(`${CLI} balance backup add --primary ${p} --backup ${w.name} --mode fault_all`);
    if (CONNECTABLE_TYPES.includes(w.connection_type ?? "")) fix.push(`${CLI} wan disable ${w.name}`);
    out.push({
      id: "wan-outside-link-backup",
      severity: up ? "problem" : "warning",
      title: up
        ? `${wanText(w)} is up but in no Link Backup rule, so it can carry traffic outside failover`
        : `${wanText(w)} is in no Link Backup rule; it is ${w.link ?? "in an unknown state"} now, and carries traffic outside failover whenever it comes up`,
      wan: w.name,
      evidence: { link: w.link, default_route: w.default_route, default_route_metric: w.default_route_metric, in_rules: false },
      why: "A WAN in no failover rule keeps its default route and takes traffic whatever the primary's state; the research found standby WANs carrying traffic as the main real-world complaint (project research report, https://community.tp-link.com/en/business/forum/topic/866606).",
      fix,
      fix_note:
        "A rule has one backup WAN and a WAN can be in one rule only: either make this WAN the primary's backup (first command)" +
        (brokenBackup ? `, which suits while the current backup ${named(primaryRule!.backup!)} is down,` : "") +
        " or disconnect it" +
        (fix.some((f) => f.includes("wan disable")) ? " (second command)." : "; its connection type has no Disconnect button, so unplug it or change WAN Mode in the web interface."),
    });
  }

  // Default routes.
  if (input.routes) {
    const r = input.routes;
    if (r.equal_metric && r.preferred.length > 1) {
      out.push({
        id: "equal-default-route-metrics",
        severity: linkBackupInEffect ? "warning" : "problem",
        title: `${r.preferred.length} WANs (${namedList(r.preferred)}) hold default routes with the same lowest metric (${r.lowest_metric})`,
        evidence: { preferred: r.preferred, lowest_metric: r.lowest_metric, default_routes: r.default_routes.map((d) => ({ wan: d.interface, metric: d.metric })) },
        why: linkBackupInEffect
          ? "The routing table does not say which WAN wins; Link Backup is in effect and may steer traffic itself. Confirm with `watch` which WAN holds the route."
          : "With Link Backup not in effect, the routing table alone decides, and it does not prefer the primary: traffic can leave through any of these WANs.",
        fix: [...(balance.load_balancing === "off" ? [`${CLI} balance enable`] : []), `${CLI} wan active`],
        fix_note: "The fixes of load-balancing-off and wan-outside-link-backup remove the competing routes; `wan active` shows the result.",
      });
    }
    if (pw && isUp(pw) && pOnline !== "offline" && r.default_routes.length && !r.preferred.includes(p)) {
      out.push({
        id: "primary-not-preferred-route",
        severity: "problem",
        title: `The primary ${named(p)} is up but does not hold the lowest-metric default route (${namedList(r.preferred)} do)`,
        wan: p,
        evidence: { primary_default_route: pw.default_route, primary_metric: pw.default_route_metric, preferred: r.preferred, lowest_metric: r.lowest_metric },
        why: "Traffic follows the lowest-metric default route, so it is leaving through another WAN while the primary works.",
        fix: [...(balance.load_balancing === "off" ? [`${CLI} balance enable`] : []), `${CLI} wan active`],
      });
    }
  }

  // Online Detection on the WANs in failover (https://support.omadanetworks.com/en/document/103265/).
  if (input.detections) {
    for (const name of [...new Set([p, ...inFailover])]) {
      const d = det(name);
      const w = wan(name);
      if (!w) continue;
      const role = name === p ? "primary" : backupsOfPrimary.includes(name) || failover.some((r) => r.backup === name) ? "backup" : "primary";
      if (!d) {
        out.push({ id: "detection-missing", severity: "warning", title: `${named(name)} has no Online Detection entry`, wan: name, evidence: {}, why: "Link Backup decides a WAN is down from Online Detection.", fix: [`${CLI} detect show`] });
        continue;
      }
      const evidence = { role, mode: d.mode, ping: d.ping, dns: d.dns, state: d.state };
      if (d.mode === "always_on") {
        // Always Online reports the WAN online "no matter the configuration and connection of it" (document 103265).
        out.push({
          id: role === "primary" ? "always-online-primary" : "always-online-backup",
          severity: role === "primary" ? "problem" : "warning",
          title: `Online Detection on the ${role} ${named(name)} is Always Online`,
          wan: name,
          evidence,
          why:
            role === "primary"
              ? "Always Online reports the WAN online \"no matter the configuration and connection of it\", so failover can never fire (https://support.omadanetworks.com/en/document/103265/)."
              : "The backup is reported online even when dead, so a failover can move traffic onto a WAN that does not work (https://support.omadanetworks.com/en/document/103265/).",
          fix: [detectFix(name)],
        });
      } else if (d.mode === "auto") {
        // Auto checks only the WAN's own DNS; ISP boxes answering during outages keep it "online"
        // (https://community.tp-link.com/en/home/forum/topic/715714, .../645228).
        out.push({
          id: "detection-auto",
          severity: "warning",
          title: `Online Detection on the ${role} ${named(name)} is Auto`,
          wan: name,
          evidence,
          why: "Auto only sends DNS lookups to the WAN's own DNS server; an ISP gateway that answers during an outage keeps the WAN \"online\" and failover never fires (https://community.tp-link.com/en/home/forum/topic/715714). Manual mode with two public targets is recommended.",
          fix: [detectFix(name)],
        });
      } else if (d.mode === "manual") {
        if (isOff(d.ping) && isOff(d.dns)) {
          out.push({
            id: "detection-no-target",
            severity: "problem",
            title: `Online Detection on the ${role} ${named(name)} is Manual with no target`,
            wan: name,
            evidence,
            why: "With ping and DNS both 0.0.0.0, nothing is checked (https://support.omadanetworks.com/en/document/103265/).",
            fix: [detectFix(name)],
          });
        } else if (isOff(d.ping) || isOff(d.dns)) {
          out.push({
            id: "detection-single-target",
            severity: "warning",
            title: `Online Detection on the ${role} ${named(name)} has only one target`,
            wan: name,
            evidence,
            why: "One target that stops answering (or keeps answering during an outage) decides alone; the report recommends two independent public targets.",
            fix: [`${CLI} detect set ${name} --ping ${isOff(d.ping) ? RECOMMENDED_TARGETS.ping : d.ping} --dns ${isOff(d.dns) ? RECOMMENDED_TARGETS.dns : d.dns}`],
          });
        }
        for (const [kind, t] of [["ping", d.ping], ["dns", d.dns]] as const) {
          if (isOff(t)) continue;
          const local = t === w.gateway || addressScope(t) === "private" || addressScope(t) === "shared";
          if (local) {
            // pfSense: a modem's own IP "can stay reachable when the internet connection is down"
            // (https://docs.netgate.com/pfsense/en/latest/troubleshooting/multi-wan.html).
            out.push({
              id: "detection-target-local",
              severity: "warning",
              title: `Online Detection on ${named(name)} ${kind === "ping" ? "pings" : "looks up DNS at"} ${t === w.gateway ? "its own gateway" : "a private address"}`,
              wan: name,
              evidence: { ...evidence, target: t, gateway: w.gateway },
              why: "A modem or ISP gateway can keep answering while the internet behind it is down, so failover never fires (https://docs.netgate.com/pfsense/en/latest/troubleshooting/multi-wan.html).",
              fix: [`${CLI} detect set ${name} --${kind} ${kind === "ping" ? RECOMMENDED_TARGETS.ping : RECOMMENDED_TARGETS.dns}`],
            });
          }
        }
      }
    }
  }

  // Policy routes in Only mode apply "regardless of the WAN port status or online detection result"
  // (locale/en_US/help.js); a user: it "enforces those IPs or Networks to use a WAN - and only that WAN"
  // (https://community.tp-link.com/en/business/threads/topic/852590).
  for (const r of input.policies ?? []) {
    if (!r.enabled || r.mode !== "Only") continue;
    out.push({
      id: "policy-route-only-mode",
      severity: "warning",
      title: `Policy route ${r.id} "${r.name}" pins traffic to ${namedList(r.wans)} in Only mode, bypassing failover`,
      evidence: { rule: r.id, name: r.name, wans: r.wans, mode: r.mode, src: r.src, dst: r.dst, service: r.service },
      why: "In Only mode the rule \"always takes effect regardless of the WAN port status or online detection result\" (web interface help), so the matched traffic does not fail over.",
      fix: [
        `${CLI} routes policy delete ${r.id}`,
        `${CLI} routes policy add --name ${JSON.stringify(r.name)} --wan ${r.wans.join(" ")} --service ${r.service} --src ${r.src} --dst ${r.dst} --schedule ${r.schedule} --mode priority`,
      ],
      fix_note: "Priority mode applies the rule only while one of its WANs is online.",
    });
  }

  // Firmware (src/core/firmware-releases.ts, from the report's firmware table).
  if (input.firmware) {
    const f = input.firmware;
    if (f.before_first_safe_for_link_backup) {
      out.push({
        id: "firmware-missing-failover-fixes",
        severity: "warning",
        title: `Firmware ${f.installed.version} lacks the failover fixes of ${f.missing_fixes.map((m) => m.version).join(", ")}`,
        evidence: { installed: f.installed.firmware_version, newest_known: f.newest, missing_fix_releases: f.missing_fixes.map((m) => m.version) },
        why: `1.3.1 "optimized the time to enable the backup link"; ${f.first_safe_for_link_backup} is the first build the research report treats as safe for Link Backup; 1.4.10/1.4.11 fix online detection (https://static.tp-link.com/upload/firmware/2025/202505/20250527/ER8411_V1_1.3.1_Release%20Note.pdf). \`firmware check\` lists each release's fixes.`,
        fix: [`${CLI} firmware check`],
        fix_note: "This CLI does not install firmware. `firmware check` shows the required upgrade path (1.3.3 is irreversible; 1.4.1 cannot be downgraded); install through the web interface.",
      });
    } else if (!f.up_to_date) {
      out.push({
        id: "firmware-not-newest",
        severity: "info",
        title: `Firmware ${f.installed.version} is older than ${f.newest}, the newest known release`,
        evidence: { installed: f.installed.firmware_version, newest_known: f.newest, missing_fixes: f.missing_fixes.map((m) => m.version) },
        why: "Later releases fix online detection \"in certain scenarios\" (1.4.10/1.4.11 release note).",
        fix: [`${CLI} firmware check`],
      });
    }
  }

  // Double NAT: a WAN whose gateway is a private or shared address sits behind another NAT device.
  for (const w of wans) {
    if (!isUp(w)) continue;
    const scope = addressScope(w.gateway);
    if (scope !== "private" && scope !== "shared") continue;
    out.push({
      id: "wan-gateway-private",
      severity: "info",
      title: `${wanText(w)} has a ${scope === "private" ? "private" : "carrier-grade NAT"} gateway: its traffic is translated twice`,
      wan: w.name,
      evidence: { gateway: w.gateway, ip: w.ip, scope },
      why:
        scope === "private"
          ? "The WAN sits behind another router (double NAT): games may report a strict NAT type, and that router's own failures look like this WAN's. Its admin page may offer bridge or passthrough mode."
          : "The address is in the shared range 100.64.0.0/10 (RFC 6598), used by carrier-grade NAT: inbound connections cannot reach this WAN, and the public address can change.",
      fix: [],
    });
  }

  // Standalone failback: no "Always Link Primary"; existing sessions stay on the backup
  // (https://community.tp-link.com/en/home/forum/topic/818670, https://support.omadanetworks.com/au/document/13155/).
  if (failover.length) {
    out.push({
      id: "standalone-failback",
      severity: "info",
      title: "Failback to the primary is not guaranteed in standalone mode",
      evidence: { link_backup_rules: failover.map((r) => r.id) },
      why: "Standalone firmware has no \"Always Link Primary\"; existing sessions can stay on the backup until they end, and the switchover is documented at about 30-60 s (https://community.tp-link.com/en/home/forum/topic/818670, https://community.tp-link.com/en/business/forum/topic/641740).",
      fix: [`${CLI} watch --primary ${p}`],
      fix_note: "Run `watch` during a failover test (unplug the primary, then plug it back) to measure both switch times on this router.",
    });
  }

  if (input.unavailable.length) {
    out.push({
      id: "audit-incomplete",
      severity: "warning",
      title: `${input.unavailable.length} reading(s) failed, so some rules were not checked`,
      evidence: { unavailable: input.unavailable },
      why: "A rule without its data is skipped, not passed.",
      fix: [`${CLI} api probe`],
    });
  }

  for (const f of out) if (f.wan !== undefined) f.alias = wan(f.wan)?.alias ?? null;
  const order: Record<Severity, number> = { problem: 0, warning: 1, info: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

export function countFindings(findings: Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { problem: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

async function optional<T>(what: string, unavailable: Unavailable[], fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    const e = toCliError(err);
    if (e.type === "login_refused" || e.type === "usage") throw e;
    unavailable.push({ endpoint: what, error: e.message });
    return null;
  }
}

/** Reads everything the rules need, through the existing core modules (`get` calls only). */
export async function readAuditInput(client: Er8411Client, primaryOption?: string, notify?: Notify): Promise<AuditInput> {
  const refs = await listWans(client);
  const { wans, unavailable } = await wanList(client, refs);
  const balance = await balanceState(client);
  unavailable.push(...balance.unavailable);
  const det = await optional("online?form=online", unavailable, async () => {
    const d = await detections(client);
    unavailable.push(...d.unavailable);
    return d.detections;
  });
  const routes = await optional("routing?form=system_routetbl", unavailable, async () => summarizeDefaultRoutes(await routingTable(client)));
  const firmware = await optional("firmware?form=upgrade", unavailable, async () => checkFirmware(await readFirmware(client)));
  const policies = await optional("policy_route?form=policy_route", unavailable, () => policyRoutes(client));
  const primary = resolvePrimary(primaryOption, refs, balance.backup_rules, notify);
  return { wans, balance, detections: det, routes, firmware, policies, primary, unavailable };
}

export async function runAudit(client: Er8411Client, primaryOption?: string, notify?: Notify): Promise<AuditResult> {
  const input = await readAuditInput(client, primaryOption, notify);
  const findings = auditFindings(input);
  const wans = input.wans.map((w) => ({ wan: w.name, label: w.label, alias: w.alias }));
  return { primary: input.primary, wans, findings, counts: countFindings(findings), unavailable: input.unavailable };
}
