// The endpoint catalog (src/core/catalog.ts, src/catalog/endpoints.json).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { findEndpoint, loadCatalog, menuPath, tryFindEndpoint } from "../src/core/catalog.ts";

describe("catalog", () => {
  test("loads the endpoint list, every module without an admin/ prefix", () => {
    const c = loadCatalog();
    assert.ok(c.endpoints.length > 100, "the 1.3.2 catalog has hundreds of endpoints");
    for (const e of c.endpoints) {
      assert.ok(!e.module.startsWith("admin/") && !e.module.startsWith("/"), `${e.module} is normalized`);
      assert.ok(Array.isArray(e.methods) && Array.isArray(e.menu) && Array.isArray(e.pages) && Array.isArray(e.fields));
    }
    assert.equal(loadCatalog(), c, "the catalog is read once");
  });

  test("findEndpoint accepts the module with or without admin/", () => {
    const e = findEndpoint("balance", "balance_global");
    assert.ok(e);
    assert.deepEqual(e.methods, ["get", "set"]);
    assert.deepEqual(e.fields, ["global_state"]);
    assert.equal(findEndpoint("admin/balance", "balance_global"), e);
    assert.equal(findEndpoint("/admin/balance", "balance_global"), e);
  });

  test("an unknown endpoint is undefined, also through tryFindEndpoint", () => {
    assert.equal(findEndpoint("balance", "no_such_form"), undefined);
    assert.equal(tryFindEndpoint("no_such_module", "x"), undefined);
  });

  test("menuPath joins each menu path with > and several paths with ;", () => {
    assert.equal(menuPath({ module: "m", form: "f", menu: [["A", "B"], ["C"]], pages: [], methods: [], fields: [] }), "A > B; C");
    assert.equal(menuPath(findEndpoint("balance", "balance_global")!), "Transmission > Load Balancing > Basic Settings");
  });

  test("the endpoints the curated commands use are catalogued with the methods they send", () => {
    const need: [string, string, string][] = [
      ["balance", "line_backup", "get"],
      ["online", "online", "get"],
      ["interface_wan", "connect", "set"],
      ["logger", "loglist", "get"],
      // Not diagnostic?form=diag start/continue/stop: diagnostic.html passes them in a variable
      // ({method: opt}), which scripts/build-catalog.ts cannot trace; the catalog lists get, set.
    ];
    for (const [m, f, method] of need) {
      const e = findEndpoint(m, f);
      assert.ok(e, `${m}?form=${f} is in the catalog`);
      assert.ok(e.methods.includes(method), `${m}?form=${f} has method ${method}`);
    }
  });
});
