// The login cache (ER8411.md, "State"): the router's session token (`stok`) and cookie, kept in
// <state dir>/session.json so that many commands share one login. Entries are keyed by router URL
// and username.
//
// A Node port of a Python session-locking guide (see ER8411.md). That guide locks the file itself with
// fcntl.flock, which Node does not offer and Windows lacks. Here a sibling lock file is created with
// O_EXCL ("wx"), which is atomic on every platform; the cache is then written to a temporary file and
// renamed over the old one, so a reader never sees a half-written file. A lock older than
// LOCK_STALE_MS, or held by a process that no longer exists, is taken over.
import fs from "node:fs";
import path from "node:path";
import { stateDir } from "./paths.ts";

export interface CachedSession {
  stok: string;
  cookie: string;
  /** ISO time of the login that produced the token. */
  loggedInAt: string;
}

interface CacheFile {
  version: 1;
  sessions: Record<string, CachedSession>;
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;

export function sessionKey(url: string, username: string): string {
  return `${url}|${username}`;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class SessionStore {
  file: string;

  constructor(dir: string = stateDir()) {
    this.file = path.join(dir, "session.json");
  }

  get(key: string): CachedSession | undefined {
    return this.read().sessions[key];
  }

  set(key: string, session: CachedSession): void {
    this.update((c) => {
      c.sessions[key] = session;
    });
  }

  delete(key: string): void {
    if (!fs.existsSync(this.file)) return;
    this.update((c) => {
      delete c.sessions[key];
    });
  }

  private read(): CacheFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<CacheFile>;
      if (parsed && parsed.version === 1 && parsed.sessions && typeof parsed.sessions === "object") {
        return { version: 1, sessions: parsed.sessions };
      }
    } catch {
      // Missing or unreadable cache: start empty. The worst case is one extra login.
    }
    return { version: 1, sessions: {} };
  }

  /** Read-modify-write under the exclusive lock. */
  private update(mutate: (cache: CacheFile) => void): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const release = this.lock();
    try {
      const cache = this.read();
      mutate(cache);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try {
        fs.chmodSync(this.file, 0o600);
      } catch {
        // chmod is a no-op or unsupported on some file systems (Windows): nothing more to do.
      }
    } finally {
      release();
    }
  }

  private lock(): () => void {
    const lockFile = `${this.file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        const fd = fs.openSync(lockFile, "wx", 0o600);
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        fs.closeSync(fd);
        return () => fs.rmSync(lockFile, { force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      if (this.lockIsStale(lockFile)) {
        fs.rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`session cache is locked by another process: ${lockFile} (delete it if no other rcli command is running)`);
      }
      sleepSync(50);
    }
  }

  private lockIsStale(lockFile: string): boolean {
    try {
      const stat = fs.statSync(lockFile);
      if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) return true;
      const owner = JSON.parse(fs.readFileSync(lockFile, "utf8")) as { pid?: number };
      return typeof owner.pid === "number" && owner.pid !== process.pid && !processAlive(owner.pid);
    } catch {
      // Vanished between open and stat, or still being written: try again.
      return false;
    }
  }
}
