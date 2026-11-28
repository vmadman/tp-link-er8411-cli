// A fake TP-Link ER8411 for unit tests: an HTTP server on 127.0.0.1 (random port) that speaks the
// router's API as ER8411.md describes it, with placeholder data only.
//
// - Login: locale?form=lang (uptime), login?form=login get (RSA public key, generated here with
//   node:crypto), login?form=login login (the password is decrypted and checked; error_code 700 on
//   a mismatch). A good login answers a fresh stok and a Set-Cookie.
// - Calls: /cgi-bin/luci/;stok=<token>/admin/<module>?form=<form>, body data=<JSON>. An unknown
//   token answers error_code 704 (or HTTP 500 "Session ID is invalid!" with `invalidAs500`).
// - A small in-memory router: WANs, routing table, Online Detection, load balancing, Link Backup,
//   log, firmware, diagnostics. Tests change `state` directly to simulate events.
// Every address is a LAN address in 192.168.0.0/24 or a documentation address (198.51.100.0/24,
// 203.0.113.0/24); MAC addresses are 00:00:00:00:00:xx.
import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";

type Json = Record<string, unknown>;

export interface FakeWan {
  id: string;
  label: string;
  proto: string;
  link: boolean;
  /** The Online Detection verdict while the link is up. */
  online: boolean;
  ip: string;
  netmask: string;
  gateway: string;
  dns1: string;
  dns2: string;
  /** Metric of this WAN's default route while it is up. */
  metric: number;
  /** The WAN page's Host Name (field `hostname` of wanconfig): the WAN's alias when proto is dhcp. */
  hostname?: string;
}

export interface FakeLogLine {
  time: string;
  type: string;
  level: string;
  content: string;
}

export interface FakeState {
  wans: FakeWan[];
  balanceGlobal: Json;
  balanceBasic: Json;
  lineBackup: Json[];
  detection: Json[];
  policy: Json[];
  staticRoutes: Json[];
  log: FakeLogLine[];
  firmware: Json;
  clock: Json;
  logSetting: Json;
}

export interface Recorded {
  module: string;
  form: string;
  method: string;
  params: unknown;
}

/** An answer a test installs for one endpoint: a JSON answer, or a raw HTTP reply. */
export type Override = (method: string, params: unknown) => { status: number; body: string } | Json;

export function defaultState(): FakeState {
  return {
    wans: [
      { id: "1", label: "SFP+ WAN1", proto: "dhcp", link: true, online: true, ip: "203.0.113.10", netmask: "255.255.255.0", gateway: "203.0.113.1", dns1: "203.0.113.53", dns2: "0.0.0.0", metric: 0, hostname: "Fiber" },
      { id: "2", label: "WAN2", proto: "dhcp", link: true, online: true, ip: "198.51.100.20", netmask: "255.255.255.0", gateway: "198.51.100.1", dns1: "198.51.100.53", dns2: "0.0.0.0", metric: 10, hostname: "Cable" },
    ],
    balanceGlobal: { global_state: "on" },
    balanceBasic: { special_state: "off", balance_state: "off" },
    lineBackup: [{ master_iface: "WAN1", slave_iface: "WAN2", mode: "fault_all", timeobj: "--", state: "on", t_master_label: "SFP+ WAN1", t_slave_label: "WAN2" }],
    detection: [
      { interface: "WAN1", t_label: "SFP+ WAN1", mode: "manual", gateway: "8.8.8.8", dns: "1.1.1.1", index: 0 },
      { interface: "WAN2", t_label: "WAN2", mode: "manual", gateway: "8.8.8.8", dns: "1.1.1.1", index: 1 },
    ],
    policy: [],
    staticRoutes: [],
    // Newest first, as the router answers.
    log: [
      { time: "2026-11-27 10:05:00", type: "WEB", level: "INFO", content: "192.168.0.100 logged into the web interface successfully." },
      { time: "2026-11-27 10:03:10", type: "ONLINE_DECTION", level: "INFO", content: "[00:00:00:00:00:01]: The online detection result of [SFP+ WAN1] was online." },
      { time: "2026-11-27 10:03:00", type: "LOGGER", level: "NOTICE", content: "[SFP+ WAN1] of [00:00:00:00:00:01] is up." },
      { time: "2026-11-27 10:02:00", type: "DHCP_CLIENT", level: "INFO", content: "WAN2: DHCP client renewing IP succeeded. (IP-Address=198.51.100.20, Mask=255.255.255.0, Gateway=198.51.100.1)" },
      { time: "2026-11-27 10:01:05", type: "ONLINE_DECTION", level: "WARNING", content: "[00:00:00:00:00:01]: The online detection result of [SFP+ WAN1] was offline." },
      { time: "2026-11-27 10:01:00", type: "LOGGER", level: "WARNING", content: "[SFP+ WAN1] of [00:00:00:00:00:01] is down." },
      { time: "2026-11-27 10:00:00", type: "DHCP_CLIENT", level: "INFO", content: "WAN2: DHCP client getting IP succeeded. (IP-Address=198.51.100.20, Mask=255.255.255.0, Gateway=198.51.100.1)" },
      { time: "2026-11-27 09:59:00", type: "DHCP_SERVER", level: "INFO", content: "Assigned 192.168.0.100 to 00:00:00:00:00:10." },
    ],
    firmware: { model: "ER8411", hardware_version: "ER8411 v1.0", firmware_version: "1.4.11 Build 20261020 Rel.00000", sn: "Y0000000000" },
    clock: { date: "11/27/2026", time: "10:10:00" },
    logSetting: { level_switch: "off", level: "INFO", module_switch: "off", module: "all", log_send: "off", send_server: "0.0.0.0", refresh: "off" },
  };
}

function b64ToBig(s: string): bigint {
  return BigInt("0x" + Buffer.from(s, "base64url").toString("hex"));
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = base % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
}

const PING_TEXT = (target: string, count: number) =>
  [
    `PING ${target} (${target}): 64 data bytes`,
    ...Array.from({ length: count }, (_, i) => `Reply from ${target}:  bytes=64  ttl=57  seq=${i + 1}  time=1${i}.500 ms`),
    "",
    "--- Ping Statistic ---",
    `Packets: Sent=${count}, Received=${count}, Lost=0 (0.00% loss)`,
    `Round-trip min/avg/max = 10.500/1${Math.floor((count - 1) / 2)}.500/1${count - 1}.500 ms`,
  ].join("\n");

const TRACE_TEXT = (target: string) =>
  [`traceroute to ${target}, 3 hops max`, " 1  192.168.0.1 (192.168.0.1)  0.700 ms  0.650 ms  0.600 ms", " 2  *  *  *", ` 3  ${target} (${target})  12.100 ms  12.000 ms  11.900 ms`, "Trace Complete."].join("\n");

export class FakeRouter {
  username: string;
  password: string;
  uptime: number;
  state: FakeState;
  /** Every admin call, in order. */
  requests: Recorded[] = [];
  /** POSTs of method "login" (good or bad). */
  loginAttempts = 0;
  /** Logins that issued a token. */
  logins = 0;
  /** The plaintexts the fake decrypted from login attempts, as bytes (zero padding included). */
  decrypted: Buffer[] = [];
  /** Headers of the last admin call. */
  lastHeaders: http.IncomingHttpHeaders = {};
  /** Answer an unknown token with HTTP 500 "Session ID is invalid!" instead of error_code 704. */
  invalidAs500 = false;
  /** Reject every token, even fresh ones (a router that keeps answering 704). */
  rejectAllTokens = false;
  overrides = new Map<string, Override>();
  url = "";

  private server: http.Server;
  private tokens = new Map<string, string>();
  private keyN: bigint;
  private keyE: bigint;
  private keyD: bigint;
  private diag = { polls: 0, params: {} as Json };

  constructor(opts: { username?: string; password?: string; uptime?: number; state?: FakeState } = {}) {
    this.username = opts.username ?? "admin";
    this.password = opts.password ?? "placeholder-password";
    this.uptime = opts.uptime ?? 123456;
    this.state = opts.state ?? defaultState();
    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 1024 });
    const jwk = privateKey.export({ format: "jwk" });
    this.keyN = b64ToBig(jwk.n!);
    this.keyE = b64ToBig(jwk.e!);
    this.keyD = b64ToBig(jwk.d!);
    this.server = http.createServer((req, res) => this.handle(req, res));
  }

  static async start(opts: ConstructorParameters<typeof FakeRouter>[0] = {}): Promise<FakeRouter> {
    const r = new FakeRouter(opts);
    await new Promise<void>((resolve) => r.server.listen(0, "127.0.0.1", resolve));
    r.url = `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`;
    return r;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Width of the RSA modulus in bytes. */
  get keyBytes(): number {
    return (this.keyN.toString(2).length + 7) >> 3;
  }

  /** Forgets every issued token, as when the router's sessions expire. */
  expireTokens(): void {
    this.tokens.clear();
  }

  /** Admin calls whose method changes something (anything but get and the diagnostic polls). */
  writes(): Recorded[] {
    return this.requests.filter((r) => !["get", "continue", "start", "stop", "logout"].includes(r.method));
  }

  calls(module: string, form: string, method?: string): Recorded[] {
    return this.requests.filter((r) => r.module === module && r.form === form && (method === undefined || r.method === method));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (body += c));
    req.on("end", () => {
      const reply = this.route(req, body);
      res.writeHead(reply.status, { "Content-Type": "application/json", ...(reply.cookie ? { "Set-Cookie": reply.cookie } : {}) });
      res.end(reply.body);
    });
  }

  private json(answer: Json, cookie?: string) {
    return { status: 200, body: JSON.stringify(answer), cookie };
  }

  private route(req: http.IncomingMessage, body: string): { status: number; body: string; cookie?: string } {
    const url = req.url ?? "";
    const form = new URLSearchParams(body);
    const data = form.get("data");
    let payload: { method?: string; params?: unknown } = {};
    if (data) {
      try {
        payload = JSON.parse(data);
      } catch {
        return { status: 400, body: "bad data" };
      }
    }
    if (url.startsWith("/cgi-bin/luci/;stok=/locale?form=lang")) {
      return this.json({ error_code: 0, result: { locale: "en_US", force: false, uptime: this.uptime } });
    }
    if (url.startsWith("/cgi-bin/luci/;stok=/login?form=login")) {
      if (payload.method === "get") return this.json({ error_code: 0, result: { password: [this.keyN.toString(16), this.keyE.toString(16)] } });
      if (payload.method === "login") return this.login(payload.params as Json);
      return this.json({ error_code: 1 });
    }
    const m = /^\/cgi-bin\/luci\/;stok=([^/]*)\/admin\/([^?]+)\?form=([^&]+)/.exec(url);
    if (!m) return { status: 404, body: "not found" };
    const [, stok, module, formName] = m;
    const method = payload.method ?? "";
    this.lastHeaders = req.headers;
    if (this.rejectAllTokens || !this.tokens.has(stok)) {
      if (this.invalidAs500 && req.headers.cookie) return { status: 500, body: "Security Exception: Session ID is invalid!" };
      return this.json({ error_code: 704 });
    }
    this.requests.push({ module, form: decodeURIComponent(formName), method, params: payload.params });
    const key = `${module}?form=${decodeURIComponent(formName)}`;
    const override = this.overrides.get(key);
    if (override) {
      const r = override(method, payload.params);
      if (typeof r.status === "number" && typeof r.body === "string") return { status: r.status, body: r.body };
      return this.json(r as Json);
    }
    if (key === "system?form=logout") {
      this.tokens.delete(stok);
      return this.json({ error_code: 0, result: {} });
    }
    return this.json(this.endpoint(key, method, payload.params));
  }

  private login(params: Json) {
    this.loginAttempts++;
    const hex = String(params?.password ?? "");
    let plain = Buffer.alloc(0);
    try {
      const m = modPow(BigInt("0x" + hex), this.keyD, this.keyN);
      plain = Buffer.from(m.toString(16).padStart(this.keyBytes * 2, "0"), "hex");
    } catch {
      // not a number: a refused login
    }
    this.decrypted.push(plain);
    const expected = Buffer.concat([Buffer.from(`${this.password}_${this.uptime}`, "utf8")]);
    const padded = Buffer.concat([expected, Buffer.alloc(Math.max(0, this.keyBytes - expected.length))]);
    if (params?.username !== this.username || !plain.equals(padded)) return this.json({ error_code: 700, result: { attemptsAllowed: 9 } });
    this.logins++;
    const stok = crypto.randomBytes(16).toString("hex");
    const cookie = `sysauth=${crypto.randomBytes(8).toString("hex")}`;
    this.tokens.set(stok, cookie);
    return this.json({ error_code: 0, result: { stok } }, `${cookie}; path=/; HttpOnly`);
  }

  private wan(id: unknown): FakeWan | undefined {
    return this.state.wans.find((w) => w.id === String(id));
  }

  private status2(withUp: boolean): Json {
    const normal = this.state.wans.map((w) => ({
      t_name: `WAN${w.id}`,
      t_label: w.label,
      t_proto: w.proto,
      ...(withUp ? { t_isup: w.link } : {}),
      ipaddr: w.link ? w.ip : "",
      netmask: w.link ? w.netmask : "",
      gateway: w.link ? w.gateway : "",
      dns1: w.link ? w.dns1 : "",
      dns2: w.link ? w.dns2 : "",
    }));
    normal.push({ t_name: "LAN1", t_label: "LAN1", t_proto: "static", ...(withUp ? { t_isup: true } : {}), ipaddr: "192.168.0.1", netmask: "255.255.255.0", gateway: "", dns1: "", dns2: "" });
    return { normal, vpn: [] };
  }

  /** A complete-record set: refuses a record missing any current key (error 15102), like the router. */
  private setRecord(target: Json, params: unknown): Json {
    const p = (params ?? {}) as Json;
    if (Object.keys(target).some((k) => !(k in p))) return { error_code: 15102 };
    for (const k of Object.keys(target)) delete target[k];
    Object.assign(target, p);
    return { error_code: 0, result: {} };
  }

  private listChange(list: Json[], method: string, params: unknown): Json {
    const p = (params ?? {}) as Json;
    if (method === "add") {
      list.push({ ...(p.new as Json) });
      return { error_code: 0, result: {} };
    }
    if (method === "set") {
      const i = Number(p.index);
      if (!list[i]) return { error_code: 1 };
      Object.assign(list[i], p.new as Json);
      return { error_code: 0, result: {} };
    }
    if (method === "delete") {
      // The real router (firmware 1.2.1) fails a delete whose index is a number; the web page sends text.
      if (typeof p.index === "number") return { error_code: 1 };
      const i = p.index !== undefined ? Number(p.index) : list.findIndex((e, n) => String(e.key ?? `key-${n}`) === String(p.key));
      if (!list[i]) return { error_code: 1 };
      list.splice(i, 1);
      return { error_code: 0, result: {} };
    }
    return { error_code: 0, result: list };
  }

  private endpoint(key: string, method: string, params: unknown): Json {
    const s = this.state;
    const p = (params ?? {}) as Json;
    const ok = (result: unknown, extra: Json = {}) => ({ error_code: 0, result, ...extra });
    switch (key) {
      case "interface_wan?form=wanmode":
        return ok({ wan_numbers: s.wans.map((w) => Number(w.id)), wan_names: s.wans.map((w) => ({ index: w.id, name: w.label })) });
      case "interface?form=status2":
        return ok(this.status2(true));
      case "interface?form=status":
        return ok(this.status2(false));
      case "interface_wan?form=wanconfig": {
        const w = this.wan(p.wan_id);
        return w ? ok({ proto: w.proto, mtu: 1500, hostname: w.hostname ?? "", uplink: 1000000, downlink: 1000000 }) : { error_code: 1 };
      }
      case "interface_wan?form=status": {
        const w = this.wan(p.wan_id);
        if (!w) return { error_code: 1 };
        return ok({ t_isup: w.link, ipaddr: w.link ? w.ip : "", netmask: w.link ? w.netmask : "", gateway: w.link ? w.gateway : "", dns1: w.link ? w.dns1 : "", dns2: "" });
      }
      case "interface_wan?form=connect":
      case "interface_wan?form=disconnect": {
        const w = this.wan(p.wan_id);
        if (!w || method !== "set") return { error_code: 1 };
        w.link = key.endsWith("connect") && !key.endsWith("disconnect");
        return ok({});
      }
      case "online?form=online":
        if (method === "set") {
          const i = Number(p.index);
          const n = (p.new ?? {}) as Json;
          if (!s.detection[i]) return { error_code: 1 };
          for (const f of ["mode", "gateway", "dns"]) if (n[f] !== undefined) s.detection[i][f] = n[f];
          return ok({});
        }
        return ok(s.detection.map((d) => ({ ...d, state: this.onlineOf(String(d.interface)) })));
      case "online?form=state":
        return ok(s.detection.map((d) => ({ interface: d.interface, t_label: d.t_label, state: this.onlineOf(String(d.interface)) })));
      case "routing?form=system_routetbl":
        return ok([
          ...s.wans.filter((w) => w.link).map((w) => ({ dest: "0.0.0.0", mask: "0.0.0.0", gateway: w.gateway, interface: `WAN${w.id}`, t_label: w.label, metric: String(w.metric) })),
          { dest: "192.168.0.0", mask: "255.255.255.0", gateway: "0.0.0.0", interface: "LAN1", t_label: "LAN1", metric: "0" },
        ]);
      case "routing?form=static_routing":
        return this.listChange(s.staticRoutes, method, params);
      case "balance?form=balance_global":
        return method === "set" ? this.setRecord(s.balanceGlobal, params) : ok({ ...s.balanceGlobal });
      case "balance?form=balance_basic":
        return method === "set" ? this.setRecord(s.balanceBasic, params) : ok({ ...s.balanceBasic });
      case "balance?form=interface":
        return ok(s.wans.map((w) => ({ interface: `WAN${w.id}`, t_label: w.label, balance: "1" })));
      case "balance?form=line_backup": {
        const r = this.listChange(s.lineBackup, method, params);
        return method === "get" ? { ...r, others: { max_rules: 8 } } : r;
      }
      case "time_mngt?form=timeobj_list":
        return ok([{ entry_name: "Any" }, { entry_name: "Office" }]);
      case "policy_route?form=policy_route":
        return this.listChange(s.policy, method, params);
      case "service?form=service":
        return ok([{ name: "ALL" }, { name: "HTTP" }]);
      case "ipgroup?form=ipgroup_list":
        return ok([{ name: "IPGROUP_ANY" }, { name: "IPGROUP_LAN" }]);
      case "logger?form=loglist": {
        const size = Number(p.page_size ?? 50);
        const page = Number(p.page_num ?? 1);
        return ok(s.log.slice((page - 1) * size, page * size).map((l, i) => ({ key: `key-${i}`, ...l })), { others: { total_log: s.log.length, page_num: page } });
      }
      case "logger?form=setting":
        return ok({ ...s.logSetting });
      case "firmware?form=upgrade":
        return ok({ ...s.firmware });
      case "time?form=settings":
        return ok({ ...s.clock });
      case "sys_status?form=cpu_usage":
        return ok({ core1: 5, core2: "7" });
      case "sys_status?form=mem_usage":
        return ok({ mem: 31 });
      case "diagnostic?form=diag":
        return this.diagnostic(method, p);
      default:
        // How firmware without an endpoint answers it (ER8411.md, "Firmware differences").
        return { error_code: 1014 };
    }
  }

  private onlineOf(iface: string): "up" | "down" {
    const w = this.state.wans.find((x) => `WAN${x.id}` === iface);
    return w && w.link && w.online ? "up" : "down";
  }

  private diagnostic(method: string, p: Json): Json {
    if (method === "start") {
      this.diag = { polls: 0, params: p };
      return { error_code: 0, result: { finish: 0, my_result: "" } };
    }
    if (method === "continue") {
      this.diag.polls++;
      const target = String(this.diag.params.ipaddr ?? "");
      const text = this.diag.params.type === "1" ? TRACE_TEXT(target) : PING_TEXT(target, Number(this.diag.params.count ?? 4));
      return { error_code: 0, result: { finish: 1, my_result: text } };
    }
    if (method === "stop") return { error_code: 0, result: {} };
    return { error_code: 1 };
  }
}
