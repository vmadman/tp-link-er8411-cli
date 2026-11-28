// The router's log (src/core/logs.ts): levels, paging, filters, `since`, truncation.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { LOG_LEVELS, parseLevel, readLog } from "../src/core/logs.ts";
import { RouterApiError } from "../src/core/errors.ts";
import type { Er8411Client } from "../src/utils/er8411-backend.ts";

/** n log lines, newest first, one per minute back from 12:00, alternating WEB/INFO and DHCP_CLIENT/WARNING. */
function lines(n: number) {
  return Array.from({ length: n }, (_, i) => {
    const t = 12 * 60 - i;
    const time = `2026-11-27 ${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}:00`;
    return i % 2 ? { key: `k${i}`, time, type: "DHCP_CLIENT", level: "WARNING", content: `line ${i}` } : { key: `k${i}`, time, type: "WEB", level: "INFO", content: `line ${i}` };
  });
}

/** A client whose callRaw serves logger?form=loglist pages from `all`, recording the pages asked for. */
function logClient(all: ReturnType<typeof lines>, opts: { total?: number | null } = {}) {
  const pages: number[] = [];
  const client = {
    async callRaw(module: string, form: string, method: string, params: { page_num: number; page_size: number }) {
      assert.deepEqual([module, form, method], ["logger", "loglist", "get"]);
      pages.push(params.page_num);
      const start = (params.page_num - 1) * params.page_size;
      const total = opts.total === undefined ? all.length : opts.total;
      return { error_code: 0, result: all.slice(start, start + params.page_size), others: total === null ? {} : { total_log: total, page_num: params.page_num } };
    },
  };
  return { client: client as unknown as Er8411Client, pages };
}

describe("parseLevel", () => {
  test("accepts a level or its prefix in any case", () => {
    assert.equal(parseLevel("warning"), "WARNING");
    assert.equal(parseLevel("err"), "ERROR");
    assert.equal(parseLevel("E"), "EMERGENCY", "the first level with that prefix");
    assert.equal(LOG_LEVELS.length, 8);
  });

  test("an unknown level lists the levels", () => {
    assert.throws(() => parseLevel("loud"), /unknown log level "loud"; levels: EMERGENCY, ALERT/);
  });
});

describe("readLog", () => {
  test("reads pages until the limit, and reports total and lines scanned", async () => {
    const { client, pages } = logClient(lines(120));
    const r = await readLog(client, { limit: 60, maxPages: 10 });
    assert.equal(r.lines.length, 60);
    assert.deepEqual(pages, [1, 2]);
    assert.equal(r.total, 120);
    assert.equal(r.scanned, 100);
    assert.equal(r.truncated, false);
    assert.deepEqual(r.lines[0], { time: "2026-11-27 12:00:00", type: "WEB", level: "INFO", content: "line 0" });
  });

  test("stops at the end of the log", async () => {
    const { client, pages } = logClient(lines(70));
    const r = await readLog(client, { limit: 500, maxPages: 10 });
    assert.equal(r.lines.length, 70);
    assert.deepEqual(pages, [1, 2]);
    assert.equal(r.truncated, false);
  });

  test("filters by type (case-insensitive, - as _) and by level (that level and more severe)", async () => {
    const { client } = logClient(lines(20));
    const byType = await readLog(client, { limit: 100, maxPages: 5, types: ["dhcp-client"] });
    assert.equal(byType.lines.length, 10);
    assert.ok(byType.lines.every((l) => l.type === "DHCP_CLIENT"));
    const byLevel = await readLog(client, { limit: 100, maxPages: 5, level: "WARNING" });
    assert.ok(byLevel.lines.length === 10 && byLevel.lines.every((l) => l.level === "WARNING"));
    const notice = await readLog(client, { limit: 100, maxPages: 5, level: "NOTICE" });
    assert.ok(notice.lines.every((l) => l.level === "WARNING"), "INFO is less severe than NOTICE");
  });

  test("match keeps only the lines it accepts", async () => {
    const { client } = logClient(lines(20));
    const r = await readLog(client, { limit: 100, maxPages: 5, match: (l) => l.content.endsWith("7") });
    assert.deepEqual(r.lines.map((l) => l.content), ["line 7", "line 17"]);
  });

  test("since stops at the first older line, without reading further pages", async () => {
    const { client, pages } = logClient(lines(200));
    const r = await readLog(client, { limit: 500, maxPages: 10, since: "2026-11-27 11:50:00" });
    assert.equal(r.lines.length, 11, "12:00 down to 11:50 inclusive");
    assert.deepEqual(pages, [1]);
    assert.equal(r.truncated, false);
  });

  test("truncated when maxPages ends the scan before the limit and the end of the log", async () => {
    const { client, pages } = logClient(lines(300));
    const r = await readLog(client, { limit: 500, maxPages: 2 });
    assert.deepEqual(pages, [1, 2]);
    assert.equal(r.truncated, true);
    const pageSize = await readLog(logClient(lines(300)).client, { limit: 500, maxPages: 1, pageSize: 500 });
    assert.equal(pageSize.lines.length, 300);
    assert.equal(pageSize.truncated, false);
  });

  test("a router without the log endpoint gives a clear not-available error", async () => {
    const client = {
      async callRaw() {
        throw new RouterApiError("1014", { module: "logger", form: "loglist", method: "get" });
      },
    } as unknown as Er8411Client;
    await assert.rejects(readLog(client, { limit: 5, maxPages: 1 }), (e: Error & { type?: string }) => e.type === "unavailable" && /logger\?form=loglist is not available on this router/.test(e.message));
  });
});
