// Settings resolution (src/core/config.ts) and per-user directories (src/core/paths.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { DEFAULT_URL, describeSettings, normalizeUrl, parseBool, resolveSettings } from "../src/core/config.ts";
import { UsageError } from "../src/core/errors.ts";
import { APP_DIR_NAME, configDir, stateDir } from "../src/core/paths.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

/** A working directory and a config home, each optionally holding an env file. */
function fixture(files: { local?: string; user?: string; extra?: string } = {}) {
  const root = tempDir();
  dirs.push(root);
  const cwd = path.join(root, "work");
  const configHome = path.join(root, "config");
  fs.mkdirSync(cwd);
  fs.mkdirSync(path.join(configHome, APP_DIR_NAME), { recursive: true });
  if (files.local !== undefined) fs.writeFileSync(path.join(cwd, ".env.local"), files.local);
  if (files.user !== undefined) fs.writeFileSync(path.join(configHome, APP_DIR_NAME, ".env"), files.user);
  if (files.extra !== undefined) fs.writeFileSync(path.join(cwd, "extra.env"), files.extra);
  return { cwd, env: { XDG_CONFIG_HOME: configHome } as NodeJS.ProcessEnv };
}

describe("normalizeUrl", () => {
  test("a bare host means https; the port is kept; path and slash are dropped", () => {
    assert.equal(normalizeUrl("192.168.0.1"), "https://192.168.0.1");
    assert.equal(normalizeUrl("192.168.0.1:8443"), "https://192.168.0.1:8443");
    assert.equal(normalizeUrl(" https://192.168.0.1/webpages/login.html "), "https://192.168.0.1");
    assert.equal(normalizeUrl("http://192.168.0.1/"), "http://192.168.0.1");
  });

  test("other schemes and garbage are usage errors", () => {
    assert.throws(() => normalizeUrl("ftp://192.168.0.1"), UsageError);
    assert.throws(() => normalizeUrl("https://"), UsageError);
  });
});

describe("parseBool", () => {
  test("accepts true/false, 1/0, yes/no, on/off in any case", () => {
    for (const t of ["true", "1", "YES", "On"]) assert.equal(parseBool(t, "K"), true);
    for (const f of ["false", "0", "no", "OFF"]) assert.equal(parseBool(f, "K"), false);
  });

  test("anything else names the key in a usage error", () => {
    assert.throws(() => parseBool("maybe", "ER8411_VERIFY_TLS"), /ER8411_VERIFY_TLS must be true or false/);
  });
});

describe("resolveSettings", () => {
  test("defaults when nothing is set", () => {
    const { cwd, env } = fixture();
    const s = resolveSettings({}, env, cwd);
    assert.equal(s.url, DEFAULT_URL);
    assert.equal(s.username, "admin");
    assert.equal(s.password, undefined);
    assert.equal(s.verifyTls, false);
    assert.equal(s.timeoutMs, 20_000);
    assert.deepEqual(s.sources, { url: "default", username: "default", password: "unset", verifyTls: "default", timeout: "default" });
  });

  test("order: flag > environment > --env-file > ./.env.local > config dir", () => {
    const { cwd, env } = fixture({
      user: "ER8411_URL=192.168.0.5\nER8411_USERNAME=user-file\nER8411_PASSWORD=p-user\nER8411_TIMEOUT=5\n",
      local: "ER8411_URL=192.168.0.4\nER8411_USERNAME=local-file\nER8411_PASSWORD=p-local\n",
      extra: "ER8411_URL=192.168.0.3\nER8411_USERNAME=extra-file\n",
    });
    const full = resolveSettings({ url: "192.168.0.1", envFile: "extra.env" }, { ...env, ER8411_URL: "192.168.0.2", ER8411_USERNAME: "from-env" }, cwd);
    assert.equal(full.url, "https://192.168.0.1");
    assert.equal(full.sources.url, "flag");
    assert.equal(full.username, "from-env");
    assert.equal(full.sources.username, "env");
    assert.equal(full.password, "p-local");
    assert.equal(full.sources.password, path.join(cwd, ".env.local"));
    assert.equal(full.timeoutMs, 5000);
    assert.equal(full.sources.timeout, path.join(env.XDG_CONFIG_HOME!, APP_DIR_NAME, ".env"));

    const noFlags = resolveSettings({ envFile: "extra.env" }, env, cwd);
    assert.equal(noFlags.url, "https://192.168.0.3");
    assert.equal(noFlags.username, "extra-file");
    const noExtra = resolveSettings({}, env, cwd);
    assert.equal(noExtra.url, "https://192.168.0.4");
  });

  test("an empty value falls through to the next layer", () => {
    const { cwd, env } = fixture({ local: "ER8411_PASSWORD=p-local\n" });
    const s = resolveSettings({}, { ...env, ER8411_PASSWORD: "" }, cwd);
    assert.equal(s.password, "p-local");
  });

  test("--env-file must exist; .env.local and the config file may be missing", () => {
    const { cwd, env } = fixture();
    assert.throws(() => resolveSettings({ envFile: "missing.env" }, env, cwd), (e) => e instanceof UsageError && /cannot read env file/.test(e.message));
    assert.doesNotThrow(() => resolveSettings({}, env, cwd));
  });

  test("the verify-TLS flag and variable are read as booleans", () => {
    const { cwd, env } = fixture();
    assert.equal(resolveSettings({ verifyTls: true }, env, cwd).verifyTls, true);
    assert.equal(resolveSettings({}, { ...env, ER8411_VERIFY_TLS: "yes" }, cwd).verifyTls, true);
    assert.throws(() => resolveSettings({}, { ...env, ER8411_VERIFY_TLS: "sometimes" }, cwd), UsageError);
  });

  test("the timeout must be a positive number of seconds", () => {
    const { cwd, env } = fixture();
    assert.equal(resolveSettings({ timeout: "2.5" }, env, cwd).timeoutMs, 2500);
    for (const bad of ["0", "-1", "soon"]) assert.throws(() => resolveSettings({ timeout: bad }, env, cwd), /positive number of seconds/);
  });
});

describe("describeSettings", () => {
  test("never contains the password", () => {
    const { cwd, env } = fixture();
    const secret = "placeholder-secret-value";
    const d = describeSettings(resolveSettings({}, { ...env, ER8411_PASSWORD: secret }, cwd));
    assert.equal(d.password, "set");
    assert.ok(!JSON.stringify(d).includes(secret));
    assert.equal(describeSettings(resolveSettings({}, env, cwd)).password, "not set");
  });
});

describe("paths", () => {
  test("stateDir and configDir follow XDG_STATE_HOME and XDG_CONFIG_HOME", () => {
    const base = path.join(path.sep, "placeholder");
    assert.equal(stateDir({ XDG_STATE_HOME: base }), path.join(base, APP_DIR_NAME));
    assert.equal(configDir({ XDG_CONFIG_HOME: base }), path.join(base, APP_DIR_NAME));
  });

  test("without XDG variables, each platform's default ends in the app directory", () => {
    assert.equal(path.basename(stateDir({})), APP_DIR_NAME);
    assert.equal(path.basename(configDir({})), APP_DIR_NAME);
  });
});
