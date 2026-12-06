// The router client (src/utils/er8411-backend.ts) against the fake router: the RSA login, exactly
// one login per run, one re-login on a rejected token, and never a retry after a refused login.
import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import type { Settings } from "../src/core/config.ts";
import { LoginRefusedError, RouterApiError, TransportError, UsageError } from "../src/core/errors.ts";
import { SessionStore, sessionKey } from "../src/core/session.ts";
import { Er8411Client, normalizeModule } from "../src/utils/er8411-backend.ts";
import { FakeRouter } from "./fake-router.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

export function settingsFor(url: string, password: string | undefined = "placeholder-password", username = "admin"): Settings {
  return {
    url,
    username,
    password,
    verifyTls: false,
    timeoutMs: 5000,
    sources: { url: "flag", username: "flag", password: "flag", verifyTls: "default", timeout: "default" },
  };
}

function newStore(): SessionStore {
  const d = tempDir();
  dirs.push(d);
  return new SessionStore(path.join(d, "state"));
}

let router: FakeRouter;
let store: SessionStore;
beforeEach(async () => {
  router = await FakeRouter.start();
  store = newStore();
});
afterEach(async () => router.close());

describe("login", () => {
  test("the RSA ciphertext decrypts to <password>_<uptime>, zero-filled to the modulus width", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    await client.login();
    assert.equal(router.decrypted.length, 1);
    const plain = router.decrypted[0];
    const text = Buffer.from(`placeholder-password_${router.uptime}`, "utf8");
    assert.equal(plain.length, router.keyBytes);
    assert.deepEqual(plain.subarray(0, text.length), text);
    assert.ok(plain.subarray(text.length).every((b) => b === 0), "the rest is zero bytes");
    assert.equal(router.logins, 1);
  });

  test("a good login caches the token and cookie under url|username", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    const s = await client.login();
    assert.match(s.stok, /^[0-9a-f]{32}$/);
    assert.match(s.cookie, /^sysauth=[0-9a-f]+$/);
    assert.deepEqual(store.get(sessionKey(router.url, "admin")), s);
  });

  test("a wrong password throws LoginRefusedError after exactly one attempt and caches nothing", async () => {
    const client = new Er8411Client(settingsFor(router.url, "wrong-placeholder"), store);
    await assert.rejects(client.call("firmware", "upgrade", "get"), (e: unknown) => {
      assert.ok(e instanceof LoginRefusedError);
      assert.equal(e.errorCode, "700");
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /not retried/);
      assert.ok(!e.message.includes("wrong-placeholder"), "the password is not in the error");
      return true;
    });
    assert.equal(router.loginAttempts, 1);
    assert.equal(store.get(sessionKey(router.url, "admin")), undefined);
    assert.equal(router.requests.length, 0);
  });

  test("no password: a usage error, and the router is never contacted", async () => {
    const client = new Er8411Client(settingsFor(router.url, ""), store);
    await assert.rejects(client.call("firmware", "upgrade", "get"), UsageError);
    assert.equal(router.loginAttempts, 0);
  });
});

describe("calls", () => {
  test("several calls, and a second client sharing the cache, log in exactly once", async () => {
    const a = new Er8411Client(settingsFor(router.url), store);
    await a.call("firmware", "upgrade", "get");
    await a.call("interface", "status2", "get");
    const b = new Er8411Client(settingsFor(router.url), store);
    await b.call("balance", "balance_global", "get");
    assert.equal(router.loginAttempts, 1);
    assert.equal(router.requests.length, 3);
  });

  test("calls send the cookie and the login page as Referer; `admin/` and a leading slash are accepted", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    const fw = (await client.call("/admin/firmware", "upgrade", "get")) as Record<string, unknown>;
    assert.equal(fw.model, "ER8411");
    assert.match(String(router.lastHeaders.cookie), /^sysauth=/);
    assert.equal(router.lastHeaders.referer, `${router.url}/webpages/login.html`);
    assert.equal(normalizeModule("/admin/firmware"), "firmware");
  });

  test("an expired token (error_code 704) causes exactly one fresh login and one resend", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    await client.call("firmware", "upgrade", "get");
    router.expireTokens();
    const r = (await client.call("firmware", "upgrade", "get")) as Record<string, unknown>;
    assert.equal(r.model, "ER8411");
    assert.equal(router.loginAttempts, 2);
    assert.equal(router.calls("firmware", "upgrade").length, 2, "the rejected call was not recorded; the resend was");
  });

  test("a cached token the router forgot (HTTP 500 Session ID is invalid) also re-logs in once", async () => {
    router.invalidAs500 = true;
    const first = new Er8411Client(settingsFor(router.url), store);
    await first.call("firmware", "upgrade", "get");
    router.expireTokens();
    const second = new Er8411Client(settingsFor(router.url), store);
    await second.call("firmware", "upgrade", "get");
    assert.equal(router.loginAttempts, 2);
  });

  test("a router that rejects every token fails after one re-login, never looping", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    await client.call("firmware", "upgrade", "get");
    router.rejectAllTokens = true;
    await assert.rejects(client.call("firmware", "upgrade", "get"), (e: unknown) => e instanceof TransportError && /just issued/.test(e.message));
    assert.equal(router.loginAttempts, 2);
  });

  test("a refused re-login after a 704 stops at that one attempt", async () => {
    const good = new Er8411Client(settingsFor(router.url), store);
    await good.call("firmware", "upgrade", "get");
    router.expireTokens();
    router.password = "changed-placeholder";
    await assert.rejects(good.call("firmware", "upgrade", "get"), LoginRefusedError);
    assert.equal(router.loginAttempts, 2);
    assert.equal(store.get(sessionKey(router.url, "admin")), undefined, "the dead token is dropped");
  });

  test("a non-zero error_code throws RouterApiError with the endpoint", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    await assert.rejects(client.call("status", "router", "get"), (e: unknown) => {
      assert.ok(e instanceof RouterApiError);
      assert.equal(e.errorCode, "1014");
      assert.equal(e.exitCode, 1);
      assert.deepEqual(e.toJSON(), { type: "api", message: e.message, error_code: "1014", module: "status", form: "router", method: "get" });
      return true;
    });
  });

  test("HTTP 404 and a body that is not JSON throw TransportError", async () => {
    router.overrides.set("missing?form=page", () => ({ status: 404, body: "<html>not found</html>" }));
    router.overrides.set("broken?form=page", () => ({ status: 200, body: "not json" }));
    const client = new Er8411Client(settingsFor(router.url), store);
    await assert.rejects(client.call("missing", "page", "get"), (e: unknown) => e instanceof TransportError && e.status === 404);
    await assert.rejects(client.call("broken", "page", "get"), (e: unknown) => e instanceof TransportError && /not JSON/.test(e.message));
  });

  test("an unreachable router is a TransportError naming the URL", async () => {
    const url = router.url;
    await router.close();
    router = await FakeRouter.start();
    const client = new Er8411Client(settingsFor(url), store);
    await assert.rejects(client.call("firmware", "upgrade", "get"), (e: unknown) => e instanceof TransportError && e.message.includes(url));
  });
});

describe("other client methods", () => {
  test("preview() hides the token and sends nothing", () => {
    const client = new Er8411Client(settingsFor("https://192.168.0.1"), store);
    assert.deepEqual(client.preview("admin/balance", "balance_global", "set", { global_state: "on" }), {
      method: "POST",
      url: "https://192.168.0.1/cgi-bin/luci/;stok=<token>/admin/balance?form=balance_global",
      body: { method: "set", params: { global_state: "on" } },
    });
  });

  test("publicInfo() reads the uptime without logging in", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    assert.equal((await client.publicInfo()).uptime, router.uptime);
    assert.equal(router.loginAttempts, 0);
  });

  test("logout() logs out once, empties the cache, and never logs in", async () => {
    const client = new Er8411Client(settingsFor(router.url), store);
    assert.equal(await client.logout(), false);
    await client.call("firmware", "upgrade", "get");
    assert.equal(await client.logout(), true);
    assert.equal(router.calls("system", "logout").length, 1);
    assert.equal(store.get(sessionKey(router.url, "admin")), undefined);
    assert.equal(router.loginAttempts, 1);
  });
});
