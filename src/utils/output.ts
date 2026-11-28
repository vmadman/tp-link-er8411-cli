// The one way commands emit results.
//
// --json mode: exactly one JSON document per command on stdout.
//   success: { "ok": true, "data": <command result> }
//   failure: { "ok": false, "error": { "type", "message", ...details } }, with a nonzero exit code.
//   Progress, info and warning lines are not printed, so stdout stays parseable.
// Human mode: tables and key-value blocks through the REPL skin; errors go to stderr.
import type { CliError } from "../core/errors.ts";
import type { ReplSkin } from "./repl-skin.ts";

export class Output {
  json: boolean;
  skin: ReplSkin;

  constructor(skin: ReplSkin, json: boolean) {
    this.skin = skin;
    this.json = json;
  }

  /** Emits a result: the JSON envelope, or `human()` when given, else a generic rendering of `data`. */
  result(data: unknown, human?: () => void): void {
    if (this.json) {
      process.stdout.write(JSON.stringify({ ok: true, data }, null, 2) + "\n");
      return;
    }
    if (human) human();
    else this.render(data);
  }

  failure(err: CliError): void {
    if (this.json) {
      process.stdout.write(JSON.stringify({ ok: false, error: err.toJSON() }, null, 2) + "\n");
      return;
    }
    const code = err.details.error_code === undefined ? "" : ` [error_code ${String(err.details.error_code)}]`;
    this.skin.error(`${err.message}${err.message.includes("error_code") ? "" : code}`);
  }

  info(message: string): void {
    if (!this.json) this.skin.info(message);
  }

  warning(message: string): void {
    if (!this.json) this.skin.warning(message);
  }

  success(message: string): void {
    if (!this.json) this.skin.success(message);
  }

  progress(current: number, total: number, label: string): void {
    if (!this.json) this.skin.progress(current, total, label, true);
  }

  progressDone(): void {
    if (!this.json) this.skin.progressDone();
  }

  /** Human rendering: arrays of flat records become tables, records become key-value blocks. */
  render(data: unknown, title = ""): void {
    if (Array.isArray(data)) {
      if (data.length && data.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
        const headers = [...new Set(data.flatMap((r) => Object.keys(r as object)))];
        if (title) this.skin.section(title);
        this.skin.table(
          headers,
          data.map((r) => headers.map((h) => formatValue((r as Record<string, unknown>)[h]))),
        );
        return;
      }
      if (title) this.skin.section(title);
      data.forEach((v, i) => this.skin.status(String(i), formatValue(v)));
      return;
    }
    if (data && typeof data === "object") {
      const entries = Object.entries(data as Record<string, unknown>);
      const flat: Record<string, string> = {};
      const nested: [string, unknown][] = [];
      for (const [k, v] of entries) {
        if (v && typeof v === "object" && (Array.isArray(v) ? v.some((x) => x && typeof x === "object") : Object.keys(v).length > 0)) nested.push([k, v]);
        else flat[k] = formatValue(v);
      }
      if (Object.keys(flat).length) this.skin.statusBlock(flat, title);
      else if (title) this.skin.section(title);
      for (const [k, v] of nested) this.render(v, title ? `${title}.${k}` : k);
      return;
    }
    this.skin.status(title || "value", formatValue(data));
  }
}

export function formatValue(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return JSON.stringify(v);
}

/** One line per changed key: what a read-modify-write would change. */
export interface FieldChange {
  field: string;
  from: unknown;
  to: unknown;
}

export function diffRecords(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return keys
    .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map((k) => ({ field: k, from: before[k], to: after[k] }));
}
