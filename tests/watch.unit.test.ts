// WAN state over time (src/core/watch.ts): snapshot diffs, switch timing, log-line parsing,
// outages, router time helpers. All pure.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  diffSnapshots,
  formatRouterTime,
  measureSwitches,
  outagesFrom,
  parseLogLine,
  parseSeconds,
  parseSince,
  routerClockText,
  routerTimeMs,
  snapshotFrom,
  startEvent,
  summarizeWatch,
  wanFromLabel,
  type HistoryEvent,
  type WanState,
  type WatchEvent,
  type WatchSnapshot,
} from "../src/core/watch.ts";
import type { WanRef, WanSummary } from "../src/core/wan.ts";

const WANS: WanRef[] = [
  { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: "Fiber" },
  { name: "WAN2", id: "2", label: "SFP+ WAN2", alias: null },
  { name: "WAN5", id: "5", label: "WAN/LAN5", alias: "LTE" },
];

function state(wan: string, over: Partial<WanState> = {}): WanState {
  return { wan, label: wan, alias: null, link: "up", online: "online", default_route: true, metric: 0, ...over };
}

function snap(time: string, wans: WanState[], route: string[]): WatchSnapshot {
  return { time, wans, route_wans: route };
}

describe("snapshots", () => {
  test("snapshotFrom reads link, verdict and the lowest-metric default route", () => {
    const summary = (name: string, over: Partial<WanSummary>): WanSummary => ({
      name, id: name.slice(3), label: name, alias: null, enabled: true, link: "up", connection_type: "dhcp", ip: null, netmask: null, gateway: null, dns: [], default_route: true, default_route_metric: 0, detection: { mode: "manual", ping: null, dns: null, state: "up" }, ...over,
    });
    const s = snapshotFrom(
      [summary("WAN2", { default_route_metric: 5 }), summary("WAN1", { default_route_metric: 5 }), summary("WAN5", { default_route_metric: 9, detection: { mode: "auto", ping: null, dns: null, state: "down" } })],
      new Date("2026-11-27T10:00:00Z"),
    );
    assert.equal(s.time, "2026-11-27T10:00:00.000Z");
    assert.deepEqual(s.route_wans, ["WAN1", "WAN2"], "sorted");
    assert.equal(s.wans[2].online, "offline");
    const noMetric = snapshotFrom([summary("WAN1", { default_route_metric: null })], new Date(0));
    assert.deepEqual(noMetric.route_wans, ["WAN1"], "a default route without a metric still counts");
  });

  test("diffSnapshots: link and verdict changes, and the default route moving", () => {
    const a = snap("t1", [state("WAN1"), state("WAN2", { metric: 10 })], ["WAN1"]);
    const b = snap("t2", [state("WAN1", { link: "down", online: "offline", default_route: false }), state("WAN2", { metric: 10 })], ["WAN2"]);
    const ev = diffSnapshots(a, b);
    assert.deepEqual(ev.map((e) => e.type), ["link_down", "offline", "default_route_moved"]);
    assert.deepEqual([ev[0].from, ev[0].to, ev[0].wan], ["up", "down", "WAN1"]);
    assert.equal(ev[2].message, "default route moved from WAN1 to WAN2");
  });

  test("events name each WAN by its alias and carry the alias next to each WAN id", () => {
    const a = snap("t1", [state("WAN1", { alias: "Fiber" }), state("WAN2", { alias: "Cable", metric: 10 })], ["WAN1"]);
    const b = snap("t2", [state("WAN1", { alias: "Fiber", link: "down", default_route: false }), state("WAN2", { alias: "Cable", metric: 10 })], ["WAN2"]);
    const ev = diffSnapshots(a, b);
    assert.deepEqual([ev[0].wan, ev[0].alias, ev[0].message], ["WAN1", "Fiber", "WAN1 (Fiber) link down"]);
    assert.deepEqual([ev[1].from_aliases, ev[1].to_aliases, ev[1].message], [["Fiber"], ["Cable"], "default route moved from WAN1 (Fiber) to WAN2 (Cable)"]);
    const start = startEvent(a, "WAN1", 5);
    assert.equal(start.message, "watching every 5 s; WAN1 (Fiber) up/online, WAN2 (Cable) up/online; default route on WAN1 (Fiber)");
    assert.equal(start.primary_alias, "Fiber");
    const s = measureSwitches(ev, "WAN1");
    assert.deepEqual([s[0].route_to, s[0].route_to_aliases], [["WAN2"], ["Cable"]]);
  });

  test("a value the router did not report (null) is not a change; no change, no event", () => {
    const a = snap("t1", [state("WAN1")], ["WAN1"]);
    const b = snap("t2", [state("WAN1", { link: null, online: null })], ["WAN1"]);
    assert.deepEqual(diffSnapshots(a, b), []);
    assert.deepEqual(diffSnapshots(a, a), []);
    assert.equal(diffSnapshots(a, snap("t2", [state("WAN1")], []))[0].message, "default route moved from WAN1 to no WAN");
  });

  test("startEvent describes the first poll", () => {
    const e = startEvent(snap("t0", [state("WAN1"), state("WAN2", { link: null, online: null })], ["WAN1"]), "WAN1", 5);
    assert.equal(e.type, "watch_started");
    assert.equal(e.message, "watching every 5 s; WAN1 up/online, WAN2 ?/?; default route on WAN1");
  });
});

describe("switch timing", () => {
  const ev = (time: string, type: WatchEvent["type"], extra: Partial<WatchEvent> = {}): WatchEvent => ({ time, type, message: type, ...extra });

  test("failover runs from the primary going down to the route leaving it; failback from its return to the route coming back", () => {
    const events = [
      ev("2026-11-27T10:00:00.000Z", "link_down", { wan: "WAN1" }),
      ev("2026-11-27T10:00:02.000Z", "offline", { wan: "WAN1" }),
      ev("2026-11-27T10:00:31.500Z", "default_route_moved", { from: ["WAN1"], to: ["WAN2"] }),
      ev("2026-11-27T10:05:00.000Z", "link_up", { wan: "WAN1" }),
      ev("2026-11-27T10:05:10.000Z", "default_route_moved", { from: ["WAN2"], to: ["WAN1", "WAN2"] }),
    ];
    const s = measureSwitches(events, "WAN1");
    assert.deepEqual(
      s.map((x) => [x.kind, x.trigger, x.seconds, x.route_to]),
      [
        ["failover", "link_down", 31.5, ["WAN2"]],
        ["failback", "link_up", 10, ["WAN1", "WAN2"]],
      ],
    );
  });

  test("a route that never moved leaves seconds null; another WAN's events are ignored", () => {
    const s = measureSwitches([ev("2026-11-27T10:00:00Z", "offline", { wan: "WAN2" }), ev("2026-11-27T10:00:01Z", "offline", { wan: "WAN1" })], "WAN1");
    assert.equal(s.length, 1);
    assert.equal(s[0].seconds, null);
    assert.equal(s[0].route_moved_at, null);
  });

  test("summarizeWatch counts changes by type, leaving out start and stop", () => {
    const events = [ev("a", "watch_started"), ev("b", "link_down", { wan: "WAN2" }), ev("c", "link_up", { wan: "WAN2" }), ev("d", "poll_failed"), ev("e", "watch_stopped")];
    const s = summarizeWatch(events, "WAN1", 10, 1);
    assert.deepEqual({ ...s, switches: undefined }, { started_at: "a", stopped_at: "e", polls: 10, failed_polls: 1, events: 3, by_type: { link_down: 1, link_up: 1, poll_failed: 1 }, switches: undefined });
  });

  test("parseSeconds enforces the minimum", () => {
    assert.equal(parseSeconds("2.5", "--interval", 2), 2.5);
    assert.throws(() => parseSeconds("1", "--interval", 2), /--interval takes seconds, 2 or more; got "1"/);
    assert.throws(() => parseSeconds("soon", "--duration", 1), /--duration/);
  });
});

describe("log lines", () => {
  const line = (type: string, content: string, level = "INFO") => ({ time: "2026-11-27 10:00:00", type, level, content });
  const parse = (type: string, content: string) => parseLogLine(line(type, content), WANS);

  test("wanFromLabel: the label, the name, or the label's trailing number", () => {
    assert.equal(wanFromLabel("SFP+ WAN1", WANS), "WAN1");
    assert.equal(wanFromLabel("wan/lan5", WANS), "WAN5");
    assert.equal(wanFromLabel("WAN2", WANS), "WAN2");
    assert.equal(wanFromLabel("SFP WAN7", WANS), "WAN7", "an unknown label still names its WAN");
    assert.equal(wanFromLabel("LAN1", WANS), null);
  });

  test("DHCP: obtained (with address and gateway), released, renewed, lease expired, discover timeout, failed", () => {
    const got = parse("DHCP_CLIENT", "SFP+ WAN1: DHCP client getting IP succeeded. (IP-Address=203.0.113.10, Mask=255.255.255.0, Gateway=203.0.113.1)")!;
    assert.deepEqual([got.kind, got.wan, got.label, got.alias, got.ip, got.gateway], ["dhcp_obtained", "WAN1", "SFP+ WAN1", "Fiber", "203.0.113.10", "203.0.113.1"]);
    assert.equal(parse("DHCP_CLIENT", "SFP+ WAN2: DHCP client lease expired. Began renewing the lease.")!.alias, null, "a WAN without an alias");
    assert.equal(parse("DHCP_CLIENT", "WAN/LAN5: DHCP client releasing IP address succeeded. (IP-Address=198.51.100.20)")!.kind, "dhcp_released");
    assert.equal(parse("DHCP_CLIENT", "SFP+ WAN2: DHCP client renewing IP succeeded. (IP-Address=198.51.100.21)")!.kind, "dhcp_renewed");
    assert.equal(parse("DHCP_CLIENT", "SFP+ WAN2: DHCP client lease expired. Began renewing the lease.")!.kind, "dhcp_lease_expired");
    assert.equal(parse("DHCP_CLIENT", "SFP+ WAN2: DHCP client sending DHCP-DISCOVERY timeout.")!.kind, "dhcp_discover_timeout");
    const failed = parse("DHCP_CLIENT", "[00:00:00:00:00:02] failed to obtain the IP address for SFP+ WAN2 because no response from the server.")!;
    assert.deepEqual([failed.kind, failed.wan, failed.mac], ["dhcp_failed", "WAN2", "00:00:00:00:00:02"]);
  });

  test("link up/down and online/offline (the router's ONLINE_DECTION spelling)", () => {
    const down = parse("LOGGER", "[SFP+ WAN1] of [00:00:00:00:00:01] is down.")!;
    assert.deepEqual([down.kind, down.wan, down.mac], ["link_down", "WAN1", "00:00:00:00:00:01"]);
    assert.equal(parse("LOGGER", "[WAN/LAN5] of [00:00:00:00:00:05] is up.")!.kind, "link_up");
    assert.equal(parse("ONLINE_DECTION", "[00:00:00:00:00:01]: The online detection result of [SFP+ WAN1] was offline.")!.kind, "offline");
    assert.equal(parse("ONLINE_DECTION", "[00:00:00:00:00:01]: The online detection result of [SFP+ WAN1] was online.")!.kind, "online");
  });

  test("web logins and logouts carry the client address; other web lines are web_other", () => {
    const login = parse("WEB", "192.168.0.100 logged into the web interface successfully.")!;
    assert.deepEqual([login.kind, login.client_ip, login.wan], ["web_login", "192.168.0.100", null]);
    assert.equal(parse("WEB", "192.168.0.100 logged out from the web interface.")!.client_ip, "192.168.0.100");
    assert.equal(parse("WEB", "Session timed out.")!.kind, "web_other");
  });

  test("an unknown line naming a WAN label is wan_other; DHCP server lines and unrelated lines are null", () => {
    assert.equal(parse("PPPOE", "SFP+ WAN2 PPPoE session terminated.")!.kind, "wan_other");
    assert.equal(parse("DHCP_SERVER", "Assigned 192.168.0.100 on SFP+ WAN1 side."), null);
    assert.equal(parse("SYSTEM", "NTP time synchronized."), null);
  });
});

describe("outages and router time", () => {
  const h = (time: string, kind: HistoryEvent["kind"], wan: string | null = "WAN1"): HistoryEvent => ({ time, kind, wan, label: wan, alias: wan === "WAN1" ? "Fiber" : null, type: "T", level: "INFO", message: kind });

  test("an outage runs from the first down or offline to the next online", () => {
    const o = outagesFrom([
      h("2026-11-27 10:01:00", "link_down"),
      h("2026-11-27 10:01:05", "offline"),
      h("2026-11-27 10:02:00", "offline", "WAN2"),
      h("2026-11-27 10:03:00", "link_up"),
      h("2026-11-27 10:03:10", "online"),
      h("2026-11-27 10:04:00", "web_login", null),
    ]);
    assert.deepEqual(o, [
      { wan: "WAN1", label: "WAN1", alias: "Fiber", down_at: "2026-11-27 10:01:00", online_at: "2026-11-27 10:03:10", seconds: 130 },
      { wan: "WAN2", label: "WAN2", alias: null, down_at: "2026-11-27 10:02:00", online_at: null, seconds: null },
    ]);
  });

  test("routerTimeMs and formatRouterTime round-trip; bad text is NaN", () => {
    const t = "2026-11-27 23:59:58";
    assert.equal(formatRouterTime(routerTimeMs(t)), t);
    assert.equal(routerTimeMs("2026-11-27T10:00"), Date.UTC(2026, 10, 27, 10, 0, 0));
    assert.ok(Number.isNaN(routerTimeMs("yesterday")));
  });

  test("routerClockText turns {date: MM/DD/YYYY, time} into log time text", () => {
    assert.equal(routerClockText({ date: "1/5/2026", time: "7:08:09" }), "2026-01-05 07:08:09");
    assert.equal(routerClockText({ date: "2026-01-05", time: "07:08:09" }), null);
    assert.equal(routerClockText(null), null);
  });

  test("parseSince: date, date and time, clock time (today on the router), durations", () => {
    const now = "2026-11-27 10:10:00";
    assert.equal(parseSince("2026-11-26", now), "2026-11-26 00:00:00");
    assert.equal(parseSince("2026-11-26T9:05", now), "2026-11-26 09:05:00");
    assert.equal(parseSince("8:30", now), "2026-11-27 08:30:00");
    assert.equal(parseSince("90s", now), "2026-11-27 10:08:30");
    assert.equal(parseSince("30m", now), "2026-11-27 09:40:00");
    assert.equal(parseSince("2h", now), "2026-11-27 08:10:00");
    assert.equal(parseSince("1day", now), "2026-11-26 10:10:00");
    assert.throws(() => parseSince("last tuesday", now), /--since takes/);
  });
});
