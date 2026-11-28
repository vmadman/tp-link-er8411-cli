// WAN names, the default-route summary (src/core/wan.ts), and the WAN reads against the fake router.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { UsageError } from "../src/core/errors.ts";
import { connectWaitSeconds, isDefaultRoute, labelOf, listWans, resolveWan, resolveWans, summarizeDefaultRoutes, wanDetail, wanList, type Route, type WanRef } from "../src/core/wan.ts";
import { testClient } from "./context.ts";
import { FakeRouter } from "./fake-router.ts";
import { removeDir } from "./helpers.ts";

const WANS: WanRef[] = [
  { name: "WAN1", id: "1", label: "SFP+ WAN1" },
  { name: "WAN2", id: "2", label: "SFP+ WAN2" },
  { name: "WAN5", id: "5", label: "WAN/LAN5" },
];

const route = (iface: string, metric: number | null, dest = "0.0.0.0", mask = "0.0.0.0"): Route => ({ dest, mask, gateway: "203.0.113.1", interface: iface, label: iface, metric });

describe("resolveWan", () => {
  test('"wan1", "WAN1", "1" and the label in any case and spacing all mean WAN1', () => {
    for (const input of ["wan1", "WAN1", "1", "SFP+ WAN1", "sfp+wan1", " SFP+  wan1 "]) assert.equal(resolveWan(input, WANS).name, "WAN1", input);
    assert.equal(resolveWan("wan/lan5", WANS).name, "WAN5");
    assert.equal(resolveWan("sfp+_wan-2", WANS).name, "WAN2", "dashes and underscores are ignored like spaces");
  });

  test("an unknown name is a usage error listing the WANs", () => {
    assert.throws(
      () => resolveWan("wan9", WANS),
      (e: unknown) => e instanceof UsageError && e.message === '"wan9" is not a WAN port on this router; the WANs are: WAN1 (SFP+ WAN1), WAN2 (SFP+ WAN2), WAN5 (WAN/LAN5)',
    );
    assert.throws(() => resolveWan("wan1", []), /the WANs are: none/);
  });

  test("resolveWans splits commas and drops repeats; labelOf maps names to labels", () => {
    assert.deepEqual(resolveWans(["wan1,2", "WAN1", " 5 "], WANS).map((w) => w.name), ["WAN1", "WAN2", "WAN5"]);
    assert.equal(labelOf("WAN2", WANS), "SFP+ WAN2");
    assert.equal(labelOf("LAN1", WANS), "LAN1");
  });
});

describe("summarizeDefaultRoutes", () => {
  test("no default route", () => {
    assert.deepEqual(summarizeDefaultRoutes([route("LAN1", 0, "192.168.0.0", "255.255.255.0")]), { default_routes: [], lowest_metric: null, preferred: [], equal_metric: false });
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

  test("listWans reads WAN Mode: names, ids and labels", async () => {
    assert.deepEqual(await listWans(client()), [
      { name: "WAN1", id: "1", label: "SFP+ WAN1" },
      { name: "WAN2", id: "2", label: "WAN2" },
    ]);
  });

  test("listWans falls back to the WAN<n> interfaces of status2 when WAN Mode does not answer", async () => {
    router.overrides.set("interface_wan?form=wanmode", () => ({ error_code: 1014 }));
    assert.deepEqual((await listWans(client())).map((w) => w.name), ["WAN1", "WAN2"]);
  });

  test("wanList joins link, address, default route and detection per WAN", async () => {
    router.state.wans[1].link = false;
    const { wans, unavailable } = await wanList(client());
    assert.deepEqual(unavailable, []);
    const [w1, w2] = wans;
    assert.deepEqual(
      { link: w1.link, type: w1.connection_type, ip: w1.ip, gw: w1.gateway, dns: w1.dns, def: w1.default_route, metric: w1.default_route_metric, det: w1.detection },
      { link: "up", type: "dhcp", ip: "203.0.113.10", gw: "203.0.113.1", dns: ["203.0.113.53"], def: true, metric: 0, det: { mode: "manual", ping: "8.8.8.8", dns: "1.1.1.1", state: "up" } },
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
    const { wan } = await wanDetail(client(), { name: "WAN1", id: "1", label: "SFP+ WAN1" });
    assert.equal(wan.config?.mtu, 1500);
    assert.equal(wan.link, "up");
    assert.deepEqual(router.calls("interface_wan", "status", "get")[0].params, { wan_id: "1", proto: "dhcp" });
  });
});
