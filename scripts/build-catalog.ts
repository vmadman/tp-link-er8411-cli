// Builds src/catalog/endpoints.json from the web pages of TP-Link's ER8411 GPL firmware.
//
// Usage: node scripts/build-catalog.ts <firmware www/webpages directory>
//
// How the web pages turn UI operations into the JSON "method" sent to the router
// (js/su/data/proxy.js, js/su/data/store.js, js/su/widget/form/form.js, js/su/widget/grid/grid.js):
//
//   Proxy.read(data)      -> {"method": "get"}      (data may override it, e.g. {method: "check"})
//   Proxy.write(data)     -> {"method": "set"}      (data may override it, e.g. {method: "add"})
//   Store.load()          -> proxy.read  -> "get"
//   Store.update(key, d)  -> proxy.write -> "set"
//   Store.insert(i, d)    -> proxy.write -> "add"
//   Store.remove(keys)    -> proxy.write -> "delete"  (or "delete_all" when delete_all is passed)
//   form widget           -> load = proxy.read ("get"), submit = proxy.write ("set")
//   grid widget           -> store.load ("get"); the toolbar `operation` option decides the rest:
//                            "add" -> "add", "edit"/"enable"/"disable" -> "set", "delete" -> "delete"
//   Other methods (check, loadcfg, factory, reboot, ...) are passed explicitly as {method: "..."}.
//
// Per endpoint, methods are found by tracing the URL through variables to Proxy objects and then
// to the form, grid or direct read/write call that uses them. This is a heuristic: when a page
// has several grids, each store-bound endpoint on it receives the union of the grids' operations.
// Field names come only from the sample data files (keys, never values).

import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const METHOD_MAPPING: Record<string, string> = {
  read: "get",
  write: "set",
  load: "get",
  update: "set",
  insert: "add",
  remove: "delete",
  remove_all: "delete_all",
  form_load: "get",
  form_submit: "set",
};

interface Endpoint {
  module: string;
  form: string;
  admin: boolean;
  menu: Set<string>;
  menuPaths: string[][];
  pages: Set<string>;
  methods: Set<string>;
  fields: string[];
}

const root = process.argv[2];
if (!root || !existsSync(join(root, "pages", "userrpm"))) {
  console.error("Usage: node scripts/build-catalog.ts <firmware www/webpages directory>");
  process.exit(1);
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const outFile = join(repoRoot, "src", "catalog", "endpoints.json");

const read = (p: string): string => readFileSync(p, "utf8");

/** Removes block comments and whole-line `//` comments. */
function stripComments(s: string): string {
  return s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

/** Returns the text of the balanced {...} block whose "{" is at index `open`. */
function balanced(s: string, open: number): string {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth === 0) return s.slice(open, i + 1);
  }
  return s.slice(open);
}

// ---------------------------------------------------------------- labels

const lan = stripComments(read(join(root, "locale", "en_US", "lan.js")));
const namespaceCache = new Map<string, Map<string, string>>();
function label(ref: string): string {
  // ref like "MENU.SYS_STATUS" or "MENU.X.Y"
  const parts = ref.split(".");
  const ns = parts[0];
  let map = namespaceCache.get(ns);
  if (!map) {
    map = new Map();
    const m = new RegExp(`\\b${ns}\\s*:\\s*\\{`).exec(lan);
    if (m) {
      const block = balanced(lan, m.index + m[0].length - 1);
      for (const kv of block.matchAll(/(\w+)\s*:\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')/g)) {
        if (!map.has(kv[1])) map.set(kv[1], (kv[2] ?? kv[3]).replace(/&nbsp;/g, " "));
      }
    }
    namespaceCache.set(ns, map);
  }
  return map.get(parts[parts.length - 1]) ?? parts[parts.length - 1];
}

// ---------------------------------------------------------------- menu

/** Menu entries: page file name -> English menu paths. */
const menuByPage = new Map<string, string[][]>();
{
  const adv = stripComments(read(join(root, "pages", "frame", "advanced.html")));
  const start = adv.indexOf("var advMenuList");
  const open = adv.indexOf("{", start);
  const block = balanced(adv, open);
  interface Frame { text?: string }
  const stack: Frame[] = [];
  const tokens = /\{|\}|\btext\s*:\s*(?:\$\.su\.CHAR\.([\w.]+)|"([^"]*)"|'([^']*)')|\burl\s*:\s*"([^"]*)"/g;
  for (const t of block.matchAll(tokens)) {
    if (t[0] === "{") stack.push({});
    else if (t[0] === "}") stack.pop();
    else if (t[0].startsWith("text")) {
      stack[stack.length - 1].text = t[1] ? label(t[1]) : (t[2] ?? t[3]);
    } else {
      const path = stack.map((f) => f.text).filter((x): x is string => !!x);
      if (path.length === 0 || /^testMenu/.test(path[0]) || /^blank/.test(t[4])) continue;
      const page = basename(t[4]);
      const list = menuByPage.get(page) ?? [];
      if (!list.some((p) => p.join("\u0000") === path.join("\u0000"))) list.push(path);
      menuByPage.set(page, list);
    }
  }
}

// ---------------------------------------------------------------- endpoints

const endpoints = new Map<string, Endpoint>();
function endpoint(module: string, form: string, admin: boolean): Endpoint {
  const key = `${admin ? "" : "!"}${module}?${form}`;
  let e = endpoints.get(key);
  if (!e) {
    e = { module, form, admin, menu: new Set(), menuPaths: [], pages: new Set(), methods: new Set(), fields: [] };
    endpoints.set(key, e);
  }
  return e;
}

const URL_RE = /\/(admin\/)?([A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)\?form=([A-Za-z0-9_]+)/g;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function explicitMethod(text: string, from: number, len = 220): string | null {
  let win = text.slice(from, from + len);
  const next = win.slice(1).search(/\b\w+\.(?:read|write)\(/);
  if (next >= 0) win = win.slice(0, next + 1);
  const m = /["']?method["']?\s*:\s*["'](\w+)["']/.exec(win);
  return m ? m[1] : null;
}

const pagesDirs = ["userrpm", "frame"];
let pagesScanned = 0;
const pagesWithout: string[] = [];

for (const dir of pagesDirs) {
  const full = join(root, "pages", dir);
  for (const file of readdirSync(full).sort()) {
    if (!file.endsWith(".html")) continue;
    pagesScanned++;
    const text = stripComments(read(join(full, file)));
    // Group literal URLs found on this page.
    const found = new Map<string, { ep: Endpoint; literals: string[] }>();
    for (const m of text.matchAll(URL_RE)) {
      // The `/admin/` part is optional; require it, or a $.su.url( call, to avoid noise.
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      if (!m[1] && !/su\.url\(\s*["']$/.test(before)) continue;
      const ep = endpoint(m[2], m[3], !!m[1]);
      ep.pages.add(file);
      const k = `${ep.admin}|${ep.module}|${ep.form}`;
      const entry = found.get(k) ?? { ep, literals: [] };
      entry.literals.push(m[0]);
      found.set(k, entry);
    }
    if (found.size === 0) {
      pagesWithout.push(file);
      continue;
    }
    // Operations declared by grids on this page.
    const gridOps = new Set<string>();
    for (const g of text.matchAll(/\boperation\s*:\s*(\[[^\]]*\]|"[^"]*"|'[^']*')/g)) {
      for (const tok of g[1].matchAll(/[A-Za-z_-]+/g)) {
        const t = tok[0];
        if (t === "add") gridOps.add("add");
        else if (t === "delete" || t === "delete-all") gridOps.add("delete");
        else if (t === "edit" || t === "enable" || t === "disable") gridOps.add("set");
      }
    }
    const hasEditor = /\.grid\(\s*['"]getEditor['"]|\beditor\s*:/.test(text);
    if (hasEditor) {
      gridOps.add("add");
      gridOps.add("set");
    }

    for (const { ep, literals } of found.values()) {
      const methods = ep.methods;
      // Aliases: variables holding the URL, then Proxy variables built from it.
      const aliases = new Set<string>();
      const urlLits = new Set(literals);
      for (const lit of urlLits) {
        const re = new RegExp(`(\\w+)\\s*[:=]\\s*(?:\\$\\.su\\.url\\()?\\s*["'][^"']*${escapeRe(lit)}(?![\\w])`, "g");
        for (const a of text.matchAll(re)) aliases.add(a[1]);
      }
      for (let pass = 0; pass < 3; pass++) {
        for (const p of text.matchAll(/(\w+)\s*[:=]\s*new\s+\$\.su\.(?:Proxy|Store)\(/g)) {
          const win = text.slice(p.index + p[0].length, p.index + p[0].length + 500);
          const cut = win.slice(1).search(/new\s+\$\.su\.(?:Proxy|Store)\(/);
          const w = cut >= 0 ? win.slice(0, cut + 1) : win;
          const uses = [...urlLits].some((l) => w.includes(l)) ||
            [...aliases].some((a) => new RegExp(`\\b(?:url|proxy)\\s*:\\s*${escapeRe(a)}\\b`).test(w));
          if (uses) aliases.add(p[1]);
        }
      }
      // Every use: literal or alias.
      const names = [...aliases];
      const useRes = [
        ...[...urlLits].map((l) => new RegExp(escapeRe(l) + "(?![\\w])", "g")),
        ...names.map((n) => new RegExp(`(?<![\\w.$])${escapeRe(n)}\\b(?!\\s*=[^=])`, "g")),
      ];
      let any = false;
      for (const re of useRes) {
        for (const u of text.matchAll(re)) {
          const after = text.slice(u.index + u[0].length, u.index + u[0].length + 12);
          const direct = /^\.(read|write)\(/.exec(after);
          if (direct) {
            any = true;
            const callAt = u.index + u[0].length + direct[0].length - 1;
            const m = explicitMethod(text, callAt);
            methods.add(m ?? (direct[1] === "read" ? "get" : "set"));
            continue;
          }
          const ctx = text.slice(Math.max(0, u.index - 500), u.index);
          const last = (re2: RegExp): number => {
            let idx = -1;
            for (const x of ctx.matchAll(re2)) idx = x.index;
            return idx;
          };
          const iForm = last(/\.form\(/g);
          const iStore = Math.max(last(/\bStore\(/g), last(/\.grid\(/g), last(/\bstore\s*:/g));
          const iProxy = last(/new\s+\$\.su\.Proxy\(/g);
          if (iForm >= 0 && iForm > iStore && iForm > iProxy) {
            any = true;
            methods.add("get");
            methods.add("set");
          } else if (iStore >= 0 && iStore > iProxy) {
            any = true;
            methods.add("get");
            for (const o of gridOps) methods.add(o);
          } else if (/\bproxy\s*:\s*$/.test(ctx.slice(-20)) || /proxy\s*:\s*\{?\s*(?:url\s*:\s*)?$/.test(ctx.slice(-30))) {
            any = true;
            methods.add("get");
          }
        }
      }
      // Explicit methods on single-endpoint pages (check, loadcfg, factory, ...).
      if (found.size === 1) {
        for (const m of text.matchAll(/["']?method["']?\s*:\s*["'](\w+)["']/g)) methods.add(m[1]);
      }
      if (!any && methods.size === 0) methods.add("get");
    }
  }
}

// Methods a page passes through a variable (`{method: opt}`), which the scan above cannot follow.
// diagnostic.html starts, polls and stops a ping or traceroute this way.
const VARIABLE_METHODS: Record<string, string[]> = {
  "diagnostic?form=diag": ["start", "continue", "stop"],
};
for (const [key, extra] of Object.entries(VARIABLE_METHODS)) {
  const [module, form] = key.split("?form=");
  const ep = [...endpoints.values()].find((e) => e.module === module && e.form === form);
  if (ep) for (const m of extra) ep.methods.add(m);
}

// ---------------------------------------------------------------- sample data (field names only)

const dataDir = join(root, "data");
const mapDir = join(root, "url_to_json");
let sampleOnly = 0;
for (const f of readdirSync(mapDir).sort()) {
  if (!f.endsWith(".txt")) continue;
  for (const line of read(join(mapDir, f)).split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s*$/.exec(line.trim());
    if (!m) continue;
    URL_RE.lastIndex = 0;
    const u = /\/(admin\/)?([A-Za-z0-9_]+(?:\/[A-Za-z0-9_]+)*)\?form=([A-Za-z0-9_]+)/.exec(m[1]);
    if (!u) continue;
    const key = `${u[1] ? "" : "!"}${u[2]}?${u[3]}`;
    let ep = endpoints.get(key);
    if (!ep) {
      ep = endpoint(u[2], u[3], !!u[1]);
      sampleOnly++;
    }
    if (ep.fields.length > 0) continue;
    const dataFile = join(dataDir, m[2]);
    if (!existsSync(dataFile)) continue;
    try {
      const json = JSON.parse(read(dataFile)) as { result?: unknown };
      let r: unknown = json.result;
      if (Array.isArray(r)) r = r[0];
      if (r && typeof r === "object" && !Array.isArray(r)) {
        const names = Object.keys(r);
        // A list item is often {"name": {...}}; keep the outer keys of the first item.
        ep.fields = names;
      }
    } catch {
      // A sample that is not valid JSON gives no field names.
    }
  }
}

// ---------------------------------------------------------------- menu paths per endpoint

for (const ep of endpoints.values()) {
  for (const page of ep.pages) {
    for (const path of menuByPage.get(page) ?? []) {
      const k = path.join("\u0000");
      if (!ep.menu.has(k)) {
        ep.menu.add(k);
        ep.menuPaths.push(path);
      }
    }
  }
}

// ---------------------------------------------------------------- output

const sorted = [...endpoints.values()].sort((a, b) =>
  a.module === b.module ? (a.form < b.form ? -1 : a.form > b.form ? 1 : 0) : a.module < b.module ? -1 : 1,
);

const out = {
  source: "TP-Link ER8411 GPL firmware 1.3.2 (er8411_un_v1), www/webpages",
  methodMapping: METHOD_MAPPING,
  endpoints: sorted.map((e) => ({
    module: e.module,
    form: e.form,
    ...(e.admin ? {} : { admin: false }),
    menu: e.menuPaths,
    pages: [...e.pages].sort(),
    methods: [...e.methods].sort(),
    fields: e.fields,
  })),
};

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
console.log(
  `${out.endpoints.length} endpoints (${sampleOnly} only in sample data), ${pagesScanned} pages scanned, ` +
    `${pagesWithout.length} pages with no endpoints`,
);
