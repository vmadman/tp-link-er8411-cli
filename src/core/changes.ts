// Every change the CLI sends goes through this module (ER8411.md, "Safety" and "Writes"):
//   - --dry-run prints the request and sends nothing;
//   - otherwise the change is confirmed (a prompt in human mode, --yes under --json or piped input);
//   - after sending, the record or list is read again and the result says whether the change took
//     effect.
// Request shapes, as the web interface's store sends them (js/su/data/store.js, js/su/widget/grid/editor.js):
//   set (one record):  {"method":"set","params":<the complete record>}   a partial record is refused (15102)
//   set (list entry):  {"method":"set","params":{"index","old":{...},"new":{...},"key"}}
//   add:               {"method":"add","params":{"index","old":"add","new":{...},"key":"add"}}
//   delete:            {"method":"delete","params":{"key","index","extraKey"?}}   index as a string, e.g. "1"
// `key` is the entry's own `key` field, or "key-<position>" when the router sends none (the store's default).
import { UsageError } from "./errors.ts";
import type { CommandContext } from "./runtime.ts";
import { normalizeModule, type Params, type RequestPreview } from "../utils/er8411-backend.ts";
import { diffRecords, formatValue, type FieldChange } from "../utils/output.ts";

export type JsonRecord = Record<string, unknown>;

export function isRecord(v: unknown): v is JsonRecord {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/** A list endpoint's answer as a list: the router answers `{}` for an empty list. */
export function asList(v: unknown): JsonRecord[] {
  return Array.isArray(v) ? v.filter(isRecord) : [];
}

export interface ChangeRequest {
  module: string;
  form: string;
  method: string;
  params?: Params;
  /** One line saying what the change does; shown before the confirmation question. */
  summary?: string;
  /** The field-level diff, shown in the dry run and before confirmation. */
  changes?: FieldChange[];
  /** The change can cut the router's internet connectivity; the prompt and the dry run say so. */
  affectsConnectivity?: boolean;
  /** Extra keys for the JSON result of a dry run or a declined change. */
  extra?: JsonRecord;
}

export interface SendOutcome {
  sent: boolean;
  result?: unknown;
  request: RequestPreview;
}

const CONNECTIVITY_WARNING = "This change can cut the router's internet connectivity.";

export function renderChanges(ctx: CommandContext, changes: FieldChange[] | undefined): void {
  if (!changes) return;
  if (!changes.length) {
    ctx.out.info("No field changes.");
    return;
  }
  ctx.out.skin.table(
    ["field", "from", "to"],
    changes.map((c) => [c.field, formatValue(c.from), formatValue(c.to)]),
  );
}

/**
 * Sends a change after the --dry-run and confirmation checks. Returns `sent: false` when nothing
 * was sent (dry run, or the user declined); the dry-run or declined result is already emitted then.
 */
export async function sendChange(ctx: CommandContext, req: ChangeRequest): Promise<SendOutcome> {
  const client = ctx.client();
  const request = client.preview(req.module, req.form, req.method, req.params);
  const described = {
    ...(req.summary ? { summary: req.summary } : {}),
    ...(req.changes ? { changes: req.changes } : {}),
    affects_connectivity: Boolean(req.affectsConnectivity),
    ...(req.extra ?? {}),
  };
  if (ctx.opts.dryRun) {
    ctx.out.result({ dry_run: true, sent: false, request, ...described }, () => {
      if (req.summary) ctx.out.info(req.summary);
      renderChanges(ctx, req.changes);
      if (req.affectsConnectivity) ctx.out.warning(CONNECTIVITY_WARNING);
      ctx.out.info("Dry run: nothing was sent. The request would be:");
      ctx.out.skin.hint(`POST ${request.url}`);
      ctx.out.skin.hint(`data=${JSON.stringify(request.body)}`);
    });
    return { sent: false, request };
  }
  if (!ctx.opts.json && !ctx.opts.yes) {
    if (req.summary) ctx.out.info(req.summary);
    renderChanges(ctx, req.changes);
    if (req.affectsConnectivity) ctx.out.warning(CONNECTIVITY_WARNING);
  }
  const question = req.summary ? "Send this change?" : `Send "${req.method}" to ${normalizeModule(req.module)}?form=${req.form}?`;
  const ok = await ctx.confirm(question);
  if (!ok) {
    ctx.out.result({ dry_run: false, sent: false, declined: true, request, ...described }, () => ctx.out.info("Cancelled; nothing was sent."));
    return { sent: false, request };
  }
  const result = await client.call(req.module, req.form, req.method, req.params);
  return { sent: true, result, request };
}

/** Compares a wanted value with a read-back one; "WAN1" and ["WAN1"] count as equal (the web forms send both). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    const xs = (Array.isArray(a) ? a : a === undefined || a === null || a === "" ? [] : [a]).map(String);
    const ys = (Array.isArray(b) ? b : b === undefined || b === null || b === "" ? [] : [b]).map(String);
    return xs.length === ys.length && xs.every((x, i) => x === ys[i]);
  }
  if (a === undefined || b === undefined) return a === b;
  if (isRecord(a) || isRecord(b)) return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}

export interface FieldReadback extends FieldChange {
  now: unknown;
  took_effect: boolean;
}

function readbackOf(changes: FieldChange[], after: unknown): FieldReadback[] {
  return isRecord(after) ? changes.map((c) => ({ ...c, now: after[c.field], took_effect: sameValue(after[c.field], c.to) })) : [];
}

function reportReadback(ctx: CommandContext, verb: string, changes: FieldChange[], readback: FieldReadback[], extra: JsonRecord = {}): boolean {
  const allTook = readback.length > 0 && readback.every((v) => v.took_effect);
  ctx.out.result({ sent: true, changes, verified: allTook, readback, ...extra }, () => {
    if (allTook) ctx.out.success(`${verb}; the read-back shows every change.`);
    else if (!readback.length) ctx.out.warning(`${verb} was accepted, but the record could not be read back to check it.`);
    else {
      ctx.out.warning(`${verb} was accepted, but the read-back does not show every change:`);
      ctx.out.skin.table(["field", "wanted", "now"], readback.filter((v) => !v.took_effect).map((v) => [v.field, formatValue(v.to), formatValue(v.now)]));
    }
  });
  return allTook;
}

export interface SetRecordOptions {
  module: string;
  form: string;
  /** Params for the get that reads the record (and reads it back). */
  getParams?: Params;
  /** Builds the complete record to send from the current one. */
  build: (current: JsonRecord) => JsonRecord;
  summary?: string;
  affectsConnectivity?: boolean;
  /** Says what to do when `get` answers something other than one record. */
  notARecordHint?: string;
}

/**
 * Read-modify-write of one record: reads it, builds the new complete record, shows the diff, sends
 * it with `set`, reads it back and reports each changed field. Emits the command's result.
 */
export async function setRecord(ctx: CommandContext, o: SetRecordOptions): Promise<void> {
  const client = ctx.client();
  const current = await client.call(o.module, o.form, "get", o.getParams);
  if (!isRecord(current)) {
    throw new UsageError(
      `${normalizeModule(o.module)}?form=${o.form} get answers ${Array.isArray(current) ? "a list" : "no record"}; set needs one record.${o.notARecordHint ? ` ${o.notARecordHint}` : ""}`,
    );
  }
  const merged = o.build(current);
  const changes = diffRecords(current, merged);
  if (!changes.length) {
    ctx.out.result({ sent: false, changes, reason: "no field changes" }, () => ctx.out.info("Nothing to change: the router already has these values."));
    return;
  }
  const r = await sendChange(ctx, { module: o.module, form: o.form, method: "set", params: merged, summary: o.summary, changes, affectsConnectivity: o.affectsConnectivity });
  if (!r.sent) return;
  const after = await client.call(o.module, o.form, "get", o.getParams);
  reportReadback(ctx, "Set", changes, readbackOf(changes, after));
}

/** The key the web interface sends for a list entry (js/su/data/store.js, dataFormat). */
export function entryKey(entry: JsonRecord, position: number): string {
  const k = entry.key;
  return k === undefined || k === null ? `key-${position}` : String(k);
}

function pick(record: JsonRecord, fields: string[]): JsonRecord {
  const out: JsonRecord = {};
  for (const f of fields) if (record[f] !== undefined && record[f] !== null) out[f] = record[f];
  return out;
}

export interface EditEntryOptions {
  module: string;
  form: string;
  getParams?: Params;
  /** The entry's 0-based position in the list as the router returns it. */
  position: number;
  /** The fields of the page's store: they make up `old`. */
  storeFields: string[];
  /** Builds `new` (the editor form's fields) from the current entry. */
  build: (current: JsonRecord) => JsonRecord;
  /** Fields sent in `new` that the router does not return, so they are neither diffed nor read back. */
  writeOnlyFields?: string[];
  summary?: string;
  affectsConnectivity?: boolean;
}

/**
 * Edits one entry of a list endpoint the way the web interface's grid editor does, then reads the
 * list back and checks the entry at the same position. Emits the command's result.
 */
export async function editListEntry(ctx: CommandContext, o: EditEntryOptions): Promise<void> {
  const client = ctx.client();
  const list = asList(await client.call(o.module, o.form, "get", o.getParams));
  const current = list[o.position];
  if (!current) throw new UsageError(`entry ${o.position + 1} does not exist; the list has ${list.length} entries`);
  const next = o.build(current);
  const compared = Object.keys(next).filter((k) => !(o.writeOnlyFields ?? []).includes(k));
  const changes = diffRecords(pick(current, compared), pick(next, compared)).filter((c) => !sameValue(c.from, c.to));
  if (!changes.length) {
    ctx.out.result({ sent: false, changes, reason: "no field changes" }, () => ctx.out.info("Nothing to change: the router already has these values."));
    return;
  }
  const params = { index: o.position, old: pick(current, o.storeFields), new: next, key: entryKey(current, o.position) };
  const r = await sendChange(ctx, { module: o.module, form: o.form, method: "set", params, summary: o.summary, changes, affectsConnectivity: o.affectsConnectivity });
  if (!r.sent) return;
  const after = asList(await client.call(o.module, o.form, "get", o.getParams))[o.position];
  reportReadback(ctx, "Set", changes, readbackOf(changes, after));
}

export interface ListChangeOptions {
  module: string;
  form: string;
  getParams?: Params;
  summary?: string;
  affectsConnectivity?: boolean;
  /** Field-level view of the entry being added or deleted, for the dry run and the prompt. */
  changes?: FieldChange[];
}

export async function readCount(ctx: CommandContext, module: string, form: string, getParams?: Params): Promise<number | undefined> {
  try {
    const v = await ctx.client().call(module, form, "get", getParams);
    if (Array.isArray(v)) return v.length;
    // An empty list answers {}.
    if (isRecord(v) && !Object.keys(v).length) return 0;
    return undefined;
  } catch {
    return undefined;
  }
}

function reportListChange(ctx: CommandContext, method: string, result: unknown, before: number | undefined, after: number | undefined, delta: number): void {
  const verified = before !== undefined && after !== undefined ? after === before + delta : null;
  ctx.out.result({ sent: true, result, entries_before: before ?? null, entries_after: after ?? null, verified }, () => {
    if (verified === true) ctx.out.success(`${method} done; the list went from ${before} to ${after} entries.`);
    else if (verified === false) ctx.out.warning(`${method} was accepted, but the list went from ${before} to ${after} entries.`);
    else ctx.out.success(`${method} sent (the list could not be read back to check it).`);
  });
}

/** Adds an entry to a list endpoint and checks that the list grew by one. Emits the command's result. */
export async function addListEntry(ctx: CommandContext, o: ListChangeOptions & { entry: JsonRecord; index: number }): Promise<void> {
  const params = { index: o.index, old: "add", new: o.entry, key: "add" };
  const before = ctx.opts.dryRun ? undefined : await readCount(ctx, o.module, o.form, o.getParams);
  const r = await sendChange(ctx, { module: o.module, form: o.form, method: "add", params, summary: o.summary, changes: o.changes, affectsConnectivity: o.affectsConnectivity });
  if (!r.sent) return;
  const after = await readCount(ctx, o.module, o.form, o.getParams);
  reportListChange(ctx, "add", r.result, before, after, +1);
}

/** Deletes an entry from a list endpoint and checks that the list shrank by one. Emits the command's result. */
export async function deleteListEntry(ctx: CommandContext, o: ListChangeOptions & { key: string; index?: number; extraKey?: string }): Promise<void> {
  const params: JsonRecord = { key: o.key };
  // The store sends the index as text (it joins the selected indexes with ","); the router answers
  // HTTP 500 to a numeric index here (seen on firmware 1.2.1, ipgroup?form=ipscope_reservation).
  if (o.index !== undefined) params.index = String(o.index);
  if (o.extraKey !== undefined) params.extraKey = o.extraKey;
  const before = ctx.opts.dryRun ? undefined : await readCount(ctx, o.module, o.form, o.getParams);
  const r = await sendChange(ctx, { module: o.module, form: o.form, method: "delete", params, summary: o.summary, changes: o.changes, affectsConnectivity: o.affectsConnectivity });
  if (!r.sent) return;
  const after = await readCount(ctx, o.module, o.form, o.getParams);
  reportListChange(ctx, "delete", r.result, before, after, -1);
}

/** The fields of an entry as a diff from nothing (for add) or to nothing (for delete). */
export function entryAsChanges(entry: JsonRecord, direction: "add" | "delete"): FieldChange[] {
  return Object.entries(entry).map(([field, v]) => (direction === "add" ? { field, from: undefined, to: v } : { field, from: v, to: undefined }));
}
