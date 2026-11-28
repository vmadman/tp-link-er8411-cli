// The CLI as a subprocess (`node src/cli.ts`) against the fake router: reads, writes with --yes,
// dry runs, exit codes, the REPL, and live failover timing.
//
// Each command runs from a new temporary working directory, with every ER8411_* setting in the
// environment and the state and config directories pointed at temporary directories, so it tests
// the working tree and can never read ./.env.local or reach a real router.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { FakeRouter, type FakeRouter as FakeRouterType } from "./fake-router.ts";
import { parseJson, REPO_ROOT, removeDir, run, SOURCE_CLI, tempDir, type CliRun } from "./helpers.ts";

const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string };
const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

let router: FakeRouterType;
let home: string;
beforeEach(async () => {
  router = await FakeRouter.start();
  home = tempDir("er8411-cli-test-");
  dirs.push(home);
  for (const d of ["work", "state", "config"]) fs.mkdirSync(path.join(home, d));
});
afterEach(async () => router.close());

function env(password = router.password): NodeJS.ProcessEnv {
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("ER8411_") && !k.startsWith("XDG_")));
  return {
    ...base,
    ER8411_URL: router.url,
    ER8411_USERNAME: router.username,
    ER8411_PASSWORD: password,
    ER8411_VERIFY_TLS: "false",
    ER8411_TIMEOUT: "10",
    XDG_STATE_HOME: path.join(home, "state"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    NO_COLOR: "1",
  };
}

function cli(args: string[], o: { password?: string; input?: string; timeoutMs?: number } = {}): Promise<CliRun> {
  return run([process.execPath, SOURCE_CLI], args, { env: env(o.password), cwd: path.join(home, "work"), input: o.input, timeoutMs: o.timeoutMs });
}

async function json(args: string[], code = 0): Promise<any> {
  const r = await cli(["--json", ...args]);
  assert.equal(r.code, code, `exit code of ${args.join(" ")}; stdout: ${r.stdout.slice(0, 400)} stderr: ${r.stderr.slice(0, 400)}`);
  return parseJson(r);
}

describe("basics", () => {
  test("--help lists the command groups; --version prints the package version", async () => {
    const h = await cli(["--help"]);
    assert.equal(h.code, 0);
    for (const g of ["session", "info", "wan", "balance", "detect", "routes", "ping", "trace", "audit", "firmware", "watch", "logs", "api"]) assert.match(h.stdout, new RegExp(`\\b${g}\\b`), g);
    const v = await cli(["--version"]);
    assert.equal(v.stdout.trim(), PKG.version);
  });

  test("an unknown command exits 2 with a JSON usage error", async () => {
    const out = await json(["frobnicate"], 2);
    assert.equal(out.ok, false);
    assert.equal(out.error.type, "usage");
    assert.match(out.error.message, /unknown command 'frobnicate'/);
  });

  test("an unknown option exits 2 with a JSON usage error", async () => {
    const out = await json(["wan", "list", "--bogus"], 2);
    assert.equal(out.error.type, "usage");
    assert.equal(out.error.commander_code, "commander.unknownOption");
  });

  test("session status shows the settings without the password and does not contact the router", async () => {
    const r = await cli(["--json", "session", "status"]);
    assert.equal(r.code, 0);
    const out = parseJson(r);
    assert.equal(out.data.settings.password, "set");
    assert.equal(out.data.settings.url, router.url);
    assert.equal(out.data.cached_login, false);
    assert.ok(!r.stdout.includes(router.password));
    assert.equal(router.loginAttempts, 0);
  });

  test("session login logs in once; later commands reuse the cached token", async () => {
    const login = await json(["session", "login"]);
    assert.equal(login.data.logged_in, true);
    await json(["wan", "list"]);
    await json(["balance", "show"]);
    assert.equal(router.loginAttempts, 1);
    const status = await json(["session", "status"]);
    assert.equal(status.data.cached_login, true);
  });

  test("an expired cached token causes exactly one fresh login", async () => {
    await json(["session", "login"]);
    router.expireTokens();
    await json(["wan", "list"]);
    assert.equal(router.loginAttempts, 2);
  });

  test("a wrong password exits 2 after exactly one login attempt, naming the lockout", async () => {
    const r = await cli(["--json", "wan", "list"], { password: "wrong-placeholder" });
    assert.equal(r.code, 2);
    const out = parseJson(r);
    assert.equal(out.error.type, "login_refused");
    assert.equal(out.error.error_code, "700");
    assert.match(out.error.message, /lockout/);
    assert.equal(router.loginAttempts, 1);
    assert.ok(!r.stdout.includes("wrong-placeholder") && !r.stderr.includes("wrong-placeholder"));
  });

  test("a router API error exits 1 with the error code", async () => {
    const out = await json(["api", "get", "status", "router"], 1);
    assert.equal(out.error.type, "api");
    assert.equal(out.error.error_code, "1014");
  });

  test("the REPL runs one command per line with one login, then quits", async () => {
    const r = await cli(["--json"], { input: "session status\nwan list\n# a comment\nquit\n" });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /"cached_login"/);
    assert.match(r.stdout, /"wans"/);
    assert.equal(router.loginAttempts, 1);
  });
});

describe("reads", () => {
  test("wan list and wan active agree on which WAN carries traffic", async () => {
    const list = await json(["wan", "list"]);
    const active = await json(["wan", "active"]);
    assert.deepEqual(list.data.wans.map((w: any) => [w.name, w.link, w.default_route, w.default_route_metric]), [
      ["WAN1", "up", true, 0],
      ["WAN2", "up", true, 10],
    ]);
    assert.deepEqual(active.data.preferred, ["WAN1"]);
    assert.equal(active.data.equal_metric, false);
    const table = await json(["routes", "table"]);
    assert.ok(table.data.some((r: any) => r.dest === "0.0.0.0" && r.interface === "WAN1" && r.metric === 0));
  });

  test("wan show resolves a label", async () => {
    const out = await json(["wan", "show", "sfp+ wan1"]);
    assert.equal(out.data.wan.name, "WAN1");
    assert.equal(out.data.wan.config.mtu, 1500);
  });

  test("balance show, detect show, logs show, firmware check", async () => {
    const b = await json(["balance", "show"]);
    assert.equal(b.data.load_balancing, "on");
    assert.deepEqual(b.data.backup_rules.map((r: any) => [r.id, r.primary, r.backup, r.mode]), [[1, ["WAN1"], "WAN2", "fault_all"]]);
    const d = await json(["detect", "show", "wan2"]);
    assert.deepEqual(d.data.detections.map((x: any) => [x.wan, x.mode, x.state]), [["WAN2", "manual", "up"]]);
    const l = await json(["logs", "show", "--limit", "3", "--type", "logger,online_dection"]);
    assert.equal(l.data.lines.length, 3);
    assert.ok(l.data.lines.every((x: any) => ["LOGGER", "ONLINE_DECTION"].includes(x.type)));
    const f = await json(["firmware", "check"]);
    assert.equal(f.data.up_to_date, true);
  });

  test("info lists a source the router lacks under unavailable instead of failing", async () => {
    const out = await json(["info"]);
    assert.equal(out.data.model, "ER8411");
    assert.equal(out.data.uptime_seconds, router.uptime);
    assert.deepEqual(out.data.cpu_percent, { core1: 5, core2: 7 });
    assert.deepEqual(out.data.unavailable.map((u: any) => [u.endpoint, u.error_code]), [["status?form=temperature", "1014"]]);
  });

  test("api list and api show read the catalog without the router", async () => {
    const list = await json(["api", "list", "--module", "balance"]);
    assert.ok(list.data.some((e: any) => e.form === "line_backup"));
    const show = await json(["api", "show", "balance", "balance_global"]);
    assert.deepEqual(show.data.fields, ["global_state"]);
    assert.equal(router.loginAttempts, 0);
  });
});

describe("WAN names (the Host Name of each DHCP WAN)", () => {
  test("wan list: a name column after the WAN id, and alias next to each WAN in --json", async () => {
    const r = await cli(["wan", "list"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /wan +│ name +│ label/);
    assert.match(r.stdout, /WAN1 +│ Fiber +│ SFP\+ WAN1/);
    assert.match(r.stdout, /WAN2 +│ Cable +│ WAN2/);
    const out = await json(["wan", "list"]);
    assert.deepEqual(out.data.wans.map((w: any) => [w.name, w.alias]), [["WAN1", "Fiber"], ["WAN2", "Cable"]]);
  });

  test("without any name the column is left out, and --json says alias null", async () => {
    for (const w of router.state.wans) w.hostname = "";
    const r = await cli(["wan", "list"]);
    assert.match(r.stdout, /wan +│ label/);
    assert.doesNotMatch(r.stdout, /│ name/);
    assert.deepEqual((await json(["wan", "active"])).data.default_routes.map((d: any) => d.alias), [null, null]);
  });

  test("a name is accepted wherever a WAN is, says what it resolved to, and is cached between commands", async () => {
    const r = await cli(["ping", "8.8.8.8", "--via", "cable", "--count", "2"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /cable -> WAN2 \(Cable\)/);
    assert.match(r.stdout, /WAN2 +│ Cable +│ WAN2 +│/);
    const reads = router.calls("interface_wan", "wanconfig", "get").length;
    const out = await json(["ping", "8.8.8.8", "--via", "CABLE", "--count", "2"]);
    assert.deepEqual(out.data.results.map((x: any) => [x.interface, x.alias]), [["WAN2", "Cable"]]);
    assert.equal(router.calls("interface_wan", "wanconfig", "get").length, reads, "the names came from the cache");
    assert.equal((await json(["detect", "show", "fiber"])).data.detections[0].wan, "WAN1");
    assert.equal((await json(["audit", "--primary", "Fiber"], 0)).data.primary.alias, "Fiber");
  });

  test("a name two WANs share is refused, naming both", async () => {
    router.state.wans[1].hostname = "fiber";
    const out = await json(["wan", "show", "Fiber"], 2);
    assert.equal(out.error.message, '"Fiber" names 2 WANs: WAN1 (Fiber) and WAN2 (fiber); give one as WAN1 or WAN2');
  });

  test("a failed name read leaves the names out and the command works", async () => {
    router.overrides.set("interface_wan?form=wanconfig", () => ({ error_code: 1014 }));
    const out = await json(["wan", "list"]);
    assert.deepEqual(out.data.wans.map((w: any) => [w.name, w.alias]), [["WAN1", null], ["WAN2", null]]);
  });

  test("balance, logs and watch history show the names", async () => {
    const b = await cli(["balance", "show"]);
    assert.match(b.stdout, /WANs offered +WAN1 \(Fiber\), WAN2 \(Cable\)/);
    assert.match(b.stdout, /1 +│ WAN1 \(Fiber\) +│ WAN2 \(Cable\) +│ fault_all/);
    const bj = await json(["balance", "show"]);
    assert.deepEqual([bj.data.backup_rules[0].primary_aliases, bj.data.backup_rules[0].backup_alias], [["Fiber"], "Cable"]);
    const l = await cli(["logs", "show", "--limit", "8"]);
    assert.match(l.stdout, /\[SFP\+ WAN1 \(Fiber\)\] of \[00:00:00:00:00:01\] is up\./);
    assert.match(l.stdout, /WAN2 \(Cable\): DHCP client renewing IP succeeded/);
    const lj = await json(["logs", "show", "--limit", "8"]);
    assert.deepEqual(lj.data.lines.slice(0, 3).map((x: any) => [x.wan, x.alias]), [[null, null], ["WAN1", "Fiber"], ["WAN1", "Fiber"]]);
    const h = await cli(["watch", "history"]);
    assert.match(h.stdout, /router time +│ wan +│ name +│ event/);
    assert.match(h.stdout, /10:01:00 │ WAN1 +│ Fiber +│ link_down/);
  });
});

describe("workflow: rebuild WAN outage history from the log", () => {
  test("watch history: events oldest first, renewals left out, the outage timed", async () => {
    const out = await json(["watch", "history"]);
    assert.deepEqual(out.data.events.map((e: any) => [e.time.slice(11), e.kind, e.wan]), [
      ["10:00:00", "dhcp_obtained", "WAN2"],
      ["10:01:00", "link_down", "WAN1"],
      ["10:01:05", "offline", "WAN1"],
      ["10:03:00", "link_up", "WAN1"],
      ["10:03:10", "online", "WAN1"],
      ["10:05:00", "web_login", null],
    ]);
    assert.deepEqual(out.data.outages, [{ wan: "WAN1", label: "SFP+ WAN1", alias: "Fiber", down_at: "2026-11-27 10:01:00", online_at: "2026-11-27 10:03:10", seconds: 130 }]);
    assert.deepEqual(out.data.notes, []);
  });

  test("--renewals adds the DHCP renewal, --no-web drops the login, --since uses the router clock", async () => {
    const all = await json(["watch", "history", "--renewals", "--no-web"]);
    const kinds = all.data.events.map((e: any) => e.kind);
    assert.ok(kinds.includes("dhcp_renewed"));
    assert.ok(!kinds.includes("web_login"));
    const recent = await json(["watch", "history", "--since", "10m"]);
    assert.equal(recent.data.router_clock, "2026-11-27 10:10:00");
    assert.equal(recent.data.since, "2026-11-27 10:00:00");
    assert.equal(recent.data.events[0].time, "2026-11-27 10:00:00");
  });
});

describe("workflow: read-modify-write a setting with dry run", () => {
  test("api set --dry-run sends nothing", async () => {
    const out = await json(["--dry-run", "api", "set", "balance", "balance_global", "--field", "global_state=off"]);
    assert.equal(out.data.dry_run, true);
    assert.equal(out.data.sent, false);
    assert.deepEqual(out.data.changes, [{ field: "global_state", from: "on", to: "off" }]);
    assert.deepEqual(router.writes(), []);
  });

  test("api set under --json without --yes exits 2 and sends nothing", async () => {
    const out = await json(["api", "set", "balance", "balance_global", "--field", "global_state=off"], 2);
    assert.match(out.error.message, /needs --yes/);
    assert.deepEqual(router.writes(), []);
  });

  test("api set --yes sends the complete record and verifies the read-back", async () => {
    const out = await json(["--yes", "api", "set", "balance", "balance_basic", "--field", "special_state=on"]);
    assert.equal(out.data.verified, true);
    assert.deepEqual(router.writes(), [{ module: "balance", form: "balance_basic", method: "set", params: { special_state: "on", balance_state: "off" } }]);
  });

  test("api set refuses an unknown field and lists the record's fields", async () => {
    const out = await json(["--yes", "api", "set", "balance", "balance_global", "--field", "nope=1"], 2);
    assert.match(out.error.message, /no field "nope"; its fields are: global_state/);
    assert.deepEqual(router.writes(), []);
  });

  test("api call with a write method obeys --dry-run", async () => {
    const out = await json(["--dry-run", "api", "call", "interface_wan", "disconnect", "set", "--params", '{"wan_id":"2"}']);
    assert.equal(out.data.sent, false);
    assert.deepEqual(router.writes(), []);
  });
});

describe("writes that affect connectivity", () => {
  test("wan disable --dry-run sends nothing and the link stays up", async () => {
    const out = await json(["--dry-run", "wan", "disable", "wan2"]);
    assert.equal(out.data.dry_run, true);
    assert.equal(out.data.affects_connectivity, true);
    assert.equal(out.data.link_before, "up");
    assert.deepEqual(router.writes(), []);
    assert.equal(router.state.wans[1].link, true);
  });

  test("wan disable and wan enable with --yes press Disconnect and Connect and wait for the link", async () => {
    const off = await json(["--yes", "wan", "disable", "wan2", "--wait", "3"]);
    assert.deepEqual([off.data.wanted, off.data.link, off.data.verified], ["down", "down", true]);
    const on = await json(["--yes", "wan", "enable", "2", "--wait", "3"]);
    assert.deepEqual([on.data.wanted, on.data.link, on.data.verified], ["up", "up", true]);
    assert.deepEqual(router.writes(), [
      { module: "interface_wan", form: "disconnect", method: "set", params: { wan_id: "2" } },
      { module: "interface_wan", form: "connect", method: "set", params: { wan_id: "2" } },
    ]);
  });

  test("wan disable without --yes under --json exits 2; a static WAN has no Disconnect", async () => {
    await json(["wan", "disable", "wan2"], 2);
    router.state.wans[1].proto = "static";
    const out = await json(["--yes", "wan", "disable", "wan2"], 2);
    assert.match(out.error.message, /connection type "static"/);
    assert.deepEqual(router.writes(), []);
  });

  test("balance enable --dry-run sends nothing; --yes sends the record and verifies it", async () => {
    router.state.balanceGlobal.global_state = "off";
    const dry = await json(["--dry-run", "balance", "enable"]);
    assert.deepEqual([dry.data.dry_run, dry.data.sent], [true, false]);
    assert.deepEqual(router.writes(), []);
    const done = await json(["--yes", "balance", "enable"]);
    assert.equal(done.data.verified, true);
    assert.deepEqual(router.writes(), [{ module: "balance", form: "balance_global", method: "set", params: { global_state: "on" } }]);
    const again = await json(["--yes", "balance", "enable"]);
    assert.equal(again.data.sent, false, "already on: nothing to send");
  });

  test("detect set edits the WAN's entry the way the web page does", async () => {
    const out = await json(["--yes", "detect", "set", "wan1", "--mode", "auto"]);
    assert.equal(out.data.verified, true);
    const [w] = router.writes();
    assert.deepEqual(w.params, {
      index: 0,
      old: { interface: "WAN1", mode: "manual", gateway: "8.8.8.8", dns: "1.1.1.1", state: "up", t_label: "SFP+ WAN1" },
      new: { interface: "WAN1", mode: "auto", gateway: "8.8.8.8", dns: "1.1.1.1", enable: "on" },
      key: "key-0",
    });
  });

  test("balance backup add --dry-run validates the rule and sends nothing", async () => {
    const out = await json(["--dry-run", "balance", "backup", "add", "--primary", "wan1", "--backup", "wan2"], 2);
    assert.match(out.error.message, /already belongs to Link Backup rule 1/);
    router.state.lineBackup = [];
    const ok = await json(["--dry-run", "balance", "backup", "add", "--primary", "wan1", "--backup", "wan2"]);
    assert.deepEqual(ok.data.request.body.params, { index: 0, old: "add", new: { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_all", state: "on" }, key: "add" });
    assert.deepEqual(router.writes(), []);
  });
});

describe("workflow: audit a misconfigured failover setup and preview the fixes", () => {
  test("a healthy setup exits 0 with only notes", async () => {
    const out = await json(["audit"]);
    assert.equal(out.data.counts.problem, 0);
    assert.deepEqual(out.data.findings.map((f: any) => f.id), ["standalone-failback"]);
  });

  test("load balancing off, a WAN outside every rule and Auto detection: exit 3 with fixes; the first fix's dry run sends nothing", async () => {
    const s = router.state;
    s.wans.push({ id: "3", label: "WAN3", proto: "dhcp", link: true, online: true, ip: "198.51.100.30", netmask: "255.255.255.0", gateway: "198.51.100.1", dns1: "198.51.100.53", dns2: "0.0.0.0", metric: 20 });
    s.detection.push({ interface: "WAN3", t_label: "WAN3", mode: "manual", gateway: "8.8.8.8", dns: "1.1.1.1", index: 2 });
    s.lineBackup = [{ master_iface: "WAN1", slave_iface: "WAN3", mode: "fault_all", timeobj: "--", state: "on" }];
    s.balanceGlobal.global_state = "off";
    s.detection[0].mode = "auto";
    const r = await cli(["--json", "audit"]);
    assert.equal(r.code, 3);
    const out = parseJson(r);
    const byId = (id: string) => out.data.findings.find((f: any) => f.id === id);
    assert.equal(out.data.primary.wan, "WAN1");
    assert.equal(byId("load-balancing-off").severity, "problem");
    assert.equal(byId("wan-outside-link-backup").wan, "WAN2");
    assert.equal(byId("detection-auto").wan, "WAN1");
    assert.deepEqual(router.writes(), [], "audit changes nothing");
    const fix = byId("load-balancing-off").fix[0] as string;
    assert.equal(fix, "rcli balance enable");
    const dry = await json(["--dry-run", ...fix.split(" ").slice(1)]);
    assert.equal(dry.data.sent, false);
    assert.deepEqual(router.writes(), []);
  });
});

describe("workflow: ping and trace through each WAN", () => {
  test("ping with no target picks a known address and pings through every WAN, down ones listed", async () => {
    router.state.wans[1].link = false;
    const out = await json(["ping", "--count", "1"]);
    assert.equal(out.data.mode, "every-wan");
    assert.equal(out.data.target_source, "random");
    assert.equal(typeof out.data.target_name, "string");
    assert.deepEqual(out.data.results.map((r: any) => [r.interface, r.tested, r.status]), [["WAN1", true, "ok"], ["WAN2", false, "down"]]);
    const starts = router.calls("diagnostic", "diag", "start");
    assert.deepEqual(starts.map((c: any) => [c.params.iface, c.params.ipaddr]), [["WAN1", out.data.target]]);
    assert.equal(typeof out.data.results[0].raw, "string");
  });

  test("ping --via wan1 runs start and continue through WAN1 and names a known target", async () => {
    const out = await json(["ping", "1.1.1.1", "--via", "wan1", "--count", "2"]);
    assert.equal(out.data.mode, "one-wan");
    assert.deepEqual([out.data.target, out.data.target_name, out.data.target_source], ["1.1.1.1", "Cloudflare", "given"]);
    assert.equal(out.data.results.length, 1);
    assert.equal(out.data.results[0].interface, "WAN1");
    assert.deepEqual([out.data.results[0].summary.sent, out.data.results[0].summary.received], [2, 2]);
    assert.deepEqual(router.calls("diagnostic", "diag").map((c) => c.method), ["start", "continue"]);
  });

  test("ping --via auto sends from the LAN and says which WAN the routing table chose", async () => {
    const out = await json(["ping", "example.com", "--via", "auto", "--count", "1"]);
    assert.equal(out.data.mode, "auto");
    assert.equal(out.data.target_name, null);
    assert.equal(out.data.results[0].interface, "LAN1");
    assert.equal(out.data.results[0].routed_via.interface, "WAN1", "WAN1 has the lowest default-route metric");
  });

  test("--dry-run starts nothing and lists one request per WAN that is up", async () => {
    const out = await json(["--dry-run", "ping", "8.8.8.8"]);
    assert.equal(out.data.sent, false);
    assert.deepEqual(out.data.requests.map((r: any) => r.request.body.params), [
      { type: "0", ipaddr: "8.8.8.8", iface: "WAN1", count: "4", pktsize: "64" },
      { type: "0", ipaddr: "8.8.8.8", iface: "WAN2", count: "4", pktsize: "64" },
    ]);
    assert.deepEqual(router.calls("diagnostic", "diag"), []);
  });

  test("human ping output: one row per WAN, rounded times, the target named", async () => {
    router.state.wans[1].link = false;
    const r = await cli(["ping", "8.8.8.8", "--count", "4"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Ping 8\.8\.8\.8 \(Google\), 4 packets per WAN/);
    assert.match(r.stdout, /WAN1 .*│ 11\.5 ms .*│ 10\.5–13\.5 ms .*│ 0% .*│ ok/);
    assert.match(r.stdout, /WAN2 .*│ down/);
    assert.doesNotMatch(r.stdout, /skipped/);
  });

  test("trace parses the hops per WAN and reports whether the target was reached", async () => {
    const out = await json(["trace", "1.1.1.1", "--max-hops", "3"]);
    assert.equal(out.data.test, "traceroute");
    assert.deepEqual(out.data.results.map((r: any) => [r.interface, r.status]), [["WAN1", "reached"], ["WAN2", "reached"]]);
    assert.deepEqual(out.data.results[0].hops.map((h: any) => h.hop), [1, 2, 3]);
    const alias = await json(["traceroute", "1.1.1.1", "--via", "2", "--max-hops", "3"]);
    assert.deepEqual(alias.data.results.map((r: any) => r.interface), ["WAN2"]);
  });

  test("with no WAN up, ping lists them all as down and exits 1", async () => {
    for (const w of router.state.wans) w.link = false;
    const out = await json(["ping"], 1);
    assert.ok(out.data.results.every((r: any) => r.status === "down"));
    assert.deepEqual(router.calls("diagnostic", "diag"), []);
  });
});

describe("workflow: time a failover live", () => {
  test("watch logs link_down and the default route moving, and times the failover", async () => {
    const log = path.join(home, "watch.jsonl");
    const pending = cli(["--json", "watch", "--interval", "2", "--duration", "7", "--primary", "wan1", "--log", log], { timeoutMs: 30_000 });
    // Take WAN1's link down shortly after the first poll has read the routing table.
    const deadline = Date.now() + 15_000;
    while (router.calls("routing", "system_routetbl").length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    router.state.wans[0].link = false;
    const r = await pending;
    assert.equal(r.code, 0, r.stderr);
    const out = parseJson(r);
    const types = out.data.events.map((e: any) => e.type);
    assert.equal(types[0], "watch_started");
    assert.equal(types[types.length - 1], "watch_stopped");
    assert.ok(types.includes("link_down"), types.join(","));
    const moved = out.data.events.find((e: any) => e.type === "default_route_moved");
    assert.deepEqual([moved.from, moved.to], [["WAN1"], ["WAN2"]]);
    assert.equal(out.data.summary.switches[0].kind, "failover");
    assert.equal(typeof out.data.summary.switches[0].seconds, "number");
    const lines = fs.readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, out.data.events.length, "every event is in the JSON Lines log");
    assert.deepEqual(router.writes(), []);
  });
});
