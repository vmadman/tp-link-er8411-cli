// The audit rules (src/core/audit.ts), pure, on synthetic inputs. A healthy baseline gives only the
// standalone-failback note; each test makes the smallest change that fires one rule.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { addressScope, auditFindings, countFindings, describePrimary, resolvePrimary, type AuditInput, type Finding } from "../src/core/audit.ts";
import type { BackupRule } from "../src/core/balance.ts";
import type { Detection } from "../src/core/detect.ts";
import { checkFirmware, parseFirmwareVersion } from "../src/core/firmware.ts";
import type { PolicyRoute } from "../src/core/routes.ts";
import { summarizeDefaultRoutes, type WanSummary } from "../src/core/wan.ts";

const C = "rcli";

function wan(name: string, over: Partial<WanSummary> = {}): WanSummary {
  const n = Number(name.slice(3));
  return {
    name,
    id: String(n),
    label: name,
    alias: null,
    enabled: true,
    link: "up",
    connection_type: "dhcp",
    ip: `203.0.113.${10 + n}`,
    netmask: "255.255.255.0",
    gateway: `203.0.113.${n}`,
    dns: [],
    default_route: true,
    default_route_metric: n === 1 ? 0 : 10 * n,
    detection: null,
    ...over,
  };
}

function det(name: string, over: Partial<Detection> = {}): Detection {
  return { wan: name, label: name, alias: null, mode: "manual", ping: "8.8.8.8", dns: "1.1.1.1", state: "up", position: Number(name.slice(3)) - 1, raw: {}, ...over };
}

function rule(id: number, primary: string[], backup: string | null, mode = "fault_all", state: "on" | "off" = "on"): BackupRule {
  return { id, primary, primary_aliases: primary.map(() => null), backup, backup_alias: null, mode, mode_label: mode, schedule: null, state, raw: {} };
}

function firmware(version: string) {
  const text = `${version} Build 20260101 Rel.00000`;
  return checkFirmware({ model: "ER8411", hardware_version: "ER8411 v1.0", firmware_version: text, ...parseFirmwareVersion(text) });
}

function routesOf(wans: WanSummary[]) {
  return summarizeDefaultRoutes(
    wans.filter((w) => w.default_route).map((w) => ({ dest: "0.0.0.0", mask: "0.0.0.0", gateway: w.gateway ?? "", interface: w.name, label: w.label, alias: w.alias, metric: w.default_route_metric })),
  );
}

/** WAN1 primary, WAN2 backup, fault_all, manual detection with public targets, WAN1 preferred, newest firmware. */
function baseline(): AuditInput {
  const wans = [wan("WAN1"), wan("WAN2")];
  return {
    wans,
    balance: { load_balancing: "on", bandwidth_balance: "off", members: [], member_aliases: [], application_optimized_routing: "off", available: [], backup_rules: [rule(1, ["WAN1"], "WAN2")], unavailable: [] },
    detections: [det("WAN1"), det("WAN2")],
    routes: routesOf(wans),
    firmware: firmware("1.4.11"),
    policies: [],
    primary: { wan: "WAN1", label: "WAN1", alias: null, source: "link_backup" },
    unavailable: [],
  };
}

/** Rebuilds the routes from the WANs after a test changed them. */
function withRoutes(i: AuditInput): AuditInput {
  return { ...i, routes: routesOf(i.wans) };
}

const ids = (f: Finding[]) => f.map((x) => x.id);
const find = (f: Finding[], id: string, wanName?: string) => {
  const hit = f.find((x) => x.id === id && (wanName === undefined || x.wan === wanName));
  assert.ok(hit, `finding ${id}${wanName ? ` for ${wanName}` : ""} in [${ids(f).join(", ")}]`);
  return hit;
};

describe("audit baseline", () => {
  test("a healthy failover setup gives only the standalone-failback note", () => {
    const f = auditFindings(baseline());
    assert.deepEqual(ids(f), ["standalone-failback"]);
    assert.equal(f[0].severity, "info");
    assert.deepEqual(f[0].fix, [`${C} watch --primary WAN1`]);
  });

  test("missing data skips its rules: no detections, routes, firmware or policies", () => {
    const i = { ...baseline(), detections: null, routes: null, firmware: null, policies: null };
    i.detections = null;
    assert.deepEqual(ids(auditFindings(i)), ["standalone-failback"]);
  });
});

describe("Link Backup rules", () => {
  test("load-balancing-off fires when a rule is on and load balancing is off", () => {
    const i = baseline();
    i.balance.load_balancing = "off";
    const f = find(auditFindings(i), "load-balancing-off");
    assert.equal(f.severity, "problem");
    assert.deepEqual(f.fix, [`${C} balance enable`]);
    assert.deepEqual(f.evidence, { load_balancing: "off", link_backup_rules_on: [1] });
  });

  test("load-balancing-off does not fire when every rule is off", () => {
    const i = baseline();
    i.balance.load_balancing = "off";
    i.balance.backup_rules = [rule(1, ["WAN1"], "WAN2", "fault_all", "off")];
    assert.ok(!ids(auditFindings(i)).includes("load-balancing-off"));
  });

  test("no-failover-rule fires with no rules, suggesting the primary and an up WAN; balance enable first when off", () => {
    const i = baseline();
    i.balance.backup_rules = [];
    const f = find(auditFindings(i), "no-failover-rule");
    assert.equal(f.severity, "problem");
    assert.deepEqual(f.fix, [`${C} balance backup add --primary WAN1 --backup WAN2 --mode fault_all`]);
    i.balance.load_balancing = "off";
    assert.equal(find(auditFindings(i), "no-failover-rule").fix[0], `${C} balance enable`);
    assert.ok(!ids(auditFindings(i)).includes("standalone-failback"), "no failover rule, no failback note");
  });

  test("titles name WANs by alias; a finding carries its WAN's alias", () => {
    const i = baseline();
    i.wans = [wan("WAN1", { alias: "Fiber", link: "down" }), wan("WAN2", { alias: "Cable" })];
    const f = find(auditFindings(withRoutes(i)), "primary-down");
    assert.equal(f.title, "The primary WAN1 (Fiber) is link down");
    assert.equal(f.wan, "WAN1");
    assert.equal(f.alias, "Fiber");
    const noAlias = find(auditFindings(withRoutes({ ...baseline(), wans: [wan("WAN1", { link: "down" }), wan("WAN2")] })), "primary-down");
    assert.equal(noAlias.title, "The primary WAN1 is link down");
    assert.equal(noAlias.alias, null);
  });

  test("primary-not-in-link-backup fires when the primary is a rule's backup", () => {
    const i = baseline();
    i.primary = { wan: "WAN2", label: "WAN2", alias: null, source: "option" };
    const f = find(auditFindings(i), "primary-not-in-link-backup");
    assert.equal(f.severity, "problem");
    assert.match(f.title, /it is rule 1's backup/);
    assert.deepEqual(f.fix, [`${C} balance backup edit 1 --primary WAN2 --backup WAN1`]);
  });

  test("link-backup-rule-off fires for a rule that is off", () => {
    const i = baseline();
    i.balance.backup_rules = [rule(1, ["WAN1"], "WAN2", "fault_all", "off")];
    const f = auditFindings(i);
    assert.equal(find(f, "link-backup-rule-off").severity, "warning");
    assert.deepEqual(find(f, "link-backup-rule-off").fix, [`${C} balance backup edit 1 --state on`]);
    find(f, "no-failover-rule");
  });

  test("link-backup-timer-mode fires for a Timing rule, which does not fail over", () => {
    const i = baseline();
    i.balance.backup_rules = [rule(1, ["WAN1"], "WAN2", "timer")];
    const f = find(auditFindings(i), "link-backup-timer-mode");
    assert.equal(f.severity, "warning");
    assert.deepEqual(f.fix, [`${C} balance backup edit 1 --mode fault_all`]);
  });

  test("several-primaries fires when the primary shares its rule", () => {
    const i = baseline();
    i.wans.push(wan("WAN3"));
    i.balance.backup_rules = [rule(1, ["WAN1", "WAN3"], "WAN2")];
    const f = find(auditFindings(withRoutes(i)), "several-primaries");
    assert.equal(f.severity, "warning");
    assert.deepEqual(f.fix, [`${C} balance backup edit 1 --primary WAN1`]);
  });

  test("link-backup-mode is info for fault_one with one primary and a warning with several", () => {
    const i = baseline();
    i.balance.backup_rules = [rule(1, ["WAN1"], "WAN2", "fault_one")];
    assert.equal(find(auditFindings(i), "link-backup-mode").severity, "info");
    i.wans.push(wan("WAN3"));
    i.balance.backup_rules = [rule(1, ["WAN1", "WAN3"], "WAN2", "fault_one")];
    const f = find(auditFindings(withRoutes(i)), "link-backup-mode");
    assert.equal(f.severity, "warning");
    assert.deepEqual(f.fix, [`${C} balance backup edit 1 --mode fault_all`]);
  });
});

describe("WAN state", () => {
  test("primary-down fires for a link that is down and for an offline verdict", () => {
    const i = baseline();
    i.wans[0] = wan("WAN1", { link: "down", default_route: false, default_route_metric: null });
    const f = find(auditFindings(withRoutes(i)), "primary-down");
    assert.equal(f.severity, "problem");
    assert.match(f.title, /link down/);
    const j = baseline();
    j.detections = [det("WAN1", { state: "down" }), det("WAN2")];
    assert.match(find(auditFindings(j), "primary-down").title, /detected offline/);
  });

  test("backup-wan-down fires when the backup is down; it offers Connect and an up spare WAN", () => {
    const i = baseline();
    i.wans[1] = wan("WAN2", { link: "down", default_route: false, default_route_metric: null });
    i.wans.push(wan("WAN3"));
    const all = auditFindings(withRoutes(i));
    const f = find(all, "backup-wan-down");
    assert.equal(f.severity, "problem");
    assert.deepEqual(f.fix, [`${C} wan enable WAN2`, `${C} balance backup edit 1 --backup WAN3`]);
    assert.match(f.fix_note ?? "", /WAN3 is up and in no rule/);
  });

  test("backup-wan-down without a spare suggests checking the cable; a static backup gets no Connect", () => {
    const i = baseline();
    i.wans[1] = wan("WAN2", { link: "down", connection_type: "static", default_route: false, default_route_metric: null });
    const f = find(auditFindings(withRoutes(i)), "backup-wan-down");
    assert.deepEqual(f.fix, []);
    assert.match(f.fix_note ?? "", /cable/);
  });

  test("wan-outside-link-backup is a problem for an up WAN and a warning for a down one", () => {
    const i = baseline();
    i.wans.push(wan("WAN3"));
    const up = find(auditFindings(withRoutes(i)), "wan-outside-link-backup", "WAN3");
    assert.equal(up.severity, "problem");
    assert.deepEqual(up.fix, [`${C} balance backup edit 1 --backup WAN3`, `${C} wan disable WAN3`]);
    i.wans[2] = wan("WAN3", { link: "down", default_route: false, default_route_metric: null });
    assert.equal(find(auditFindings(withRoutes(i)), "wan-outside-link-backup", "WAN3").severity, "warning");
  });

  test("wan-outside-link-backup for a static WAN has no Disconnect and says so", () => {
    const i = baseline();
    i.wans.push(wan("WAN3", { connection_type: "static" }));
    const f = find(auditFindings(withRoutes(i)), "wan-outside-link-backup", "WAN3");
    assert.deepEqual(f.fix, [`${C} balance backup edit 1 --backup WAN3`]);
    assert.match(f.fix_note ?? "", /no Disconnect button/);
  });

  test("wan-gateway-private is info for a private or carrier-grade NAT gateway on an up WAN", () => {
    const i = baseline();
    i.wans[1] = wan("WAN2", { gateway: "192.168.0.254" });
    const f = find(auditFindings(i), "wan-gateway-private", "WAN2");
    assert.equal(f.severity, "info");
    assert.equal(f.evidence.scope, "private");
    i.wans[1] = wan("WAN2", { gateway: "100.64.12.1" });
    assert.equal(find(auditFindings(i), "wan-gateway-private", "WAN2").evidence.scope, "shared");
    i.wans[1] = wan("WAN2", { gateway: "192.168.0.254", link: "down" });
    assert.ok(!ids(auditFindings(i)).includes("wan-gateway-private"));
  });
});

describe("default routes", () => {
  test("equal-default-route-metrics is a warning with Link Backup in effect, a problem without", () => {
    const i = baseline();
    i.wans[1] = wan("WAN2", { default_route_metric: 0 });
    const w = find(auditFindings(withRoutes(i)), "equal-default-route-metrics");
    assert.equal(w.severity, "warning");
    assert.deepEqual(w.fix, [`${C} wan active`]);
    i.balance.load_balancing = "off";
    const p = find(auditFindings(withRoutes(i)), "equal-default-route-metrics");
    assert.equal(p.severity, "problem");
    assert.deepEqual(p.fix, [`${C} balance enable`, `${C} wan active`]);
  });

  test("primary-not-preferred-route fires when another WAN has the lower metric", () => {
    const i = baseline();
    i.wans[0] = wan("WAN1", { default_route_metric: 30 });
    const f = find(auditFindings(withRoutes(i)), "primary-not-preferred-route");
    assert.equal(f.severity, "problem");
    assert.deepEqual(f.evidence.preferred, ["WAN2"]);
  });

  test("primary-not-preferred-route does not fire while the primary is down", () => {
    const i = baseline();
    i.wans[0] = wan("WAN1", { link: "down", default_route: false, default_route_metric: null });
    assert.ok(!ids(auditFindings(withRoutes(i))).includes("primary-not-preferred-route"));
  });
});

describe("Online Detection", () => {
  test("detection-missing fires for a failover WAN with no entry", () => {
    const i = baseline();
    i.detections = [det("WAN2")];
    const f = find(auditFindings(i), "detection-missing", "WAN1");
    assert.equal(f.severity, "warning");
  });

  test("always-online-primary is a problem; always-online-backup a warning", () => {
    const i = baseline();
    i.detections = [det("WAN1", { mode: "always_on" }), det("WAN2", { mode: "always_on" })];
    const f = auditFindings(i);
    assert.equal(find(f, "always-online-primary", "WAN1").severity, "problem");
    assert.equal(find(f, "always-online-backup", "WAN2").severity, "warning");
    assert.deepEqual(find(f, "always-online-primary").fix, [`${C} detect set WAN1 --mode manual --ping 8.8.8.8 --dns 1.1.1.1`]);
  });

  test("detection-auto is a warning", () => {
    const i = baseline();
    i.detections = [det("WAN1", { mode: "auto" }), det("WAN2")];
    assert.equal(find(auditFindings(i), "detection-auto", "WAN1").severity, "warning");
  });

  test("detection-no-target is a problem for manual mode with both targets off", () => {
    const i = baseline();
    i.detections = [det("WAN1", { ping: "0.0.0.0", dns: "0.0.0.0" }), det("WAN2")];
    assert.equal(find(auditFindings(i), "detection-no-target", "WAN1").severity, "problem");
  });

  test("detection-single-target keeps the target set and fills the other", () => {
    const i = baseline();
    i.detections = [det("WAN1", { ping: "0.0.0.0", dns: "9.9.9.9" }), det("WAN2")];
    const f = find(auditFindings(i), "detection-single-target", "WAN1");
    assert.deepEqual(f.fix, [`${C} detect set WAN1 --ping 8.8.8.8 --dns 9.9.9.9`]);
  });

  test("detection-target-local fires for the WAN's own gateway and for a private address", () => {
    const i = baseline();
    i.detections = [det("WAN1", { ping: "203.0.113.1" }), det("WAN2", { dns: "192.168.0.1" })];
    const f = auditFindings(i);
    assert.match(find(f, "detection-target-local", "WAN1").title, /pings its own gateway/);
    assert.match(find(f, "detection-target-local", "WAN2").title, /looks up DNS at a private address/);
    assert.deepEqual(find(f, "detection-target-local", "WAN2").fix, [`${C} detect set WAN2 --dns 1.1.1.1`]);
  });

  test("public manual targets fire no detection rule", () => {
    const f = ids(auditFindings(baseline()));
    for (const id of ["detection-missing", "detection-auto", "detection-no-target", "detection-single-target", "detection-target-local"]) assert.ok(!f.includes(id), id);
  });
});

describe("policy routes, firmware, incomplete reads", () => {
  const policy = (over: Partial<PolicyRoute>): PolicyRoute => ({
    id: 1, name: "pinned", service: "ALL", src: "IPGROUP_LAN", dst: "IPGROUP_ANY", wans: ["WAN2"], wan_aliases: [null], schedule: "Any", mode: "Only", comment: "", enabled: true, rule_id: "1", raw: {}, ...over,
  });

  test("policy-route-only-mode fires for an enabled Only rule, not for Priority or a disabled rule", () => {
    const i = baseline();
    i.policies = [policy({})];
    const f = find(auditFindings(i), "policy-route-only-mode");
    assert.equal(f.severity, "warning");
    assert.deepEqual(f.fix, [`${C} routes policy delete 1`, `${C} routes policy add --name "pinned" --wan WAN2 --service ALL --src IPGROUP_LAN --dst IPGROUP_ANY --schedule Any --mode priority`]);
    i.policies = [policy({ mode: "Priority" }), policy({ id: 2, enabled: false })];
    assert.ok(!ids(auditFindings(i)).includes("policy-route-only-mode"));
  });

  test("firmware-missing-failover-fixes before 1.4.1; firmware-not-newest after it", () => {
    const i = baseline();
    i.firmware = firmware("1.2.1");
    const old = find(auditFindings(i), "firmware-missing-failover-fixes");
    assert.equal(old.severity, "warning");
    assert.deepEqual(old.fix, [`${C} firmware check`]);
    i.firmware = firmware("1.4.10");
    const f = auditFindings(i);
    assert.equal(find(f, "firmware-not-newest").severity, "info");
    assert.ok(!ids(f).includes("firmware-missing-failover-fixes"));
  });

  test("audit-incomplete lists the failed reads", () => {
    const i = baseline();
    i.unavailable = [{ endpoint: "online?form=state", error: "error_code 1014", error_code: "1014" }];
    const f = find(auditFindings(i), "audit-incomplete");
    assert.equal(f.severity, "warning");
    assert.deepEqual(f.fix, [`${C} api probe`]);
  });

  test("findings are sorted problem, warning, info; countFindings counts each", () => {
    const i = baseline();
    i.balance.load_balancing = "off";
    i.detections = [det("WAN1", { mode: "auto" }), det("WAN2", { mode: "auto" })];
    const f = auditFindings(i);
    const order = { problem: 0, warning: 1, info: 2 };
    assert.deepEqual(f.map((x) => order[x.severity]), [...f.map((x) => order[x.severity])].sort());
    assert.deepEqual(countFindings(f), { problem: 1, warning: 2, info: 1 });
  });
});

describe("primary choice and address scope", () => {
  const refs = [
    { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: null },
    { name: "WAN2", id: "2", label: "WAN2", alias: "Cable" },
  ];

  test("resolvePrimary: --primary, else the first rule's first primary, else WAN1", () => {
    assert.deepEqual(resolvePrimary("2", refs, []), { wan: "WAN2", label: "WAN2", alias: "Cable", source: "option" });
    assert.deepEqual(resolvePrimary(undefined, refs, [rule(1, ["WAN2"], "WAN1")]), { wan: "WAN2", label: "WAN2", alias: "Cable", source: "link_backup" });
    assert.deepEqual(resolvePrimary(undefined, refs, []), { wan: "WAN1", label: "SFP+ WAN1", alias: null, source: "default" });
    assert.throws(() => resolvePrimary("wan7", refs, []), /not a WAN port/);
    assert.equal(describePrimary({ wan: "WAN1", label: "SFP+ WAN1", alias: null, source: "default" }), "WAN1 (SFP+ WAN1), WAN1, as no Link Backup rule names one");
    assert.equal(describePrimary({ wan: "WAN2", label: "WAN2", alias: "Cable", source: "option" }), "WAN2 (Cable), given with --primary");
  });

  test("--primary takes an alias and says what it resolved to", () => {
    const notes: string[] = [];
    assert.equal(resolvePrimary("cable", refs, [], { info: (m) => notes.push(m) }).wan, "WAN2");
    assert.deepEqual(notes, ["cable -> WAN2 (Cable)"]);
  });

  test("addressScope: private, shared, public, unknown", () => {
    assert.equal(addressScope("10.1.2.3"), "private");
    assert.equal(addressScope("172.31.0.1"), "private");
    assert.equal(addressScope("192.168.0.1"), "private");
    assert.equal(addressScope("100.64.12.1"), "shared");
    assert.equal(addressScope("203.0.113.1"), "public");
    assert.equal(addressScope("8.8.8.8"), "public");
    for (const u of ["127.0.0.1", "169.254.1.1", "224.0.0.1", "0.0.0.0", null, "not-an-ip"]) assert.equal(addressScope(u), "unknown", String(u));
  });
});
