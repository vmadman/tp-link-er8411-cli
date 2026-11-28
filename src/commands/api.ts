// `api`: every endpoint of the router's API, from the catalog (src/catalog/endpoints.json).
// `get` and `call` work for any module and form, catalogued or not.
// Write shapes (ER8411.md, "Writes"):
//   set:    {"method":"set","params":<the complete record>}   a partial record is refused (15102)
//   add:    {"method":"add","params":{"index","old":"add","id":"add","new":{...}}}
//   delete: {"method":"delete","params":{"key","index","extraKey"}}
import type { Command } from "commander";
import { collectField, parseFields, parseParams, parseRecordParam } from "../core/args.ts";
import { findEndpoint, loadCatalog, menuPath, tryFindEndpoint, type CatalogEndpoint } from "../core/catalog.ts";
import { CliError, UsageError, toCliError } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { normalizeModule, type Params } from "../utils/er8411-backend.ts";
import { diffRecords, formatValue, type FieldChange } from "../utils/output.ts";

/** The only method known to change nothing on the router. Every other method is treated as a change. */
const READ_ONLY_METHODS = new Set(["get"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function warnIfUncatalogued(ctx: CommandContext, module: string, form: string, method: string): void {
  const e = tryFindEndpoint(module, form);
  if (e && !e.methods.includes(method)) {
    ctx.out.warning(`the web interface does not use "${method}" on ${e.module}?form=${e.form} (it uses: ${e.methods.join(", ")})`);
  }
}

/**
 * Sends a change after --dry-run and confirmation checks. Returns undefined when nothing was sent
 * (dry run, or the user declined).
 */
async function sendChange(
  ctx: CommandContext,
  module: string,
  form: string,
  method: string,
  params: Params | undefined,
  extra: Record<string, unknown> = {},
): Promise<{ sent: boolean; result?: unknown; request: unknown }> {
  const client = ctx.client();
  const request = client.preview(module, form, method, params);
  if (ctx.opts.dryRun) {
    ctx.out.result({ dry_run: true, sent: false, request, ...extra }, () => {
      renderChanges(ctx, extra.changes as FieldChange[] | undefined);
      ctx.out.info("Dry run: nothing was sent. The request would be:");
      ctx.out.skin.hint(`POST ${request.url}`);
      ctx.out.skin.hint(`data=${JSON.stringify(request.body)}`);
    });
    return { sent: false, request };
  }
  const ok = await ctx.confirm(`Send "${method}" to ${normalizeModule(module)}?form=${form}?`);
  if (!ok) {
    ctx.out.result({ dry_run: false, sent: false, declined: true, request, ...extra }, () => ctx.out.info("Cancelled; nothing was sent."));
    return { sent: false, request };
  }
  const result = await client.call(module, form, method, params);
  return { sent: true, result, request };
}

function renderChanges(ctx: CommandContext, changes: FieldChange[] | undefined): void {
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

function countRecords(v: unknown): number | undefined {
  if (Array.isArray(v)) return v.length;
  return undefined;
}

export function registerApi(program: Command, rt: Runtime): void {
  const api = program.command("api").description("Every endpoint of the router's API: list, show, get, set, add, delete, call, probe");

  api
    .command("list")
    .description("List the catalogued endpoints")
    .option("--search <text>", "only endpoints whose module, form, menu path or page contains this text")
    .option("--module <module>", "only this module")
    .action(
      rt.action(async (ctx, cmdOpts: { search?: string; module?: string }) => {
        let list = loadCatalog().endpoints;
        if (cmdOpts.module) {
          const m = normalizeModule(cmdOpts.module);
          list = list.filter((e) => e.module === m);
        }
        if (cmdOpts.search) {
          const q = cmdOpts.search.toLowerCase();
          list = list.filter((e) => [e.module, e.form, menuPath(e), ...e.pages].some((s) => s.toLowerCase().includes(q)));
        }
        const data = list.map((e) => ({ module: e.module, form: e.form, methods: e.methods, menu: e.menu }));
        ctx.out.result(data, () => {
          ctx.out.skin.table(
            ["module", "form", "methods", "menu"],
            list.map((e) => [e.module, e.form, e.methods.join(","), menuPath(e)]),
            60,
          );
          ctx.out.skin.hint(`${list.length} endpoint(s)`);
        });
      }),
    );

  api
    .command("show")
    .description("Show one catalogued endpoint: menu path, pages, methods, fields")
    .argument("<module>")
    .argument("<form>")
    .action(
      rt.action(async (ctx, module: string, form: string) => {
        const e = findEndpoint(module, form);
        if (!e) throw new UsageError(`${normalizeModule(module)}?form=${form} is not in the catalog; try \`api list --search ${form}\``);
        ctx.out.result(e, () => {
          ctx.out.skin.statusBlock(
            {
              Endpoint: `${e.module}?form=${e.form}`,
              Menu: menuPath(e),
              Pages: e.pages.join(", "),
              Methods: e.methods.join(", "),
              Fields: e.fields.join(", "),
            },
            "Endpoint",
          );
        });
      }),
    );

  api
    .command("get")
    .description("Read an endpoint (method get); works for endpoints missing from the catalog")
    .argument("<module>")
    .argument("<form>")
    .option("--params <json>", "params to send with get, as JSON")
    .action(
      rt.action(async (ctx, module: string, form: string, cmdOpts: { params?: string }) => {
        const result = await ctx.client().call(module, form, "get", parseParams(cmdOpts.params));
        ctx.out.result(result);
      }),
    );

  api
    .command("call")
    .description("Send any method to an endpoint; any method other than get counts as a change")
    .argument("<module>")
    .argument("<form>")
    .argument("<method>")
    .option("--params <json>", "params, as JSON")
    .action(
      rt.action(async (ctx, module: string, form: string, method: string, cmdOpts: { params?: string }) => {
        const params = parseParams(cmdOpts.params);
        warnIfUncatalogued(ctx, module, form, method);
        if (READ_ONLY_METHODS.has(method)) {
          ctx.out.result(await ctx.client().call(module, form, method, params));
          return;
        }
        const r = await sendChange(ctx, module, form, method, params);
        if (r.sent) ctx.out.result({ sent: true, result: r.result }, () => {
          ctx.out.success(`${method} sent`);
          if (r.result !== undefined) ctx.out.render(r.result);
        });
      }),
    );

  api
    .command("set")
    .description("Change fields of a record: reads it, merges the changes, shows the diff, sends the whole record, reads it back")
    .argument("<module>")
    .argument("<form>")
    .option("--field <key=value>", "a field to change (repeatable); the value takes the field's current type", collectField, [])
    .option("--params <json>", "a JSON object merged into the record (may add keys); --field is applied after it")
    .option("--get-params <json>", "params for the get that reads the current record")
    .action(
      rt.action(async (ctx, module: string, form: string, cmdOpts: { field: string[]; params?: string; getParams?: string }) => {
        const extra = parseRecordParam(cmdOpts.params);
        if (!cmdOpts.field.length && !extra) throw new UsageError("nothing to change: pass --field key=value or --params <json>");
        warnIfUncatalogued(ctx, module, form, "set");
        const client = ctx.client();
        const getParams = parseParams(cmdOpts.getParams, "--get-params");
        const current = await client.call(module, form, "get", getParams);
        if (!isRecord(current)) {
          throw new UsageError(
            `${normalizeModule(module)}?form=${form} get answers ${Array.isArray(current) ? "a list" : "no record"}; set needs one record. Use \`api add\`/\`api delete\`, or \`api call ... set --params\` with the full record.`,
          );
        }
        const merged: Record<string, unknown> = { ...current, ...(extra ?? {}) };
        Object.assign(merged, parseFields(cmdOpts.field, merged));
        const changes = diffRecords(current, merged);
        if (!changes.length) {
          ctx.out.result({ sent: false, changes, reason: "no field changes" }, () => ctx.out.info("Nothing to change: the record already has these values."));
          return;
        }
        if (!ctx.opts.json && !ctx.opts.dryRun) renderChanges(ctx, changes);
        const r = await sendChange(ctx, module, form, "set", merged, { changes });
        if (!r.sent) return;
        const after = await client.call(module, form, "get", getParams);
        const verified = isRecord(after) ? changes.map((c) => ({ ...c, now: after[c.field], took_effect: JSON.stringify(after[c.field]) === JSON.stringify(c.to) })) : [];
        const allTook = verified.length > 0 && verified.every((v) => v.took_effect);
        ctx.out.result({ sent: true, changes, verified: allTook, readback: verified }, () => {
          if (allTook) ctx.out.success("Set; the read-back shows every change.");
          else {
            ctx.out.warning("Set was accepted, but the read-back does not show every change:");
            ctx.out.skin.table(["field", "wanted", "now"], verified.filter((v) => !v.took_effect).map((v) => [v.field, formatValue(v.to), formatValue(v.now)]));
          }
        });
      }),
    );

  api
    .command("add")
    .description("Add an entry to a list endpoint")
    .argument("<module>")
    .argument("<form>")
    .option("--params <json>", "the new entry, as a JSON object")
    .option("--field <key=value>", "a field of the new entry (repeatable; values are strings)", collectField, [])
    .option("--index <n>", "the index sent with the entry", "0")
    .action(
      rt.action(async (ctx, module: string, form: string, cmdOpts: { params?: string; field: string[]; index: string }) => {
        const entry = { ...(parseRecordParam(cmdOpts.params) ?? {}), ...parseFields(cmdOpts.field) };
        if (!Object.keys(entry).length) throw new UsageError("the new entry is empty: pass --params <json> or --field key=value");
        const index = Number(cmdOpts.index);
        if (!Number.isInteger(index)) throw new UsageError(`--index must be an integer, got "${cmdOpts.index}"`);
        warnIfUncatalogued(ctx, module, form, "add");
        const params = { index, old: "add", id: "add", new: entry };
        const before = ctx.opts.dryRun ? undefined : await readCount(ctx, module, form);
        const r = await sendChange(ctx, module, form, "add", params);
        if (!r.sent) return;
        const after = await readCount(ctx, module, form);
        reportListChange(ctx, "add", r.result, before, after, +1);
      }),
    );

  api
    .command("delete")
    .description("Delete an entry from a list endpoint")
    .argument("<module>")
    .argument("<form>")
    .requiredOption("--key <key>", "the entry's key (as the web interface sends it)")
    .option("--index <n>", "the entry's index")
    .option("--extra-key <value>", "extraKey, for endpoints that need it")
    .action(
      rt.action(async (ctx, module: string, form: string, cmdOpts: { key: string; index?: string; extraKey?: string }) => {
        const params: Record<string, unknown> = { key: cmdOpts.key };
        if (cmdOpts.index !== undefined) {
          const index = Number(cmdOpts.index);
          if (!Number.isInteger(index)) throw new UsageError(`--index must be an integer, got "${cmdOpts.index}"`);
          params.index = index;
        }
        if (cmdOpts.extraKey !== undefined) params.extraKey = cmdOpts.extraKey;
        warnIfUncatalogued(ctx, module, form, "delete");
        const before = ctx.opts.dryRun ? undefined : await readCount(ctx, module, form);
        const r = await sendChange(ctx, module, form, "delete", params);
        if (!r.sent) return;
        const after = await readCount(ctx, module, form);
        reportListChange(ctx, "delete", r.result, before, after, -1);
      }),
    );

  api
    .command("probe")
    .description("Call get on every catalogued endpoint that the web interface reads, and report which answer (read-only)")
    .option("--module <module>", "only this module")
    .option("--search <text>", "only endpoints whose module, form or menu path contains this text")
    .action(
      rt.action(async (ctx, cmdOpts: { module?: string; search?: string }) => {
        let list = loadCatalog().endpoints.filter((e) => e.methods.includes("get"));
        if (cmdOpts.module) {
          const m = normalizeModule(cmdOpts.module);
          list = list.filter((e) => e.module === m);
        }
        if (cmdOpts.search) {
          const q = cmdOpts.search.toLowerCase();
          list = list.filter((e) => [e.module, e.form, menuPath(e)].some((s) => s.toLowerCase().includes(q)));
        }
        const client = ctx.client();
        const results: ProbeResult[] = [];
        for (let i = 0; i < list.length; i++) {
          const e = list[i];
          ctx.out.progress(i, list.length, `${e.module}?form=${e.form}`);
          results.push(await probeOne(client, e));
        }
        ctx.out.progressDone();
        const answered = results.filter((r) => r.ok).length;
        ctx.out.result({ total: results.length, answered, failed: results.length - answered, endpoints: results }, () => {
          ctx.out.skin.table(
            ["endpoint", "answer"],
            results.map((r) => [`${r.module}?form=${r.form}`, r.ok ? "ok" : r.error_code ? `error_code ${r.error_code}` : r.http_status ? `HTTP ${r.http_status}` : (r.message ?? "failed")]),
            60,
          );
          ctx.out.skin.hint(`${answered} of ${results.length} endpoints answered`);
        });
      }),
    );
}

interface ProbeResult {
  module: string;
  form: string;
  ok: boolean;
  error_code?: string;
  http_status?: number;
  message?: string;
}

async function probeOne(client: ReturnType<CommandContext["client"]>, e: CatalogEndpoint): Promise<ProbeResult> {
  try {
    await client.call(e.module, e.form, "get");
    return { module: e.module, form: e.form, ok: true };
  } catch (err) {
    const c: CliError = toCliError(err);
    // A refused login stops the probe: every further call would fail the same way.
    if (c.type === "login_refused" || c.type === "usage") throw c;
    const r: ProbeResult = { module: e.module, form: e.form, ok: false, message: c.message };
    if (c.details.error_code !== undefined) r.error_code = String(c.details.error_code);
    if (typeof c.details.http_status === "number") r.http_status = c.details.http_status;
    return r;
  }
}

async function readCount(ctx: CommandContext, module: string, form: string): Promise<number | undefined> {
  try {
    return countRecords(await ctx.client().call(module, form, "get"));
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
