// Output formatting and the JSON envelope (src/utils/output.ts), error types and exit codes
// (src/core/errors.ts), and REPL line splitting (src/cli.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { splitLine } from "../src/cli.ts";
import {
  CliError,
  EXIT_AUDIT_PROBLEMS,
  EXIT_OK,
  EXIT_ROUTER,
  EXIT_USAGE,
  LoginRefusedError,
  RouterApiError,
  TransportError,
  UsageError,
  toCliError,
} from "../src/core/errors.ts";
import { explainMissing, isMissingEndpoint } from "../src/core/reads.ts";
import { Output, formatValue } from "../src/utils/output.ts";
import { ReplSkin, stripAnsi } from "../src/utils/repl-skin.ts";

/** Runs fn with process.stdout.write captured; returns what was written. */
function captureStdout(fn: () => void): string {
  const original = process.stdout.write;
  let text = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    fn();
  } finally {
    process.stdout.write = original;
  }
  return text;
}

const skin = new ReplSkin("er8411", { version: "0.0.0-test" });

describe("formatValue", () => {
  test("empty for null and undefined, text for scalars, JSON for the rest", () => {
    assert.deepEqual([formatValue(undefined), formatValue(null), formatValue("x"), formatValue(3), formatValue(false), formatValue(["a"]), formatValue({ a: 1 })], ["", "", "x", "3", "false", '["a"]', '{"a":1}']);
  });
});

describe("JSON envelope", () => {
  test("success is {ok: true, data}, one document", () => {
    const text = captureStdout(() => new Output(skin, true).result({ wans: [] }));
    assert.deepEqual(JSON.parse(text), { ok: true, data: { wans: [] } });
  });

  test("failure is {ok: false, error: {type, message, ...details}}", () => {
    const text = captureStdout(() => new Output(skin, true).failure(new RouterApiError("1014", { module: "status", form: "router", method: "get" })));
    assert.deepEqual(JSON.parse(text), {
      ok: false,
      error: { type: "api", message: "status?form=router get: router answered error_code 1014", error_code: "1014", module: "status", form: "router", method: "get" },
    });
  });

  test("under --json, info, warning, success and progress print nothing", () => {
    const out = new Output(skin, true);
    const text = captureStdout(() => {
      out.info("i");
      out.warning("w");
      out.success("s");
      out.progress(1, 2, "p");
      out.progressDone();
    });
    assert.equal(text, "");
  });

  test("human rendering: records become key-value blocks, lists of records become tables", () => {
    const text = captureStdout(() => new Output(skin, false).result([{ wan: "WAN1", link: "up" }, { wan: "WAN2", link: "down" }]));
    assert.match(text, /wan/);
    assert.match(text, /WAN2/);
    assert.match(text, /down/);
  });
});

describe("table row colours", () => {
  const rows = [
    ["WAN1", "10.4 ms", "ok"],
    ["WAN2", "", "down"],
  ];

  test("rowTones colours whole rows without changing the column widths", () => {
    const coloured = new ReplSkin("er8411", { version: "0.0.0-test" });
    coloured.color = true;
    const plain = new ReplSkin("er8411", { version: "0.0.0-test" });
    plain.color = false;
    const withTones = captureStdout(() => coloured.table(["WAN", "avg", "status"], rows, { rowTones: ["good", "bad"] }));
    const without = captureStdout(() => plain.table(["WAN", "avg", "status"], rows, { rowTones: ["good", "bad"] }));
    assert.notEqual(withTones, stripAnsi(withTones), "colour codes are written");
    assert.equal(stripAnsi(withTones), without, "the same text and padding with and without colour");
    assert.match(withTones, /\x1b\[38;5;78mWAN1/, "green for good");
    assert.match(withTones, /\x1b\[38;5;196mWAN2/, "red for bad");
    const lines = without.split("\n").filter((l) => l.includes("│"));
    assert.equal(lines.length, 3, "header and two rows");
    for (const col of [1, 2]) assert.equal(new Set(lines.map((l) => l.split("│").slice(0, col).join("│").length)).size, 1, `separator ${col} lines up`);
  });

  test("no colour codes when colour is off (NO_COLOR or not a terminal)", () => {
    const plain = new ReplSkin("er8411", { version: "0.0.0-test" });
    plain.color = false;
    const text = captureStdout(() => plain.table(["WAN"], [["WAN1"]], { rowTones: ["warn"] }));
    assert.equal(text, stripAnsi(text));
  });
});

describe("errors and exit codes", () => {
  test("each error class has its type and exit code", () => {
    assert.deepEqual([EXIT_OK, EXIT_ROUTER, EXIT_USAGE, EXIT_AUDIT_PROBLEMS], [0, 1, 2, 3]);
    const cases: [CliError, string, number][] = [
      [new UsageError("u"), "usage", 2],
      [new LoginRefusedError("700", "refused"), "login_refused", 2],
      [new RouterApiError("5", { module: "m", form: "f", method: "get" }), "api", 1],
      [new TransportError("t", { http_status: 404 }), "transport", 1],
      [new CliError("c"), "error", 1],
    ];
    for (const [e, type, code] of cases) {
      assert.equal(e.type, type);
      assert.equal(e.exitCode, code, type);
    }
    assert.equal(new TransportError("t", { http_status: 404 }).status, 404);
    assert.deepEqual(new LoginRefusedError("700", "refused").toJSON(), { type: "login_refused", message: "refused", error_code: "700" });
  });

  test("toCliError wraps anything thrown as an internal error", () => {
    const e = new UsageError("u");
    assert.equal(toCliError(e), e);
    assert.deepEqual([toCliError(new Error("boom")).type, toCliError(new Error("boom")).message], ["internal", "boom"]);
    assert.equal(toCliError("text").message, "text");
  });

  test("a missing endpoint (1014, HTTP 404 or 500) becomes a clear not-available error", () => {
    const api = new RouterApiError("1014", { module: "status", form: "router", method: "get" });
    assert.equal(isMissingEndpoint(api), true);
    assert.equal(isMissingEndpoint(new TransportError("t", { http_status: 404 })), true);
    assert.equal(isMissingEndpoint(new RouterApiError("700", { module: "m", form: "f", method: "get" })), false);
    const e = explainMissing(api, "status", "router") as CliError;
    assert.equal(e.type, "unavailable");
    assert.match(e.message, /^status\?form=router is not available on this router \(it answered error_code 1014\)/);
    const other = new UsageError("x");
    assert.equal(explainMissing(other, "m", "f"), other);
  });
});

describe("splitLine", () => {
  test("splits like a POSIX shell: quotes, escapes, empty quoted words", () => {
    assert.deepEqual(splitLine("wan  show 'SFP+ WAN1'"), ["wan", "show", "SFP+ WAN1"]);
    assert.deepEqual(splitLine(`api get x y --params "{\\"wan_id\\":\\"1\\"}"`), ["api", "get", "x", "y", "--params", '{"wan_id":"1"}']);
    assert.deepEqual(splitLine("a\\ b ''"), ["a b", ""]);
    assert.deepEqual(splitLine("   "), []);
  });

  test("an unclosed quote is a usage error", () => {
    assert.throws(() => splitLine("wan show 'SFP+"), (e: unknown) => e instanceof UsageError && e.message === "unclosed ' quote");
  });
});
