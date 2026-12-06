// The router client: the one place that talks HTTP to the ER8411 (ER8411.md, "The backend").
//
// - Every call is POST <origin>/cgi-bin/luci/;stok=<token>/admin/<module>?form=<form>, body
//   `data=<url-encoded JSON>`. An answer is `{ "error_code": 0 | "0", "result": ... }`.
// - login() makes exactly one attempt. A refusal (error_code 700: wrong username or password, which
//   counts toward the router's account lockout) throws LoginRefusedError and is never retried.
// - A token the router no longer accepts causes exactly one fresh login, then the call is sent once
//   more. Observed on firmware 1.2.1: an unknown token answers HTTP 200 `{"error_code":704}`; an
//   unknown token sent with a session cookie answers HTTP 500 "Security Exception: Session ID is
//   invalid!".
// - The password is never logged or included in an error.
import http from "node:http";
import https from "node:https";
import { LoginRefusedError, RouterApiError, TransportError, UsageError } from "../core/errors.ts";
import { SessionStore, sessionKey, type CachedSession } from "../core/session.ts";
import type { Settings } from "../core/config.ts";

export const ERROR_LOGIN_REFUSED = "700";
export const ERROR_SESSION_INVALID = "704";

export type Params = Record<string, unknown> | unknown[];

export interface RouterAnswer {
  error_code?: number | string;
  result?: unknown;
  [key: string]: unknown;
}

interface HttpReply {
  status: number;
  body: string;
  setCookie: string | undefined;
}

/** A request as it would be sent, with the token hidden: what --dry-run prints. */
export interface RequestPreview {
  method: "POST";
  url: string;
  body: { method: string; params?: Params };
}

/** Thrown internally when the router rejects the token; call() turns it into one re-login. */
class SessionRejected extends Error {}

export function normalizeModule(module: string): string {
  return module.replace(/^\/+/, "").replace(/^admin\//, "");
}

function encrypt(text: string, nHex: string, eHex: string): string {
  // Unpadded RSA, the plaintext zero-filled on the right to the modulus width (js/libs/encrypt.js).
  const n = BigInt("0x" + nHex);
  const e = BigInt("0x" + eHex);
  const width = (n.toString(2).length + 7) >> 3;
  const msg = Buffer.from(text, "utf8");
  if (msg.length > width) throw new UsageError("password is too long for the router's login key");
  const block = Buffer.concat([msg, Buffer.alloc(width - msg.length)]);
  let base = BigInt("0x" + block.toString("hex")) % n;
  let exp = e;
  let r = 1n;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % n;
    base = (base * base) % n;
    exp >>= 1n;
  }
  const h = r.toString(16);
  return h.length % 2 ? "0" + h : h;
}

export class Er8411Client {
  settings: Settings;
  store: SessionStore | undefined;
  private session: CachedSession | undefined;
  private origin: URL;

  constructor(settings: Settings, store?: SessionStore) {
    this.settings = settings;
    this.store = store;
    this.origin = new URL(settings.url);
  }

  private get key(): string {
    return sessionKey(this.settings.url, this.settings.username);
  }

  /** The current session: in memory, else from the cache. Does not log in. */
  currentSession(): CachedSession | undefined {
    if (!this.session && this.store) this.session = this.store.get(this.key);
    return this.session;
  }

  private post(path: string, body: string, cookie: string | undefined): Promise<HttpReply> {
    const isHttps = this.origin.protocol === "https:";
    const transport = isHttps ? https : http;
    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          protocol: this.origin.protocol,
          hostname: this.origin.hostname,
          port: this.origin.port || (isHttps ? 443 : 80),
          method: "POST",
          path,
          timeout: this.settings.timeoutMs,
          ...(isHttps ? { rejectUnauthorized: this.settings.verifyTls } : {}),
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(body),
            Referer: `${this.origin.origin}/webpages/login.html`,
            ...(cookie ? { Cookie: cookie } : {}),
          },
        },
        (res) => {
          const sc = res.headers["set-cookie"];
          let data = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => (data += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data, setCookie: sc?.[0]?.split(";")[0] }));
          res.on("error", reject);
        },
      );
      req.on("timeout", () => req.destroy(new Error(`no answer within ${this.settings.timeoutMs / 1000} s`)));
      req.on("error", (err: NodeJS.ErrnoException) => {
        const tlsHint =
          err.code && /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(err.code)
            ? " (the router's certificate is not trusted; pass --insecure or set ER8411_VERIFY_TLS=false)"
            : "";
        reject(new TransportError(`cannot reach ${this.settings.url}: ${err.message}${tlsHint}`, { code: err.code }));
      });
      req.end(body);
    });
  }

  private static encode(payload: unknown): string {
    return "data=" + encodeURIComponent(JSON.stringify(payload));
  }

  private static parse(reply: HttpReply, what: string): RouterAnswer {
    if (reply.status === 500 && /Session ID is invalid/i.test(reply.body)) throw new SessionRejected();
    if (reply.status !== 200) {
      throw new TransportError(`${what}: router answered HTTP ${reply.status}`, {
        http_status: reply.status,
        body: reply.body.slice(0, 200),
      });
    }
    try {
      return JSON.parse(reply.body) as RouterAnswer;
    } catch {
      throw new TransportError(`${what}: router answer is not JSON`, { http_status: reply.status, body: reply.body.slice(0, 200) });
    }
  }

  /** One login attempt. Never retried: a refusal can count toward the router's account lockout. */
  async login(): Promise<CachedSession> {
    const password = this.settings.password;
    if (!password) {
      throw new UsageError("no router password: set ER8411_PASSWORD in .env.local or the environment (see .env.local.example)");
    }
    const lang = Er8411Client.parse(await this.post("/cgi-bin/luci/;stok=/locale?form=lang", "operation=read", undefined), "login step 1 (locale)");
    const uptime = (lang.result as { uptime?: unknown } | undefined)?.uptime;
    const keyAnswer = Er8411Client.parse(
      await this.post("/cgi-bin/luci/;stok=/login?form=login", Er8411Client.encode({ method: "get" }), undefined),
      "login step 2 (public key)",
    );
    const key = (keyAnswer.result as { password?: unknown } | undefined)?.password;
    if (uptime === undefined || !Array.isArray(key) || typeof key[0] !== "string" || typeof key[1] !== "string") {
      throw new TransportError("the router did not send its uptime and login key; no login was attempted");
    }
    const reply = await this.post(
      "/cgi-bin/luci/;stok=/login?form=login",
      Er8411Client.encode({
        method: "login",
        params: { username: this.settings.username, password: encrypt(`${password}_${uptime}`, key[0], key[1]) },
      }),
      undefined,
    );
    let answer: RouterAnswer;
    try {
      answer = Er8411Client.parse(reply, "login");
    } catch (err) {
      if (err instanceof SessionRejected) throw new LoginRefusedError("unknown", "login refused (session rejected). Not retrying.");
      throw err;
    }
    const code = String(answer.error_code ?? "missing");
    const stok = (answer.result as { stok?: unknown } | undefined)?.stok;
    if (code !== "0" || typeof stok !== "string") {
      const reason =
        code === ERROR_LOGIN_REFUSED
          ? "wrong username or password. Failed logins count toward the router's account lockout, so this was not retried"
          : "login refused. Not retrying";
      throw new LoginRefusedError(code, `${reason} (error_code ${code})`);
    }
    this.session = { stok, cookie: reply.setCookie ?? "", loggedInAt: new Date().toISOString() };
    this.store?.set(this.key, this.session);
    return this.session;
  }

  private async send(session: CachedSession, module: string, form: string, method: string, params?: Params): Promise<RouterAnswer> {
    const payload = params === undefined ? { method } : { method, params };
    const path = `/cgi-bin/luci/;stok=${session.stok}/admin/${module}?form=${encodeURIComponent(form)}`;
    const reply = await this.post(path, Er8411Client.encode(payload), session.cookie || undefined);
    if (reply.setCookie && reply.setCookie !== session.cookie) {
      session.cookie = reply.setCookie;
      this.store?.set(this.key, session);
    }
    const answer = Er8411Client.parse(reply, `${module}?form=${form} ${method}`);
    if (String(answer.error_code) === ERROR_SESSION_INVALID) throw new SessionRejected();
    return answer;
  }

  /**
   * Calls one endpoint and returns its `result`. Logs in first when there is no cached token; when
   * the router rejects the token, logs in once more and resends once.
   */
  async call(module: string, form: string, method: string, params?: Params): Promise<unknown> {
    return (await this.callRaw(module, form, method, params)).result;
  }

  /** Like call(), but returns the whole answer (error_code, result, and anything else). */
  async callRaw(module: string, form: string, method: string, params?: Params): Promise<RouterAnswer> {
    const mod = normalizeModule(module);
    let session = this.currentSession();
    let fresh = false;
    if (!session) {
      session = await this.login();
      fresh = true;
    }
    let answer: RouterAnswer;
    try {
      answer = await this.send(session, mod, form, method, params);
    } catch (err) {
      if (!(err instanceof SessionRejected)) throw err;
      this.forget();
      if (fresh) throw new TransportError("the router rejected a token it had just issued");
      session = await this.login();
      try {
        answer = await this.send(session, mod, form, method, params);
      } catch (err2) {
        if (err2 instanceof SessionRejected) throw new TransportError("the router rejected a token it had just issued");
        throw err2;
      }
    }
    const code = String(answer.error_code ?? "missing");
    if (code !== "0") throw new RouterApiError(code, { module: mod, form, method });
    return answer;
  }

  /** Reads the router's uptime and language without logging in. */
  async publicInfo(): Promise<Record<string, unknown>> {
    const answer = Er8411Client.parse(await this.post("/cgi-bin/luci/;stok=/locale?form=lang", "operation=read", undefined), "locale");
    return (answer.result as Record<string, unknown>) ?? {};
  }

  /** Logs out the current session (if any) and removes it from the cache. Never logs in. */
  async logout(): Promise<boolean> {
    const session = this.currentSession();
    if (!session) return false;
    try {
      await this.send(session, "system", "logout", "logout");
    } catch (err) {
      // An already-expired token needs no logout.
      if (!(err instanceof SessionRejected)) throw err;
    } finally {
      this.forget();
    }
    return true;
  }

  /** Drops the session from memory and cache. */
  forget(): void {
    this.session = undefined;
    this.store?.delete(this.key);
  }

  /** The request call() would send, with the token hidden. */
  preview(module: string, form: string, method: string, params?: Params): RequestPreview {
    return {
      method: "POST",
      url: `${this.settings.url}/cgi-bin/luci/;stok=<token>/admin/${normalizeModule(module)}?form=${form}`,
      body: params === undefined ? { method } : { method, params },
    };
  }
}
