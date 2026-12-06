// Writes (src/core/changes.ts): merge, diff, dry run, the --yes requirement, list-entry shapes.
// Runs the helpers in process against the fake router, with results captured.
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import {
  addListEntry,
  asList,
  deleteListEntry,
  editListEntry,
  entryAsChanges,
  entryKey,
  isRecord,
  sameValue,
  sendChange,
  setRecord,
} from "../src/core/changes.ts";
import { UsageError } from "../src/core/errors.ts";
import { diffRecords } from "../src/utils/output.ts";
import { testClient, testContext } from "./context.ts";
import { FakeRouter } from "./fake-router.ts";
import { removeDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

let router: FakeRouter;
beforeEach(async () => {
  router = await FakeRouter.start();
});
afterEach(async () => router.close());

function client() {
  const { client, dir } = testClient(router.url);
  dirs.push(dir);
  return client;
}

describe("pure helpers", () => {
  test("diffRecords lists changed, added and removed keys", () => {
    assert.deepEqual(diffRecords({ a: 1, b: "x", c: [1] }, { a: 1, b: "y", d: true, c: [1] }), [
      { field: "b", from: "x", to: "y" },
      { field: "d", from: undefined, to: true },
    ]);
    assert.deepEqual(diffRecords({ a: 1 }, {}), [{ field: "a", from: 1, to: undefined }]);
  });

  test('sameValue: "WAN1" equals ["WAN1"]; numbers and strings compare as text; records as JSON', () => {
    assert.equal(sameValue("WAN1", ["WAN1"]), true);
    assert.equal(sameValue(["WAN1", "WAN2"], ["WAN1"]), false);
    assert.equal(sameValue(undefined, []), true);
    assert.equal(sameValue(1, "1"), true);
    assert.equal(sameValue(undefined, ""), false);
    assert.equal(sameValue({ a: 1 }, { a: 1 }), true);
  });

  test("entryKey uses the entry's key, else key-<position>; asList and isRecord", () => {
    assert.equal(entryKey({ key: "abc" }, 3), "abc");
    assert.equal(entryKey({}, 3), "key-3");
    assert.deepEqual(asList({}), [], "the router answers {} for an empty list");
    assert.deepEqual(asList([{ a: 1 }, "x", null]), [{ a: 1 }]);
    assert.equal(isRecord([]), false);
    assert.deepEqual(entryAsChanges({ a: 1 }, "add"), [{ field: "a", from: undefined, to: 1 }]);
    assert.deepEqual(entryAsChanges({ a: 1 }, "delete"), [{ field: "a", from: 1, to: undefined }]);
  });
});

describe("sendChange", () => {
  const req = { module: "balance", form: "balance_global", method: "set", params: { global_state: "off" }, summary: "Disable load balancing.", affectsConnectivity: true };

  test("--dry-run sends nothing and reports the request with the token hidden", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, dryRun: true });
    const r = await sendChange(ctx, req);
    assert.equal(r.sent, false);
    assert.equal(router.requests.length, 0);
    assert.equal(router.loginAttempts, 0, "a dry run of a ready request does not even log in");
    const out = ctx.out.only;
    assert.equal(out.dry_run, true);
    assert.equal(out.sent, false);
    assert.equal(out.affects_connectivity, true);
    assert.match(out.request.url, /;stok=<token>\/admin\/balance\?form=balance_global$/);
    assert.deepEqual(out.request.body, { method: "set", params: { global_state: "off" } });
  });

  test("--json without --yes is a usage error and sends nothing", async () => {
    const c = client();
    await assert.rejects(sendChange(testContext(c, { json: true }), req), (e: unknown) => e instanceof UsageError && /needs --yes in --json mode/.test(e.message));
    assert.equal(router.writes().length, 0);
  });

  test("human mode with input that is not a terminal also needs --yes", async () => {
    const c = client();
    const ctx = testContext(c, {});
    // Human-mode rendering of the change goes to stdout; silence it for this test.
    const write = process.stdout.write;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await assert.rejects(sendChange(ctx, req), /needs --yes when input is not a terminal/);
    } finally {
      process.stdout.write = write;
    }
    assert.equal(router.writes().length, 0);
  });

  test("with --yes it sends exactly once", async () => {
    const c = client();
    const r = await sendChange(testContext(c, { json: true, yes: true }), req);
    assert.equal(r.sent, true);
    assert.deepEqual(router.writes(), [{ module: "balance", form: "balance_global", method: "set", params: { global_state: "off" } }]);
  });
});

describe("setRecord", () => {
  test("reads, merges, sends the complete record, reads it back, and reports verified", async () => {
    router.state.balanceBasic = { special_state: "off", balance_state: "off", extra: "kept" };
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    await setRecord(ctx, { module: "balance", form: "balance_basic", build: (cur) => ({ ...cur, special_state: "on" }) });
    const [write] = router.writes();
    assert.deepEqual(write.params, { special_state: "on", balance_state: "off", extra: "kept" }, "the whole record, not only the change");
    assert.equal(router.calls("balance", "balance_basic", "get").length, 2, "read before and after");
    const out = ctx.out.only;
    assert.equal(out.verified, true);
    assert.deepEqual(out.changes, [{ field: "special_state", from: "off", to: "on" }]);
    assert.deepEqual(out.readback, [{ field: "special_state", from: "off", to: "on", now: "on", took_effect: true }]);
  });

  test("a partial record is what the router refuses (error 15102); setRecord never sends one", async () => {
    const c = client();
    await assert.rejects(c.call("balance", "balance_basic", "set", { special_state: "on" }), (e: Error & { errorCode?: string }) => e.errorCode === "15102");
  });

  test("no change sends nothing", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    await setRecord(ctx, { module: "balance", form: "balance_global", build: (cur) => ({ ...cur, global_state: "on" }) });
    assert.equal(router.writes().length, 0);
    assert.deepEqual(ctx.out.only, { sent: false, changes: [], reason: "no field changes" });
  });

  test("--dry-run reads but sends nothing, and shows the diff", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, dryRun: true });
    await setRecord(ctx, { module: "balance", form: "balance_global", build: (cur) => ({ ...cur, global_state: "off" }) });
    assert.equal(router.writes().length, 0);
    assert.deepEqual(ctx.out.only.changes, [{ field: "global_state", from: "on", to: "off" }]);
    assert.equal(router.state.balanceGlobal.global_state, "on");
  });

  test("a list answer is refused with the hint", async () => {
    const c = client();
    await assert.rejects(
      setRecord(testContext(c, { json: true, yes: true }), { module: "balance", form: "line_backup", build: (x) => x, notARecordHint: "Use api add." }),
      (e: unknown) => e instanceof UsageError && /answers a list; set needs one record\. Use api add\./.test(e.message),
    );
  });

  test("a read-back that does not show the change reports verified: false", async () => {
    router.overrides.set("balance?form=balance_global", (method) => (method === "set" ? { error_code: 0, result: {} } : { error_code: 0, result: { global_state: "on" } }));
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    await setRecord(ctx, { module: "balance", form: "balance_global", build: (cur) => ({ ...cur, global_state: "off" }) });
    assert.equal(ctx.out.only.verified, false);
    assert.equal(ctx.out.only.readback[0].took_effect, false);
  });
});

describe("list entries", () => {
  test("editListEntry sends {index, old, new, key} with old limited to the store fields", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    await editListEntry(ctx, {
      module: "balance",
      form: "line_backup",
      position: 0,
      storeFields: ["master_iface", "slave_iface", "mode", "state"],
      build: (cur) => ({ master_iface: cur.master_iface, slave_iface: cur.slave_iface, mode: "fault_one", state: cur.state }),
    });
    const [w] = router.writes();
    assert.deepEqual(w.params, {
      index: 0,
      old: { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_all", state: "on" },
      new: { master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_one", state: "on" },
      key: "key-0",
    });
    assert.equal(ctx.out.only.verified, true);
    assert.equal(router.state.lineBackup[0].mode, "fault_one");
  });

  test("editListEntry on a missing position is a usage error", async () => {
    const c = client();
    await assert.rejects(editListEntry(testContext(c, { json: true, yes: true }), { module: "balance", form: "line_backup", position: 5, storeFields: [], build: (x) => x }), /entry 6 does not exist; the list has 1 entries/);
  });

  test("addListEntry sends {index, old: add, new, key: add} and checks the list grew by one", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    const entry = { name: "office", target: "10.20.0.0", netmask: "255.255.0.0", gateway: "192.168.0.254", interface: "LAN1" };
    await addListEntry(ctx, { module: "routing", form: "static_routing", entry, index: 0 });
    assert.deepEqual(router.writes()[0].params, { index: 0, old: "add", new: entry, key: "add" });
    assert.deepEqual({ ...ctx.out.only, result: undefined }, { sent: true, result: undefined, entries_before: 0, entries_after: 1, verified: true });
  });

  test("deleteListEntry sends {key, index, extraKey} and checks the list shrank by one", async () => {
    const c = client();
    const ctx = testContext(c, { json: true, yes: true });
    await deleteListEntry(ctx, { module: "balance", form: "line_backup", key: "key-0", index: 0, extraKey: "x" });
    assert.deepEqual(router.writes()[0].params, { key: "key-0", index: "0", extraKey: "x" });
    assert.equal(ctx.out.only.entries_before, 1);
    assert.equal(ctx.out.only.entries_after, 0);
    assert.equal(ctx.out.only.verified, true);
  });

  test("add and delete under --dry-run read nothing and send nothing", async () => {
    const c = client();
    await addListEntry(testContext(c, { json: true, dryRun: true }), { module: "routing", form: "static_routing", entry: { name: "x" }, index: 0 });
    await deleteListEntry(testContext(c, { json: true, dryRun: true }), { module: "balance", form: "line_backup", key: "key-0", index: 0 });
    assert.equal(router.requests.length, 0);
  });
});
