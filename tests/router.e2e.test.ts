// E2E tests against the REAL router named by the normal settings lookup (ER8411.md, "Settings";
// for a developer, ./.env.local). HARNESS.md's "no graceful degradation" applies: without router
// settings every test fails with a message saying what to set; nothing is skipped.
//
// Safety:
// - Read-only plus dry runs. Nothing here sends set, add, delete, connect or disconnect; the dry runs
//   also run under --json without --yes, so the CLI would refuse to send even if --dry-run failed.
//   The exceptions are router-side pings and one traceroute (ping 1.1.1.1 --count 2, ping --via auto,
//   trace 1.1.1.1 --via wan1), diagnostics that change no network setting (src/core/diag.ts).
// - One login: `session login` runs once in before(); everything else reuses the cached token. If the
//   login is refused, every test fails at once WITHOUT contacting the router again, because failed
//   logins count toward the router's account lockout.
// - The router's values (addresses, MACs, serial, host names) are never printed, snapshotted or written
//   to a file: assertions check structure and types, and their messages name the check, not the value.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { runAudit } from "../src/core/audit.ts";
import { balanceState } from "../src/core/balance.ts";
import { resolveSettings } from "../src/core/config.ts";
import { detections } from "../src/core/detect.ts";
import { checkFirmware, readFirmware } from "../src/core/firmware.ts";
import { readLog } from "../src/core/logs.ts";
import { stateDir } from "../src/core/paths.ts";
import { SessionStore } from "../src/core/session.ts";
import { CONNECTABLE_TYPES, listWans, routingTable, summarizeDefaultRoutes, wanList } from "../src/core/wan.ts";
import { Er8411Client } from "../src/utils/er8411-backend.ts";
import { isIpv4, removeDir, resolveCli, run, tempDir, type CliRun } from "./helpers.ts";

const CLI_BASE = resolveCli("rcli");

/** Set in before() when the suite cannot run; every test then fails with it. */
let blocked: Error | undefined;
let client: Er8411Client;
const scratch = tempDir("er8411-e2e-");
after(() => removeDir(scratch));

function ready(): void {
  if (blocked) throw blocked;
}

/** Runs the CLI as a user would: inherited environment, no cwd set. */
function cli(args: string[], timeoutMs = 60_000): Promise<CliRun> {
  return run(CLI_BASE, args, { timeoutMs });
}

async function json(args: string[], codes: number[] = [0]): Promise<{ code: number; out: any }> {
  ready();
  const r = await cli(["--json", ...args]);
  let out: any;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    // Only the exit code and the error type are shown: stdout may hold router data.
    assert.fail(`\`${args.join(" ")}\` did not print one JSON document (exit ${r.code})`);
  }
  assert.ok(codes.includes(r.code), `\`${args.join(" ")}\` exit code ${r.code}, expected ${codes.join(" or ")}; error type: ${out?.error?.type ?? "none"}`);
  assert.equal(typeof out.ok, "boolean", "the JSON envelope has ok");
  if (out.ok) assert.ok("data" in out, "a success envelope has data");
  return { code: r.code, out };
}

const ipOrNull = (v: unknown) => v === null || isIpv4(v);
const oneOf = (v: unknown, values: unknown[]) => values.includes(v);

before(async () => {
  const settings = resolveSettings();
  if (!settings.password) {
    blocked = new Error(
      "No router settings found: ER8411_PASSWORD is not set. Copy .env.local.example to .env.local in the directory the tests run from " +
        "(or set ER8411_URL, ER8411_USERNAME and ER8411_PASSWORD in the environment). The E2E tests need a real ER8411 and never skip.",
    );
    return;
  }
  client = new Er8411Client(settings, new SessionStore(stateDir()));
  const r = await cli(["--json", "session", "login"]);
  let error: { type?: string; message?: string } | undefined;
  try {
    error = JSON.parse(r.stdout).error;
  } catch {
    // reported below
  }
  if (r.code !== 0) {
    blocked = new Error(
      `session login failed (exit ${r.code}, ${error?.type ?? "no JSON"}): ${error?.message ?? r.stderr.slice(0, 200)}. ` +
        "Stopped: no further login is attempted, because failed logins count toward the router's account lockout.",
    );
  }
});

describe("core reads against the live router (in process, cached login)", () => {
  test("listWans: WAN names, ids, labels and aliases", async () => {
    ready();
    const wans = await listWans(client);
    assert.ok(wans.length >= 1, "at least one WAN");
    for (const w of wans) {
      assert.match(w.name, /^WAN\d+$/);
      assert.equal(w.name, `WAN${w.id}`);
      assert.ok(typeof w.label === "string" && w.label.length > 0, "a label");
      assert.ok(w.alias === null || (typeof w.alias === "string" && w.alias.length > 0), "an alias is a name or null");
    }
  });

  test("wanList: each WAN's link, address, default route and detection have the documented types", async () => {
    ready();
    const { wans, unavailable } = await wanList(client);
    assert.ok(Array.isArray(unavailable));
    for (const w of wans) {
      assert.ok(oneOf(w.link, ["up", "down", null]), "link is up, down or null");
      assert.ok(ipOrNull(w.ip) && ipOrNull(w.netmask) && ipOrNull(w.gateway), "ip, netmask, gateway are IPv4 or null");
      assert.ok(Array.isArray(w.dns) && w.dns.every(isIpv4), "dns is a list of IPv4 addresses");
      assert.equal(typeof w.default_route, "boolean");
      assert.ok(w.default_route_metric === null || Number.isFinite(w.default_route_metric), "metric is a number or null");
      if (w.detection) assert.ok(oneOf(w.detection.mode, ["auto", "manual", "always_on", null]), "detection mode");
    }
  });

  test("balanceState: load balancing and Link Backup rules", async () => {
    ready();
    const b = await balanceState(client);
    assert.ok(oneOf(b.load_balancing, ["on", "off", null]));
    for (const r of b.backup_rules) {
      assert.ok(Number.isInteger(r.id) && r.id >= 1);
      assert.ok(Array.isArray(r.primary) && r.primary.every((p) => /^WAN\d+$/.test(p)), "primary WAN names");
      assert.ok(r.backup === null || /^WAN\d+$/.test(r.backup), "backup WAN name");
      assert.ok(oneOf(r.mode, ["timer", "fault_one", "fault_all", null]), "mode");
      assert.ok(oneOf(r.state, ["on", "off", null]), "state");
    }
  });

  test("routingTable and summarizeDefaultRoutes: the preferred WANs hold default routes", async () => {
    ready();
    const table = await routingTable(client);
    assert.ok(table.length >= 1, "the routing table is not empty");
    for (const r of table) assert.ok(isIpv4(r.dest) && isIpv4(r.mask), "destination and mask are IPv4");
    const s = summarizeDefaultRoutes(table);
    for (const p of s.preferred) assert.ok(s.default_routes.some((d) => d.interface === p && d.metric === s.lowest_metric), "a preferred WAN holds the lowest metric");
  });

  test("detections: one entry per WAN the router lists", async () => {
    ready();
    const names = (await listWans(client)).map((w) => w.name);
    const { detections: list } = await detections(client);
    for (const d of list) {
      assert.ok(names.includes(d.wan), "a detection entry names a WAN");
      assert.ok(ipOrNull(d.ping) && ipOrNull(d.dns), "targets are IPv4 or null");
      assert.ok(oneOf(d.state, ["up", "down", null]), "verdict");
    }
  });

  test("readFirmware and checkFirmware", async () => {
    ready();
    const f = await readFirmware(client);
    assert.match(f.version, /^\d+(\.\d+)+$/);
    const c = checkFirmware(f);
    assert.equal(typeof c.up_to_date, "boolean");
    assert.ok(Array.isArray(c.upgrade_path) && Array.isArray(c.missing_fixes));
  });

  test("readLog: the newest five lines", async () => {
    ready();
    const r = await readLog(client, { limit: 5, maxPages: 1 });
    assert.ok(r.lines.length <= 5);
    for (const l of r.lines) {
      assert.match(l.time, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "router time format");
      assert.ok(typeof l.type === "string" && typeof l.level === "string" && typeof l.content === "string");
    }
    assert.ok(r.total === null || r.total >= r.lines.length);
  });

  test("runAudit: findings have the documented shape and the counts add up", async () => {
    ready();
    const a = await runAudit(client);
    for (const f of a.findings) {
      assert.match(f.id, /^[a-z0-9-]+$/);
      assert.ok(oneOf(f.severity, ["problem", "warning", "info"]));
      assert.ok(typeof f.title === "string" && typeof f.why === "string" && Array.isArray(f.fix));
      assert.ok(f.fix.every((c) => c.startsWith("rcli ")), "fixes are commands of this CLI");
    }
    assert.equal(a.counts.problem + a.counts.warning + a.counts.info, a.findings.length);
  });
});

describe("TestCLISubprocess: the CLI against the live router", () => {
  test("--help", async () => {
    ready();
    const r = await cli(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Usage: rcli/);
  });

  test("an unknown command exits 2 without contacting the router", async () => {
    const { out } = await json(["frobnicate"], [2]);
    assert.equal(out.error.type, "usage");
  });

  test("session status: the login is cached and the password is never shown", async () => {
    ready();
    const r = await cli(["--json", "session", "status"]);
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.data.cached_login, true);
    assert.equal(out.data.settings.password, "set");
    assert.ok(!r.stdout.includes(resolveSettings().password!), "the password is not in the output");
  });

  test("info: model, firmware and the unavailable list", async () => {
    const { out } = await json(["info"]);
    assert.equal(typeof out.data.model, "string");
    assert.equal(typeof out.data.firmware_version, "string");
    assert.ok(out.data.uptime_seconds === null || out.data.uptime_seconds > 0);
    assert.ok(Array.isArray(out.data.unavailable));
  });

  test("wan list and detect show name the same WANs; wan active's preferred WANs have default routes", async () => {
    const list = (await json(["wan", "list"])).out.data.wans as any[];
    assert.ok(list.length >= 1);
    for (const w of list) assert.ok(oneOf(w.link, ["up", "down", null]) && ipOrNull(w.ip) && typeof w.default_route === "boolean", "wan list field types");
    for (const w of list) assert.ok(w.alias === null || typeof w.alias === "string", "wan list carries alias");
    const names = list.map((w) => w.name);
    const det = (await json(["detect", "show"])).out.data.detections as any[];
    for (const d of det) assert.ok(names.includes(d.wan), "detect show names a WAN of wan list");
    for (const d of det) assert.equal(d.alias, list.find((w) => w.name === d.wan).alias, "detect show gives the same alias");
    const active = (await json(["wan", "active"])).out.data;
    assert.equal(typeof active.equal_metric, "boolean");
    for (const p of active.preferred) assert.ok(list.find((w) => w.name === p)?.default_route, "a preferred WAN is marked default_route in wan list");
  });

  test("balance show", async () => {
    const { out } = await json(["balance", "show"]);
    assert.ok(oneOf(out.data.load_balancing, ["on", "off", null]));
    assert.ok(Array.isArray(out.data.backup_rules) && Array.isArray(out.data.available));
  });

  test("routes table", async () => {
    const { out } = await json(["routes", "table"]);
    assert.ok(Array.isArray(out.data) && out.data.every((r: any) => isIpv4(r.dest) && typeof r.interface === "string"), "route rows");
  });

  test("logs show --limit 5", async () => {
    const { out } = await json(["logs", "show", "--limit", "5"]);
    assert.ok(out.data.lines.length <= 5);
    assert.equal(typeof out.data.scanned, "number");
  });

  test("firmware show and firmware check", async () => {
    const show = (await json(["firmware", "show"])).out.data;
    assert.match(show.version, /^\d+(\.\d+)+$/);
    const check = (await json(["firmware", "check"])).out.data;
    assert.equal(check.installed.version, show.version);
    assert.equal(typeof check.newest, "string");
  });

  test("audit: exit 0 or 3, consistent with the problem count", async () => {
    const { code, out } = await json(["audit"], [0, 3]);
    assert.equal(code === 3, out.data.counts.problem > 0, "exit 3 exactly when a problem was found");
    assert.ok(oneOf(out.data.primary.source, ["option", "link_backup", "default"]));
    for (const f of out.data.findings) assert.ok(typeof f.id === "string" && oneOf(f.severity, ["problem", "warning", "info"]) && Array.isArray(f.fix));
  });

  test("watch --duration 6: start and stop events, written to the JSON Lines log", async () => {
    const log = path.join(scratch, "watch.jsonl");
    ready();
    const r = await cli(["--json", "watch", "--duration", "6", "--log", log], 60_000);
    assert.equal(r.code, 0, `watch exit code ${r.code}`);
    const out = JSON.parse(r.stdout).data;
    assert.ok(out.summary.polls >= 1);
    assert.equal(out.events[0].type, "watch_started");
    assert.equal(out.events[out.events.length - 1].type, "watch_stopped");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n");
    assert.equal(lines.length, out.events.length, "one log line per event");
    fs.rmSync(log);
  });

  test("watch history --limit 5", async () => {
    const { out } = await json(["watch", "history", "--limit", "5"], [0]);
    assert.ok(out.data.events.length <= 5);
    for (const e of out.data.events) assert.ok(typeof e.kind === "string" && /^\d{4}-\d{2}-\d{2} /.test(e.time), "event shape");
    assert.ok(Array.isArray(out.data.outages) && Array.isArray(out.data.notes));
  });

  test("api get balance balance_global and api list", async () => {
    const get = (await json(["api", "get", "balance", "balance_global"])).out.data;
    assert.ok(oneOf(get.global_state, ["on", "off"]));
    const list = (await json(["api", "list"])).out.data;
    assert.ok(list.length > 100);
  });
});

describe("dry runs against the live router (nothing is sent)", () => {
  test("api set --dry-run of the opposite load-balancing state; the router keeps its value", async () => {
    const before = (await json(["api", "get", "balance", "balance_global"])).out.data.global_state;
    const flip = before === "on" ? "off" : "on";
    const { out } = await json(["--dry-run", "api", "set", "balance", "balance_global", "--field", `global_state=${flip}`]);
    assert.equal(out.data.dry_run, true);
    assert.equal(out.data.sent, false);
    assert.deepEqual(out.data.changes, [{ field: "global_state", from: before, to: flip }]);
    assert.equal((await json(["api", "get", "balance", "balance_global"])).out.data.global_state, before);
  });

  test("balance enable --dry-run", async () => {
    const { out } = await json(["--dry-run", "balance", "enable"]);
    assert.equal(out.data.sent, false);
  });

  test("detect set --dry-run on the first WAN", async () => {
    const first = (await json(["wan", "list"])).out.data.wans[0].name;
    const { out } = await json(["--dry-run", "detect", "set", first, "--mode", "manual", "--ping", "8.8.8.8", "--dns", "1.1.1.1"]);
    assert.equal(out.data.sent, false);
  });

  test("wan disable --dry-run: nothing sent, every WAN's link unchanged", async () => {
    const wans = (await json(["wan", "list"])).out.data.wans as any[];
    const links = wans.map((w) => w.link);
    const target = wans.find((w) => CONNECTABLE_TYPES.includes(w.connection_type)) ?? wans[0];
    const connectable = CONNECTABLE_TYPES.includes(target.connection_type);
    const { out } = await json(["--dry-run", "wan", "disable", target.name], connectable ? [0] : [2]);
    if (connectable) {
      assert.equal(out.data.dry_run, true);
      assert.equal(out.data.sent, false);
      assert.equal(out.data.affects_connectivity, true);
    } else {
      assert.match(out.error.message, /connection type/);
    }
    const after = ((await json(["wan", "list"])).out.data.wans as any[]).map((w) => w.link);
    assert.deepEqual(after, links, "link states are unchanged");
  });

  test("ping --dry-run starts nothing and lists one request per WAN that is up", async () => {
    const { out } = await json(["--dry-run", "ping", "1.1.1.1", "--count", "2"]);
    assert.equal(out.data.sent, false);
    assert.ok(out.data.requests.length >= 1, "at least one WAN is up");
    for (const r of out.data.requests) assert.equal(r.request.body.method, "start");
  });
});

describe("diagnostic runs on the live router", () => {
  test("ping 1.1.1.1 --count 2: one row per WAN", async () => {
    ready();
    const r = await cli(["--json", "ping", "1.1.1.1", "--count", "2"], 300_000);
    assert.equal(r.code, 0, `ping exit code ${r.code}`);
    const d = JSON.parse(r.stdout).data;
    assert.deepEqual([d.test, d.mode, d.target, d.target_name, d.target_source, d.count], ["ping", "every-wan", "1.1.1.1", "Cloudflare", "given", 2]);
    assert.ok(d.results.length >= 1, "at least one WAN row");
    for (const w of d.results) {
      assert.match(w.interface, /^WAN\d+$/, "row interface");
      assert.ok(["ok", "loss", "no reply", "down"].includes(w.status), "row status");
      if (!w.tested) continue;
      assert.equal(typeof w.raw, "string");
      assert.ok(Number.isInteger(w.summary.sent) && Number.isInteger(w.summary.received) && w.summary.received <= w.summary.sent, "ping summary counts");
      for (const p of w.replies) assert.ok(p.time_ms === null || p.time_ms >= 0, "reply time");
    }
  });

  test("ping --via auto --count 1 sends from the LAN and says how it found the WAN", async () => {
    ready();
    const r = await cli(["--json", "ping", "--via", "auto", "--count", "1"], 120_000);
    assert.equal(r.code, 0, `ping exit code ${r.code}`);
    const d = JSON.parse(r.stdout).data;
    assert.equal(d.mode, "auto");
    assert.equal(d.target_source, "random");
    assert.equal(d.results.length, 1);
    assert.equal(typeof d.results[0].routed_via.basis, "string");
  });

  test("ping --via <alias> --dry-run resolves a WAN's alias to that WAN", async (t) => {
    ready();
    const named = (await listWans(client)).filter((w) => w.alias);
    const alias = named.find((w) => named.filter((o) => o.alias!.toLowerCase() === w.alias!.toLowerCase()).length === 1);
    if (!alias) return t.skip("no WAN has a name of its own");
    const r = await cli(["--json", "--dry-run", "ping", "--via", alias.alias!.toUpperCase()], 60_000);
    assert.equal(r.code, 0, `ping exit code ${r.code}`);
    const d = JSON.parse(r.stdout).data;
    assert.deepEqual(d.requests.map((q: any) => [q.interface, q.alias]), [[alias.name, alias.alias]]);
  });

  test("trace 1.1.1.1 --via wan1 --max-hops 5", async () => {
    ready();
    const r = await cli(["--json", "trace", "1.1.1.1", "--via", "wan1", "--max-hops", "5"], 120_000);
    assert.equal(r.code, 0, `trace exit code ${r.code}`);
    const d = JSON.parse(r.stdout).data;
    assert.deepEqual([d.test, d.mode, d.max_hops], ["traceroute", "one-wan", 5]);
    assert.equal(d.results[0].interface, "WAN1");
    assert.ok(d.results[0].hops.length >= 1 && d.results[0].hops.length <= 5, "hop count");
    assert.ok(["reached", "not reached"].includes(d.results[0].status), "trace status");
  });
});
