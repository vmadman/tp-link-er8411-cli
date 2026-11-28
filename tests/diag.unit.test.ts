// Ping and traceroute (src/core/diag.ts): output parsing, limits, interface choice, and a run
// against the fake router.
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import {
  checkRange,
  clientWithTimeout,
  listInterfaces,
  parsePing,
  parseTraceroute,
  ping,
  pingStatus,
  pingWaitMs,
  resolveInterface,
  routeFor,
  wanFromFirstHop,
  traceroute,
  traceWaitMs,
  validateTarget,
  type RouterInterface,
} from "../src/core/diag.ts";
import { UsageError } from "../src/core/errors.ts";
import { testClient } from "./context.ts";
import { FakeRouter } from "./fake-router.ts";
import { removeDir } from "./helpers.ts";

describe("parsePing", () => {
  test("replies, a timeout, statistics and round-trip times", () => {
    const p = parsePing(
      [
        "PING 1.1.1.1 (1.1.1.1): 64 data bytes",
        "Reply from 1.1.1.1:  bytes=64  ttl=53  seq=1  time=14.625 ms",
        "Request timed out!",
        "Reply from 1.1.1.1:  bytes=64  ttl=53  seq=3  time<1.000 ms",
        "",
        "--- Ping Statistic ---",
        "Packets: Sent=3, Received=2, Lost=1 (33.33% loss)",
        "Round-trip min/avg/max = 1.000/7.812/14.625 ms",
      ].join("\r\n"),
    );
    assert.deepEqual(p.replies, [
      { from: "1.1.1.1", bytes: 64, ttl: 53, seq: 1, time_below: false, time_ms: 14.625 },
      { from: null, bytes: null, ttl: null, seq: 2, time_below: false, time_ms: null },
      { from: "1.1.1.1", bytes: 64, ttl: 53, seq: 3, time_below: true, time_ms: 1 },
    ]);
    assert.deepEqual(p.summary, { sent: 3, received: 2, lost: 1, loss_percent: 33.33, min_ms: 1, avg_ms: 7.812, max_ms: 14.625 });
    assert.deepEqual(p.messages, []);
  });

  test("without a statistics line the summary is computed from the replies; other lines are messages", () => {
    const p = parsePing(["Reply from 8.8.8.8:  bytes=64  ttl=117  seq=1  time=10 ms", "Reply from 8.8.8.8:  bytes=64  ttl=117  seq=2  time=20 ms", "Request timed out!", "Network is unreachable."].join("\n"));
    assert.deepEqual(p.summary, { sent: 3, received: 2, lost: 1, loss_percent: 33.333, min_ms: 10, avg_ms: 15, max_ms: 20 });
    assert.deepEqual(p.messages, ["Network is unreachable."]);
  });

  test("empty output: nothing came back, so the loss is 100%", () => {
    assert.deepEqual(parsePing("").summary, { sent: 0, received: 0, lost: 0, loss_percent: 100, min_ms: null, avg_ms: null, max_ms: null });
  });
});

describe("parseTraceroute", () => {
  test("hops with names, bare addresses, timeouts, several hosts at one hop, flags, completion", () => {
    const t = parseTraceroute(
      [
        "traceroute to 1.1.1.1 (1.1.1.1), 20 hops max, 38 byte packets",
        " 1  192.168.0.1 (192.168.0.1)  0.732 ms  0.740 ms  0.338 ms",
        " 2  *  *  *",
        " 3  203.0.113.1  5.1 ms  *  5.3 ms",
        " 4  a.example (198.51.100.1)  16.087 ms  b.example (198.51.100.2)  10.380 ms  198.51.100.1 (198.51.100.1)  15.412 ms",
        " 5  198.51.100.9 (198.51.100.9)  20.000 ms !H  21.000 ms !H  *",
        "Trace Complete.",
      ].join("\n"),
    );
    assert.equal(t.complete, true);
    assert.deepEqual(t.messages, []);
    assert.deepEqual(t.hops.map((h) => [h.hop, h.addresses]), [
      [1, ["192.168.0.1"]],
      [2, []],
      [3, ["203.0.113.1"]],
      [4, ["198.51.100.1", "198.51.100.2"]],
      [5, ["198.51.100.9"]],
    ]);
    assert.deepEqual(t.hops[2].probes.map((p) => p.time_ms), [5.1, null, 5.3]);
    assert.equal(t.hops[3].probes[0].host, "a.example");
    assert.deepEqual(t.hops[4].probes.map((p) => p.flag), ["!H", "!H", null]);
  });

  test("lines that are not hops are messages; no completion line", () => {
    const t = parseTraceroute("Network is Unreachable.\n");
    assert.deepEqual([t.hops, t.complete, t.messages], [[], false, ["Network is Unreachable."]]);
  });
});

describe("arguments", () => {
  test("validateTarget accepts addresses and names the router accepts", () => {
    assert.equal(validateTarget(" 1.1.1.1 "), "1.1.1.1");
    assert.equal(validateTarget("one.one.one.one"), "one.one.one.one");
    assert.equal(validateTarget("2606:4700::1111"), "2606:4700::1111");
    for (const bad of ["", "1.1.1.1; reboot", "a b", "x".repeat(254)]) assert.throws(() => validateTarget(bad), UsageError, JSON.stringify(bad));
  });

  test("checkRange: default, whole numbers inside the limits only", () => {
    assert.equal(checkRange(undefined, "--count", [1, 50], 4), 4);
    assert.equal(checkRange("50", "--count", [1, 50], 4), 50);
    for (const bad of ["0", "51", "2.5", "x"]) assert.throws(() => checkRange(bad, "--count", [1, 50], 4), /--count must be a whole number from 1 to 50/);
  });

  test("wait times: 2 s per packet plus 20 s; 3 s per hop plus 20 s", () => {
    assert.equal(pingWaitMs(4), 28_000);
    assert.equal(traceWaitMs(20), 80_000);
  });

  test("resolveInterface: wan1, WAN1, 1, the label or the alias; an unknown name lists the choices", () => {
    const ifaces: RouterInterface[] = [
      { name: "WAN1", label: "SFP+ WAN1", alias: "Fiber", kind: "wan", up: true, gateway: null },
      { name: "WAN2", label: "WAN2", alias: null, kind: "wan", up: true, gateway: null },
      { name: "LAN1", label: "LAN1", alias: null, kind: "lan", up: true, gateway: null },
    ];
    for (const i of ["wan1", "WAN 1", "1", "01", "sfp+wan1", "fiber", "FIBER"]) assert.equal(resolveInterface(i, ifaces).name, "WAN1", i);
    assert.equal(resolveInterface("lan1", ifaces).input, "lan1");
    const notes: string[] = [];
    resolveInterface("Fiber", ifaces, { info: (m) => notes.push(m) });
    assert.deepEqual(notes, ["Fiber -> WAN1 (Fiber)"]);
    assert.throws(() => resolveInterface("wan3", ifaces), /no interface "wan3"; choose one of: WAN1 \(Fiber\), WAN2, LAN1$/);
  });
});

describe("result status and the WAN a LAN-sent test went out of", () => {
  const ifaces: RouterInterface[] = [
    { name: "WAN1", label: "SFP+ WAN1", alias: "Fiber", kind: "wan", up: true, gateway: "203.0.113.1" },
    { name: "WAN2", label: "WAN2", alias: null, kind: "wan", up: true, gateway: "198.51.100.1" },
    { name: "LAN1", label: "LAN1", alias: null, kind: "lan", up: true, gateway: null },
  ];
  const route = (dest: string, mask: string, iface: string, metric: number | null) => ({ dest, mask, interface: iface, metric });

  test("pingStatus: ok with no loss, loss with some, no reply with none", () => {
    const s = (sent: number, received: number) => ({ sent, received, lost: sent - received, loss_percent: sent ? ((sent - received) / sent) * 100 : 0, min_ms: null, avg_ms: null, max_ms: null });
    assert.deepEqual([pingStatus(s(4, 4)), pingStatus(s(4, 3)), pingStatus(s(4, 0)), pingStatus(s(0, 0))], ["ok", "loss", "no reply", "no reply"]);
  });

  test("routeFor: longest prefix, then lowest metric; equal routes give no answer", () => {
    const table = [route("0.0.0.0", "0.0.0.0", "WAN1", 0), route("0.0.0.0", "0.0.0.0", "WAN2", 10), route("9.9.9.0", "255.255.255.0", "WAN2", 0)];
    assert.deepEqual([routeFor("8.8.8.8", table, ifaces).interface, routeFor("8.8.8.8", table, ifaces).alias], ["WAN1", "Fiber"]);
    assert.equal(routeFor("9.9.9.9", table, ifaces).interface, "WAN2");
    assert.equal(routeFor("9.9.9.9", table, ifaces).label, "WAN2");
    assert.equal(routeFor("example.com", table, ifaces).interface, "WAN1", "a domain matches the default routes");
    const balanced = routeFor("8.8.8.8", [route("0.0.0.0", "0.0.0.0", "WAN1", 0), route("0.0.0.0", "0.0.0.0", "WAN2", 0)], ifaces);
    assert.equal(balanced.interface, null);
    assert.match(balanced.basis, /WAN1 and WAN2/);
    assert.equal(routeFor("8.8.8.8", [], ifaces).interface, null);
  });

  test("wanFromFirstHop: the WAN whose gateway answered hop 1", () => {
    const hop = (n: number, addresses: string[]) => ({ hop: n, addresses, probes: [] });
    assert.equal(wanFromFirstHop([hop(1, ["198.51.100.1"]), hop(2, ["8.8.8.8"])], ifaces)?.interface, "WAN2");
    assert.equal(wanFromFirstHop([hop(1, ["192.0.2.1"])], ifaces), null);
    assert.equal(wanFromFirstHop([], ifaces), null);
  });
});

describe("against the fake router", () => {
  const dirs: string[] = [];
  after(() => dirs.forEach(removeDir));

  test("listInterfaces gives WAN and LAN kinds with their up state and gateway", async () => {
    const router = await FakeRouter.start();
    try {
      router.state.wans[1].link = false;
      const c = testClient(router.url);
      dirs.push(c.dir);
      const list = await listInterfaces(c.client);
      assert.deepEqual(list.map((i) => [i.name, i.kind, i.up, i.gateway, i.alias]), [["WAN1", "wan", true, "203.0.113.1", "Fiber"], ["WAN2", "wan", false, null, "Cable"], ["LAN1", "lan", true, null, null]]);
    } finally {
      await router.close();
    }
  });

  test("ping() sends start, polls continue until finish, and parses the output", async () => {
    const router = await FakeRouter.start();
    try {
      const c = testClient(router.url);
      dirs.push(c.dir);
      const r = await ping(c.client, { target: "1.1.1.1", iface: { name: "WAN1", label: "SFP+ WAN1", alias: null, kind: "wan", up: true, gateway: null }, count: 2 });
      assert.deepEqual(router.calls("diagnostic", "diag").map((x) => x.method), ["start", "continue"]);
      assert.deepEqual(router.calls("diagnostic", "diag", "start")[0].params, { type: "0", ipaddr: "1.1.1.1", iface: "WAN1", count: "2", pktsize: "64" });
      assert.equal(r.finished, true);
      assert.equal(r.stopped, false);
      assert.equal(r.via, "WAN1");
      assert.deepEqual([r.summary.sent, r.summary.received, r.summary.loss_percent], [2, 2, 0]);
      assert.equal(router.writes().length, 0);
    } finally {
      await router.close();
    }
  });

  test("a test that does not finish in time is stopped", async () => {
    const router = await FakeRouter.start();
    try {
      router.overrides.set("diagnostic?form=diag", () => ({ error_code: 0, result: { finish: 0, my_result: "PING 1.1.1.1" } }));
      const c = testClient(router.url);
      dirs.push(c.dir);
      const r = await traceroute(c.client, { target: "1.1.1.1", maxHops: 3 }, { maxWaitMs: 500 });
      assert.equal(r.stopped, true);
      assert.equal(r.finished, false);
      assert.deepEqual(router.calls("diagnostic", "diag").map((x) => x.method), ["start", "continue", "stop"]);
    } finally {
      await router.close();
    }
  });

  test("clientWithTimeout raises the per-request timeout only when needed", () => {
    const c = testClient("http://127.0.0.1:9");
    dirs.push(c.dir);
    assert.equal(clientWithTimeout(c.client, 1000), c.client);
    const longer = clientWithTimeout(c.client, 90_000);
    assert.notEqual(longer, c.client);
    assert.equal(longer.settings.timeoutMs, 90_000);
    assert.equal(longer.store, c.client.store);
  });
});
