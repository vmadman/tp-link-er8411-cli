// WAN names, the default-route summary (src/core/wan.ts), and the WAN reads against the fake router.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { UsageError } from "../src/core/errors.ts";
import {
  ALIAS_TTL_MS,
  aliasCacheFile,
  aliasOf,
  annotateWans,
  connectWaitSeconds,
  isDefaultRoute,
  labelOf,
  listWans,
  resolveWan,
  resolveWans,
  routingTable,
  summarizeDefaultRoutes,
  wanAliases,
  wanDetail,
  wanList,
  wansMentioned,
  wanText,
  wanTextOf,
  type Route,
  type WanRef,
} from "../src/core/wan.ts";
import { testClient } from "./context.ts";
import { FakeRouter } from "./fake-router.ts";
import { removeDir } from "./helpers.ts";

const WANS: WanRef[] = [
  { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: "Fiber" },
  { name: "WAN2", id: "2", label: "SFP+ WAN2", alias: null },
  { name: "WAN5", id: "5", label: "WAN/LAN5", alias: "LTE" },
];

const route = (iface: string, metric: number | null, dest = "0.0.0.0", mask = "0.0.0.0"): Route => ({ dest, mask, gateway: "203.0.113.1", interface: iface, label: iface, alias: null, metric });

describe("resolveWan", () => {
  test('"wan1", "WAN1", "1" and the label in any case and spacing all mean WAN1', () => {
    for (const input of ["wan1", "WAN1", "1", "SFP+ WAN1", "sfp+wan1", " SFP+  wan1 "]) assert.equal(resolveWan(input, WANS).name, "WAN1", input);
    assert.equal(resolveWan("wan/lan5", WANS).name, "WAN5");
    assert.equal(resolveWan("sfp+_wan-2", WANS).name, "WAN2", "dashes and underscores are ignored like spaces");
  });

  test("an unknown name is a usage error listing the WANs by their names", () => {
    assert.throws(
      () => resolveWan("wan9", WANS),
      (e: unknown) => e instanceof UsageError && e.message === '"wan9" is not a WAN port on this router; the WANs are: WAN1 (Fiber), WAN2 (SFP+ WAN2), WAN5 (LTE)',
    );
    assert.throws(() => resolveWan("wan1", []), /the WANs are: none/);
  });

  test("an alias resolves in any case and spacing, and says what it resolved to; a name or number does not", () => {
    const notes: string[] = [];
    const notify = { info: (m: string) => notes.push(m) };
    assert.equal(resolveWan("lte", WANS, notify).name, "WAN5");
    assert.equal(resolveWan(" FIBER ", WANS, notify).name, "WAN1");
    assert.equal(resolveWan("wan/lan5", WANS, notify).name, "WAN5");
    assert.equal(resolveWan("wan2", WANS, notify).name, "WAN2");
    assert.equal(resolveWan("01", WANS, notify).name, "WAN1");
    assert.deepEqual(notes, ["lte -> WAN5 (LTE)", "FIBER -> WAN1 (Fiber)", "wan/lan5 -> WAN5 (LTE)"]);
  });

  test("names, numbers and labels win over an alias that looks like one", () => {
    const wans: WanRef[] = [
      { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: "WAN2" },
      { name: "WAN2", id: "2", label: "WAN2", alias: null },
    ];
    assert.equal(resolveWan("wan2", wans).name, "WAN2");
  });

  test("an alias two WANs share is refused, naming both", () => {
    const wans: WanRef[] = [
      { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: "Cable" },
      { name: "WAN4", id: "4", label: "WAN/LAN4", alias: "cable" },
    ];
    assert.throws(
      () => resolveWan("CABLE", wans),
      (e: unknown) => e instanceof UsageError && e.message === '"CABLE" names 2 WANs: WAN1 (Cable) and WAN4 (cable); give one as WAN1 or WAN4',
    );
    assert.equal(resolveWan("wan4", wans).name, "WAN4", "the canonical name still works");
  });

  test("resolveWans splits commas and drops repeats, aliases included; labelOf maps names to labels", () => {
    assert.deepEqual(resolveWans(["wan1,2", "WAN1", " 5 ", "lte"], WANS).map((w) => w.name), ["WAN1", "WAN2", "WAN5"]);
    assert.equal(labelOf("WAN2", WANS), "SFP+ WAN2");
    assert.equal(labelOf("LAN1", WANS), "LAN1");
  });
});

describe("naming WANs in output", () => {
  test("wanText: the alias when there is one, else the label when it differs, else the name", () => {
    assert.equal(wanText(WANS[0]), "WAN1 (Fiber)");
    assert.equal(wanText(WANS[1]), "WAN2 (SFP+ WAN2)");
    assert.equal(wanText({ name: "WAN2", label: "WAN2", alias: null }), "WAN2");
    assert.equal(wanTextOf("WAN5", WANS), "WAN5 (LTE)");
    assert.equal(wanTextOf("LAN1", WANS), "LAN1");
    assert.equal(aliasOf("WAN5", WANS), "LTE");
    assert.equal(aliasOf("WAN2", WANS), null);
    assert.equal(aliasOf(null, WANS), null);
  });

  test("annotateWans adds the alias after each label or name, longest label first, once", () => {
    assert.equal(annotateWans("WAN/LAN5: DHCP client getting IP succeeded.", WANS), "WAN/LAN5 (LTE): DHCP client getting IP succeeded.");
    assert.equal(annotateWans("[SFP+ WAN1] of [00:00:00:00:00:01] is down.", WANS), "[SFP+ WAN1 (Fiber)] of [00:00:00:00:00:01] is down.");
    assert.equal(annotateWans("primary=WAN1; rules=[WAN5,WAN2]", WANS), "primary=WAN1 (Fiber); rules=[WAN5 (LTE),WAN2]");
    assert.equal(annotateWans("WAN1 (Fiber) is down", WANS), "WAN1 (Fiber) is down", "an alias already there is not repeated");
    assert.equal(annotateWans("WAN15 and LAN1 and xWAN1", WANS), "WAN15 and LAN1 and xWAN1", "only whole mentions");
    assert.deepEqual(wansMentioned("WAN/LAN5 then SFP+ WAN1 then WAN5", WANS).map((w) => w.name), ["WAN5", "WAN1"]);
  });
});

describe("summarizeDefaultRoutes", () => {
  test("no default route", () => {
    assert.deepEqual(summarizeDefaultRoutes([route("LAN1", 0, "192.168.0.0", "255.255.255.0")]), { default_routes: [], lowest_metric: null, preferred: [], preferred_aliases: [], equal_metric: false });
  });

  test("one WAN holds the lowest metric", () => {
    const s = summarizeDefaultRoutes([route("WAN1", 0), route("WAN2", 10), route("LAN1", 0, "192.168.0.0", "255.255.255.0")]);
    assert.equal(s.default_routes.length, 2);
    assert.equal(s.lowest_metric, 0);
    assert.deepEqual(s.preferred, ["WAN1"]);
    assert.equal(s.equal_metric, false);
  });

  test("equal lowest metrics", () => {
    const s = summarizeDefaultRoutes([route("WAN1", 5), route("WAN2", 5), route("WAN5", 9)]);
    assert.deepEqual(s.preferred, ["WAN1", "WAN2"]);
    assert.equal(s.equal_metric, true);
  });

  test("a default route without a metric counts as the highest; only missing metrics give lowest null", () => {
    assert.deepEqual(summarizeDefaultRoutes([route("WAN1", null), route("WAN2", 3)]).preferred, ["WAN2"]);
    const none = summarizeDefaultRoutes([route("WAN1", null)]);
    assert.equal(none.lowest_metric, null);
    assert.deepEqual(none.preferred, ["WAN1"]);
  });

  test("isDefaultRoute needs both 0.0.0.0 destination and mask; connectWaitSeconds per type", () => {
    assert.equal(isDefaultRoute(route("WAN1", 0)), true);
    assert.equal(isDefaultRoute(route("WAN1", 0, "0.0.0.0", "255.0.0.0")), false);
    assert.deepEqual(["dhcp", "l2tp", "pppoe"].map(connectWaitSeconds), [15, 45, 30]);
  });
});

describe("WAN reads against the fake router", () => {
  let router: FakeRouter;
  const dirs: string[] = [];
  beforeEach(async () => {
    router = await FakeRouter.start();
  });
  afterEach(async () => router.close());
  after(() => dirs.forEach(removeDir));
  const client = () => {
    const c = testClient(router.url);
    dirs.push(c.dir);
    return c.client;
  };

  test("listWans reads WAN Mode: names, ids, labels, and the Host Name of each DHCP WAN as its alias", async () => {
    assert.deepEqual(await listWans(client()), [
      { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: "Fiber" },
      { name: "WAN2", id: "2", label: "WAN2", alias: "Cable" },
    ]);
  });

  test("a WAN that is not DHCP, or has an empty Host Name, has no alias", async () => {
    router.state.wans[0].proto = "static";
    router.state.wans[1].hostname = "  ";
    assert.deepEqual((await listWans(client())).map((w) => w.alias), [null, null]);
  });

  test("listWans falls back to the WAN<n> interfaces of status2 when WAN Mode does not answer", async () => {
    router.overrides.set("interface_wan?form=wanmode", () => ({ error_code: 1014 }));
    assert.deepEqual((await listWans(client())).map((w) => [w.name, w.alias]), [["WAN1", "Fiber"], ["WAN2", "Cable"]]);
  });

  test("wanList joins link, address, default route and detection per WAN", async () => {
    router.state.wans[1].link = false;
    const { wans, unavailable } = await wanList(client());
    assert.deepEqual(unavailable, []);
    const [w1, w2] = wans;
    assert.deepEqual(
      { alias: w1.alias, link: w1.link, type: w1.connection_type, ip: w1.ip, gw: w1.gateway, dns: w1.dns, def: w1.default_route, metric: w1.default_route_metric, det: w1.detection },
      { alias: "Fiber", link: "up", type: "dhcp", ip: "203.0.113.10", gw: "203.0.113.1", dns: ["203.0.113.53"], def: true, metric: 0, det: { mode: "manual", ping: "8.8.8.8", dns: "1.1.1.1", state: "up" } },
    );
    assert.equal(w2.link, "down");
    assert.equal(w2.ip, null);
    assert.equal(w2.default_route, false);
    assert.equal(w2.detection?.state, "down");
  });

  test("an endpoint that fails is listed under unavailable, not fatal", async () => {
    router.overrides.set("online?form=online", () => ({ error_code: 1014 }));
    const { wans, unavailable } = await wanList(client());
    assert.equal(wans.length, 2);
    assert.equal(wans[0].detection, null);
    assert.deepEqual(unavailable.map((u) => [u.endpoint, u.error_code]), [["online?form=online", "1014"]]);
  });

  test("wanDetail adds the WAN's settings and its live status", async () => {
    const { wan } = await wanDetail(client(), { name: "WAN1", id: "1", label: "SFP+ WAN1", alias: null });
    assert.equal(wan.config?.mtu, 1500);
    assert.equal(wan.link, "up");
    assert.equal(wan.alias, "Fiber", "the settings just read give the alias");
    assert.deepEqual(router.calls("interface_wan", "status", "get")[0].params, { wan_id: "1", proto: "dhcp" });
  });

  test("the routing table carries each WAN's alias, null for other interfaces", async () => {
    const table = await routingTable(client());
    assert.deepEqual(table.map((r) => [r.interface, r.alias]), [["WAN1", "Fiber"], ["WAN2", "Cable"], ["LAN1", null]]);
  });
});

describe("the alias cache", () => {
  let router: FakeRouter;
  const dirs: string[] = [];
  beforeEach(async () => {
    router = await FakeRouter.start();
  });
  afterEach(async () => router.close());
  after(() => dirs.forEach(removeDir));
  const client = () => {
    const c = testClient(router.url);
    dirs.push(c.dir);
    return c.client;
  };
  const configReads = () => router.calls("interface_wan", "wanconfig", "get").length;

  test("a fresh cache answers without reading the router; it is kept per router URL", async () => {
    const c = client();
    await listWans(c);
    assert.equal(configReads(), 2, "one read per WAN the first time");
    router.state.wans[0].hostname = "Renamed";
    assert.deepEqual((await listWans(c)).map((w) => w.alias), ["Fiber", "Cable"], "still the cached names");
    assert.equal(configReads(), 2, "no read while the cache is fresh");
    const file = aliasCacheFile(c)!;
    const cache = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.deepEqual(Object.keys(cache.routers), [router.url]);
    assert.deepEqual(Object.fromEntries(Object.entries(cache.routers[router.url]).map(([k, v]: [string, any]) => [k, v.alias])), { WAN1: "Fiber", WAN2: "Cable" });
  });

  test("a stale entry is read again, and the new name kept", async () => {
    const c = client();
    let now = 1_000_000;
    await wanAliases(c, ["WAN1", "WAN2"], () => now);
    router.state.wans[0].hostname = "Renamed";
    now += ALIAS_TTL_MS - 1;
    assert.equal((await wanAliases(c, ["WAN1"], () => now)).get("WAN1"), "Fiber", "fresh just under the limit");
    now += 1;
    assert.equal((await wanAliases(c, ["WAN1"], () => now)).get("WAN1"), "Renamed", "stale at the limit: read again");
    assert.equal(configReads(), 3);
    assert.equal((await wanAliases(c, ["WAN1"], () => now)).get("WAN1"), "Renamed", "the new name is cached");
    assert.equal(configReads(), 3);
  });

  test("reading a WAN's settings (wan show) refreshes its entry", async () => {
    const c = client();
    await listWans(c);
    router.state.wans[1].hostname = "LTE";
    const [, wan2] = await listWans(c);
    assert.equal(wan2.alias, "Cable", "cached");
    assert.equal((await wanDetail(c, wan2)).wan.alias, "LTE", "the settings read now");
    assert.equal((await listWans(c))[1].alias, "LTE", "and the cache has the new name");
  });

  test("a failed read gives no alias, is not cached, and never fails the command", async () => {
    const c = client();
    router.overrides.set("interface_wan?form=wanconfig", () => ({ error_code: 1014 }));
    assert.deepEqual((await listWans(c)).map((w) => w.alias), [null, null]);
    router.overrides.set("interface_wan?form=wanconfig", () => ({ status: 500, body: "internal error" }));
    assert.deepEqual((await listWans(c)).map((w) => w.alias), [null, null]);
    router.overrides.delete("interface_wan?form=wanconfig");
    assert.deepEqual((await listWans(c)).map((w) => w.alias), ["Fiber", "Cable"], "read again, as nothing was cached");
  });

  test("an unreadable cache file is ignored and rewritten", async () => {
    const c = client();
    const file = aliasCacheFile(c)!;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "not json");
    assert.deepEqual((await listWans(c)).map((w) => w.alias), ["Fiber", "Cable"]);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).version, 1);
  });
});
