// The login cache (src/core/session.ts): keying, lock, permissions, corrupt files.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { SessionStore, sessionKey } from "../src/core/session.ts";
import { removeDir, tempDir } from "./helpers.ts";

const dirs: string[] = [];
after(() => dirs.forEach(removeDir));

function store(): SessionStore {
  const d = tempDir();
  dirs.push(d);
  return new SessionStore(path.join(d, "state"));
}

const S1 = { stok: "token-1", cookie: "sysauth=one", loggedInAt: "2026-11-27T10:00:00.000Z" };
const S2 = { stok: "token-2", cookie: "sysauth=two", loggedInAt: "2026-11-27T11:00:00.000Z" };

describe("SessionStore", () => {
  test("sessionKey joins URL and username", () => {
    assert.equal(sessionKey("https://192.168.0.1", "admin"), "https://192.168.0.1|admin");
  });

  test("set, get and delete by key; two keys do not overwrite each other", () => {
    const s = store();
    const a = sessionKey("https://192.168.0.1", "admin");
    const b = sessionKey("https://192.168.0.1", "operator");
    assert.equal(s.get(a), undefined);
    s.set(a, S1);
    s.set(b, S2);
    assert.deepEqual(s.get(a), S1);
    assert.deepEqual(s.get(b), S2);
    s.delete(a);
    assert.equal(s.get(a), undefined);
    assert.deepEqual(new SessionStore(path.dirname(s.file)).get(b), S2);
  });

  test("delete on a missing cache creates nothing", () => {
    const s = store();
    s.delete("x");
    assert.equal(fs.existsSync(s.file), false);
  });

  test("a write leaves no temporary or lock file behind", () => {
    const s = store();
    s.set("k", S1);
    assert.deepEqual(fs.readdirSync(path.dirname(s.file)), ["session.json"]);
  });

  test("the cache file is 0600 and its directory 0700 (POSIX); on Windows it stays writable by its owner", () => {
    const s = store();
    s.set("k", S1);
    if (process.platform === "win32") {
      // Windows has no POSIX modes: Node reports 0666 for a writable file, and access is the user profile's ACL.
      assert.equal(fs.statSync(s.file).mode & 0o200, 0o200);
      return;
    }
    assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(s.file)).mode & 0o777, 0o700);
  });

  test("a corrupt or foreign cache reads as empty, and the next write repairs it", () => {
    const s = store();
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    fs.writeFileSync(s.file, "{not json");
    assert.equal(s.get("k"), undefined);
    fs.writeFileSync(s.file, JSON.stringify({ version: 2, sessions: { k: S1 } }));
    assert.equal(s.get("k"), undefined);
    s.set("k", S2);
    assert.deepEqual(JSON.parse(fs.readFileSync(s.file, "utf8")), { version: 1, sessions: { k: S2 } });
  });

  test("a lock left by a process that no longer exists is taken over", async () => {
    const s = store();
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    // A real process that has exited: its pid is free (or reused, which a 10 s age also covers).
    const child = spawn(process.execPath, ["-e", ""]);
    const pid = await new Promise<number>((resolve) => child.on("exit", () => resolve(child.pid!)));
    fs.writeFileSync(`${s.file}.lock`, JSON.stringify({ pid, at: Date.now() }));
    s.set("k", S1);
    assert.deepEqual(s.get("k"), S1);
    assert.equal(fs.existsSync(`${s.file}.lock`), false);
  });

  test("a lock older than 10 s is taken over", () => {
    const s = store();
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    const lock = `${s.file}.lock`;
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 0 }));
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    s.set("k", S1);
    assert.deepEqual(s.get("k"), S1);
  });

  test("a fresh lock held by a live process blocks, then fails naming the lock file", () => {
    const s = store();
    fs.mkdirSync(path.dirname(s.file), { recursive: true });
    const lock = `${s.file}.lock`;
    // The test runner that started this file is alive for the whole test.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    const t0 = Date.now();
    assert.throws(() => s.set("k", S1), (e: Error) => e.message.includes("session cache is locked") && e.message.includes(lock));
    assert.ok(Date.now() - t0 >= 4_500, "waited about 5 s before giving up");
    assert.equal(fs.existsSync(lock), true, "another process's lock is left alone");
  });
});
