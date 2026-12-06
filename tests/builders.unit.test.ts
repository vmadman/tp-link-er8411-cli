// Argument parsers and request builders: src/core/net.ts, args.ts, balance.ts, detect.ts, routes.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseFields, parseParams, parseRecordParam } from "../src/core/args.ts";
import { buildBackupRule, maxBackupRules, parseBackupMode, parseOnOff, resolveSchedule, toBackupRule } from "../src/core/balance.ts";
import { buildDetection, parseDetectMode, parseTarget, type Detection } from "../src/core/detect.ts";
import { UsageError } from "../src/core/errors.ts";
import { intToIp, ipToInt, networkOf, parseIp, parseMask, prefixToMask } from "../src/core/net.ts";
import { formList, num, str, strList } from "../src/core/reads.ts";
import { buildPolicyRoute, buildStaticRoute, findEntry, jsEscape, jsUnescape, parsePolicyMode, resolveInterface, type StaticRoute } from "../src/core/routes.ts";
import type { WanRef } from "../src/core/wan.ts";

const WANS: WanRef[] = [1, 2, 3].map((n) => ({ name: `WAN${n}`, id: String(n), label: `WAN${n}`, alias: n === 2 ? "Cable" : null }));

describe("net", () => {
  test("ipToInt and intToIp round-trip; bad addresses are undefined", () => {
    assert.equal(intToIp(ipToInt("192.168.0.1")!), "192.168.0.1");
    assert.equal(ipToInt("255.255.255.255"), 0xffffffff);
    assert.equal(ipToInt("256.0.0.1"), undefined);
    assert.equal(ipToInt("1.2.3"), undefined);
    assert.equal(parseIp(" 192.168.000.001 ", "--gateway"), "192.168.0.1");
    assert.throws(() => parseIp("router", "--gateway"), /--gateway needs an IPv4 address/);
  });

  test("parseMask accepts 255.255.255.0, 24 or /24 and refuses non-contiguous masks", () => {
    assert.equal(parseMask("24", "--mask"), "255.255.255.0");
    assert.equal(parseMask("/8", "--mask"), "255.0.0.0");
    assert.equal(parseMask("255.255.252.0", "--mask"), "255.255.252.0");
    assert.equal(prefixToMask(0), "0.0.0.0");
    assert.throws(() => parseMask("33", "--mask"), /0 to 32/);
    assert.throws(() => parseMask("255.0.255.0", "--mask"), /subnet mask/);
    assert.equal(networkOf("10.20.30.40", "255.255.0.0"), "10.20.0.0");
  });
});

describe("args", () => {
  test("parseParams takes a JSON object or array; parseRecordParam only an object", () => {
    assert.deepEqual(parseParams('{"wan_id":"1"}'), { wan_id: "1" });
    assert.deepEqual(parseParams("[1]"), [1]);
    assert.equal(parseParams(undefined), undefined);
    assert.throws(() => parseParams("{bad"), /--params is not valid JSON/);
    assert.throws(() => parseParams('"text"'), /must be a JSON object or array/);
    assert.throws(() => parseRecordParam("[1]"), /a JSON object here, not an array/);
  });

  test("parseFields keeps the current field's type and refuses unknown fields", () => {
    const current = { n: 1, b: false, o: { a: 1 }, s: "1", z: null };
    assert.deepEqual(parseFields(["n=2", "b=TRUE", 'o={"a":2}', "s=2", "z=x"], current), { n: 2, b: true, o: { a: 2 }, s: "2", z: "x" });
    assert.throws(() => parseFields(["n=two"], current), /field "n" is a number/);
    assert.throws(() => parseFields(["b=yes"], current), /true or false/);
    assert.throws(() => parseFields(["o={"], current), /holds JSON/);
    assert.throws(() => parseFields(["missing=1"], current), /the record has no field "missing"; its fields are: n, b, o, s, z/);
    assert.throws(() => parseFields(["=1"]), /--field needs key=value/);
    assert.deepEqual(parseFields(["a=b=c"]), { a: "b=c" }, "without a record, values are strings and only the first = splits");
  });

  test("reads helpers: str, num, strList, formList", () => {
    assert.equal(str(""), undefined);
    assert.equal(num(" 7 "), 7);
    assert.equal(num(""), undefined);
    assert.deepEqual(strList("---"), []);
    assert.deepEqual(strList(["WAN1", "", "---", "WAN2"]), ["WAN1", "WAN2"]);
    assert.equal(formList(["WAN1"]), "WAN1");
    assert.deepEqual(formList(["WAN1", "WAN2"]), ["WAN1", "WAN2"]);
  });
});

describe("balance", () => {
  const rule = (id: number, primary: string[], backup: string, mode = "fault_all") => toBackupRule({ master_iface: primary.length === 1 ? primary[0] : primary, slave_iface: backup, mode, timeobj: "--", state: "on" }, id - 1);

  test("parseBackupMode and parseOnOff accept the aliases", () => {
    assert.equal(parseBackupMode("Fault-All"), "fault_all");
    assert.equal(parseBackupMode("any"), "fault_one");
    assert.equal(parseBackupMode("timing"), "timer");
    assert.throws(() => parseBackupMode("sometimes"), /unknown Link Backup mode/);
    assert.equal(parseOnOff("Enabled", "--state"), "on");
    assert.equal(parseOnOff("0", "--state"), "off");
    assert.throws(() => parseOnOff("maybe", "--state"), /--state takes on or off/);
  });

  test("toBackupRule reads a rule; maxBackupRules and resolveSchedule", () => {
    const r = rule(1, ["WAN1", "WAN3"], "WAN2", "fault_one");
    assert.deepEqual({ ...r, raw: undefined }, { id: 1, primary: ["WAN1", "WAN3"], primary_aliases: [null, null], backup: "WAN2", backup_alias: null, mode: "fault_one", mode_label: "Failover: backup when any primary WAN fails", schedule: null, state: "on", raw: undefined });
    const named = toBackupRule({ master_iface: "WAN2", slave_iface: "WAN1", mode: "fault_all", state: "on" }, 0, new Map([["WAN2", "Cable"], ["WAN1", null]]));
    assert.deepEqual([named.primary_aliases, named.backup_alias], [["Cable"], null], "aliases name the rule's WANs");
    assert.equal(maxBackupRules({ max_rules: 8 }), 8);
    assert.equal(maxBackupRules(undefined), undefined);
    assert.equal(resolveSchedule("office", ["Any", "Office"]), "Office");
    assert.throws(() => resolveSchedule("Night", ["Any"]), /no schedule \(time range\) named "Night"/);
  });

  test("buildBackupRule: one primary as a string, the default mode fault_all, no schedule outside timer", () => {
    assert.deepEqual(buildBackupRule({ primary: ["wan1"], backup: "2" }, undefined, [], WANS, ["Any"]), { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_all", state: "on" });
    assert.deepEqual(buildBackupRule({ primary: ["wan1,wan3"], backup: "2", mode: "timer" }, undefined, [], WANS, ["Any"]), { master_iface: ["WAN1", "WAN3"], slave_iface: "WAN2", mode: "timer", timeobj: "Any", state: "on" });
    assert.throws(() => buildBackupRule({ primary: ["1"], backup: "2", schedule: "Any" }, undefined, [], WANS, ["Any"]), /--schedule applies only to the timer mode/);
  });

  test("buildBackupRule refuses a backup that is a primary, and a WAN already in another rule", () => {
    assert.throws(() => buildBackupRule({ primary: ["1"], backup: "1" }, undefined, [], WANS, []), /: WAN1 cannot be both a primary and the backup WAN/);
    assert.throws(() => buildBackupRule({ primary: ["3"], backup: "2" }, undefined, [rule(1, ["WAN1"], "WAN2")], WANS, []), /WAN2 \(Cable\) already belongs to Link Backup rule 1/);
    assert.throws(() => buildBackupRule({ backup: "2" }, undefined, [], WANS, []), /needs at least one primary WAN/);
    const notes: string[] = [];
    assert.deepEqual(buildBackupRule({ primary: ["wan1"], backup: "CABLE" }, undefined, [], WANS, [], { info: (m) => notes.push(m) }), { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_all", state: "on" });
    assert.deepEqual(notes, ["CABLE -> WAN2 (Cable)"], "an alias resolves, and says so");
    const edited = buildBackupRule({ mode: "fault_one" }, rule(1, ["WAN1"], "WAN2"), [], WANS, []);
    assert.deepEqual(edited, { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_one", state: "on" }, "an edit keeps the rule's other fields");
  });
});

describe("detect", () => {
  const current: Detection = { wan: "WAN1", label: "WAN1", alias: null, mode: "auto", ping: "0.0.0.0", dns: "0.0.0.0", state: "up", position: 0, raw: {} };

  test("parseDetectMode and parseTarget", () => {
    assert.equal(parseDetectMode("Always Online"), "always_on");
    assert.equal(parseDetectMode("automatic"), "auto");
    assert.throws(() => parseDetectMode("ping"), /unknown Online Detection mode/);
    assert.equal(parseTarget("off", "--ping"), "0.0.0.0");
    assert.equal(parseTarget("8.8.8.8", "--ping"), "8.8.8.8");
    assert.throws(() => parseTarget("8.8.8.8,1.1.1.1", "--ping"), /one ping target per WAN/);
    assert.throws(() => parseTarget("dns.example", "--dns"), /--dns needs an IPv4 address/);
  });

  test("buildDetection keeps unchanged fields, and refuses manual mode with no target", () => {
    assert.deepEqual(buildDetection(current, { mode: "manual", ping: "8.8.8.8" }), { interface: "WAN1", mode: "manual", gateway: "8.8.8.8", dns: "0.0.0.0", enable: "on" });
    assert.throws(() => buildDetection(current, { mode: "manual" }), /manual mode needs a ping target/);
  });
});

describe("routes", () => {
  const ifaces = [
    { name: "WAN1", label: "SFP+ WAN1", alias: "Fiber" },
    { name: "WAN2", label: "WAN2", alias: null },
    { name: "LAN1", label: "LAN1", alias: null },
  ];
  const existing: StaticRoute[] = [{ id: 1, name: "office", dest: "10.0.0.0", mask: "255.0.0.0", gateway: "192.168.0.254", interface: "LAN1", alias: null, metric: "0", note: "", enabled: true, raw: {} }];

  test("buildStaticRoute stores the network address, escapes the note, and checks every field", () => {
    assert.deepEqual(buildStaticRoute({ name: "lab", dest: "10.20.30.40/16", gateway: "192.168.0.254", interface: "lan1", note: "lab net" }, ifaces, existing), {
      name: "lab", target: "10.20.0.0", netmask: "255.255.0.0", gateway: "192.168.0.254", interface: "LAN1", metric: "0", note: "lab%20net", enable: "on",
    });
    assert.throws(() => buildStaticRoute({ name: "office", dest: "10.0.0.0/8", gateway: "192.168.0.254", interface: "LAN1" }, ifaces, existing), /exists already/);
    assert.throws(() => buildStaticRoute({ name: "x", dest: "10.0.0.0/8", mask: "8", gateway: "192.168.0.254", interface: "LAN1" }, ifaces, []), /not both/);
    assert.throws(() => buildStaticRoute({ name: "x", dest: "10.0.0.0/8", gateway: "192.168.0.254", interface: "LAN1", metric: "16" }, ifaces, []), /--metric is 0 to 15/);
    assert.throws(() => buildStaticRoute({ name: "x", dest: "10.0.0.0/8", gateway: "192.168.0.254", interface: "VPN9" }, ifaces, []), /not an interface the routing pages offer/);
    assert.equal(jsUnescape(jsEscape("a b%")), "a b%");
  });

  test("buildPolicyRoute resolves names, keeps IPGROUP_LAN out of destinations, and checks the mode", () => {
    const choices = { services: ["ALL", "HTTP"], groups: ["IPGROUP_ANY", "IPGROUP_LAN"], schedules: ["Any"] };
    const wanIfaces = ifaces.filter((i) => !i.name.startsWith("LAN"));
    assert.deepEqual(buildPolicyRoute({ name: "web", wans: ["1,wan2"], service: "http", src: "ipgroup_lan" }, wanIfaces, choices, []), {
      name: "web", service_type: "HTTP", src_ipgroup: "IPGROUP_LAN", dst_ipgroup: "IPGROUP_ANY", interfaces: ["WAN1", "WAN2"], timeobj: "Any", mode: "Priority", comment: "", state: "on", index: "",
    });
    assert.throws(() => buildPolicyRoute({ name: "x", wans: ["1"], dst: "IPGROUP_LAN" }, wanIfaces, choices, []), /IPGROUP_LAN is not offered as a destination/);
    assert.throws(() => buildPolicyRoute({ name: "x", wans: [] }, wanIfaces, choices, []), /--wan needs at least one WAN/);
    assert.equal(parsePolicyMode("ONLY"), "Only");
    assert.throws(() => parsePolicyMode("strict"), /priority or only/);
  });

  test("resolveInterface takes a bare number as WAN<n>; findEntry takes a number or a name", () => {
    assert.equal(resolveInterface("2", ifaces).name, "WAN2");
    assert.equal(resolveInterface("sfp+ wan1", ifaces).name, "WAN1");
    assert.equal(resolveInterface("fiber", ifaces).name, "WAN1", "a WAN's alias");
    assert.deepEqual(buildPolicyRoute({ name: "f", wans: ["Fiber"] }, ifaces.slice(0, 2), { services: ["ALL"], groups: ["IPGROUP_ANY"], schedules: ["Any"] }, []).interfaces, "WAN1");
    assert.equal(findEntry("1", existing, "static route").name, "office");
    assert.equal(findEntry("office", existing, "static route").id, 1);
    assert.throws(() => findEntry("9", existing, "static route"), (e: unknown) => e instanceof UsageError && /no static route "9"/.test(e.message));
  });
});
