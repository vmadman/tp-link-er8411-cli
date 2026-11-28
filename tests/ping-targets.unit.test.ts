// The default ping and traceroute target (src/core/ping-targets.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { PING_TARGETS, chooseTarget, describeTarget } from "../src/core/ping-targets.ts";

describe("chooseTarget", () => {
  test("without a target, picks from the list with the given random source", () => {
    assert.equal(PING_TARGETS.length, 10);
    assert.deepEqual(chooseTarget(undefined, () => 0), { target: "8.8.8.8", target_name: "Google", target_operator: "Google", target_source: "random" });
    assert.equal(chooseTarget(undefined, () => 0.999999).target, "149.112.112.112");
    assert.equal(chooseTarget(undefined, () => 1).target, "149.112.112.112", "a source returning 1 stays in range");
    for (const [i, t] of PING_TARGETS.entries()) assert.equal(chooseTarget(undefined, () => (i + 0.5) / PING_TARGETS.length).target, t.address);
  });

  test("Math.random by default; every pick is on the list", () => {
    const addresses = PING_TARGETS.map((t) => t.address);
    for (let i = 0; i < 50; i++) {
      const c = chooseTarget(undefined);
      assert.ok(addresses.includes(c.target), c.target);
      assert.equal(c.target_source, "random");
    }
  });

  test("a given target is kept, and named when it is on the list", () => {
    assert.deepEqual(chooseTarget("208.67.222.222"), { target: "208.67.222.222", target_name: "OpenDNS", target_operator: "Cisco", target_source: "given" });
    assert.deepEqual(chooseTarget("example.com"), { target: "example.com", target_name: null, target_operator: null, target_source: "given" });
  });

  test("describeTarget names known targets only", () => {
    assert.equal(describeTarget(chooseTarget("1.1.1.1")), "1.1.1.1 (Cloudflare)");
    assert.equal(describeTarget(chooseTarget("example.com")), "example.com");
  });
});
