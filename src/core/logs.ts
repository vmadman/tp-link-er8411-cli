// The router's system log (System Tools > System Log), from system_log.html:
//   logger?form=loglist {page_num, page_size}  [{key, time, type, level, content}], newest first;
//       `others` carries {total_log, page_num}. The page asks for 50 lines per page.
//   logger?form=setting  {level_switch, level, module_switch, module, log_send, send_server, refresh, ...}
//       level_switch on: show only `level` and more severe; log_send on: send the log to send_server.
// Times are the router's own clock, as it prints them.
import { UsageError } from "./errors.ts";
import { asList, isRecord, type JsonRecord } from "./changes.ts";
import { explainMissing, num, readRequired } from "./reads.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

export const LOG_LEVELS = ["EMERGENCY", "ALERT", "CRITICAL", "ERROR", "WARNING", "NOTICE", "INFO", "DEBUG"];
const PAGE_SIZE = 50;

export interface LogLine {
  time: string;
  type: string;
  level: string;
  content: string;
}

export interface LogQuery {
  limit: number;
  /** Log types to keep (WEB, DHCP_CLIENT, ...), compared case-insensitively. */
  types?: string[];
  /** Keep this level and the more severe ones. */
  level?: string;
  /** Pages to read at most while filtering. */
  maxPages: number;
  /** Lines per page (default 50, as the web page asks; the router also answers 500, seen on 1.2.1). */
  pageSize?: number;
  /** Keep only lines this returns true for (applied after `types` and `level`). */
  match?: (l: LogLine) => boolean;
  /** Stop at the first line older than this router time ("YYYY-MM-DD HH:MM:SS"); the log is newest first. */
  since?: string;
  /** Called after each page is read. */
  onPage?: (scanned: number, total: number | null) => void;
}

export interface LogResult {
  lines: LogLine[];
  /** Lines the router holds in all. */
  total: number | null;
  /** Lines read to find these (more than returned when filtering). */
  scanned: number;
  /** True when the scan stopped at --max-pages before reaching the end of the log (or `since`). */
  truncated: boolean;
}

export function parseLevel(text: string): string {
  const t = text.toUpperCase();
  const hit = LOG_LEVELS.find((l) => l === t || l.startsWith(t));
  if (!hit) throw new UsageError(`unknown log level "${text}"; levels: ${LOG_LEVELS.join(", ")}`);
  return hit;
}

export async function readLog(client: Er8411Client, q: LogQuery): Promise<LogResult> {
  const types = q.types?.map((t) => t.toUpperCase().replace(/-/g, "_"));
  const maxLevel = q.level ? LOG_LEVELS.indexOf(q.level) : undefined;
  const keep = (l: LogLine) =>
    (!types?.length || types.includes(l.type.toUpperCase())) &&
    (maxLevel === undefined || (LOG_LEVELS.indexOf(l.level.toUpperCase()) !== -1 && LOG_LEVELS.indexOf(l.level.toUpperCase()) <= maxLevel)) &&
    (!q.match || q.match(l));
  const pageSize = q.pageSize ?? PAGE_SIZE;
  const lines: LogLine[] = [];
  let total: number | null = null;
  let scanned = 0;
  let page = 1;
  for (; page <= q.maxPages && lines.length < q.limit; page++) {
    let answer;
    try {
      answer = await client.callRaw("logger", "loglist", "get", { page_num: page, page_size: pageSize });
    } catch (err) {
      throw explainMissing(err, "logger", "loglist");
    }
    const others = isRecord(answer.others) ? answer.others : {};
    total = num(others.total_log) ?? total;
    const rows = asList(answer.result);
    scanned += rows.length;
    q.onPage?.(scanned, total);
    for (const r of rows) {
      const l: LogLine = { time: String(r.time ?? ""), type: String(r.type ?? ""), level: String(r.level ?? ""), content: String(r.content ?? "") };
      if (q.since !== undefined && l.time && l.time < q.since) return { lines, total, scanned, truncated: false };
      if (keep(l) && lines.length < q.limit) lines.push(l);
    }
    if (rows.length < pageSize || (total !== null && scanned >= total)) {
      return { lines, total, scanned, truncated: false };
    }
  }
  const reachedEnd = total !== null && scanned >= total;
  return { lines, total, scanned, truncated: lines.length < q.limit && !reachedEnd };
}

export interface LogSettings {
  severity_filter: "on" | "off" | null;
  severity: string | null;
  module_filter: "on" | "off" | null;
  module: string | null;
  send_to_server: "on" | "off" | null;
  server: string | null;
  auto_refresh: "on" | "off" | null;
  raw: JsonRecord;
}

function onOff(v: unknown): "on" | "off" | null {
  return v === "on" ? "on" : v === "off" ? "off" : null;
}

export async function logSettings(client: Er8411Client): Promise<LogSettings> {
  const s = await readRequired<JsonRecord>(client, "logger", "setting");
  return {
    severity_filter: onOff(s.level_switch),
    severity: s.level === undefined ? null : String(s.level),
    module_filter: onOff(s.module_switch),
    module: s.module === undefined ? null : String(s.module),
    send_to_server: onOff(s.log_send),
    server: s.send_server === undefined ? null : String(s.send_server),
    auto_refresh: onOff(s.refresh),
    raw: s,
  };
}
