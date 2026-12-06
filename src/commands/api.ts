// `api`: every endpoint of the router's API, from the catalog (src/catalog/endpoints.json).
// `get` and `call` work for any module and form, catalogued or not.
// Every write goes through src/core/changes.ts, which documents the request shapes.
import type { Command } from "commander";
import { collectField, parseFields, parseParams, parseRecordParam } from "../core/args.ts";
import { findEndpoint, loadCatalog, menuPath, tryFindEndpoint, type CatalogEndpoint } from "../core/catalog.ts";
import { addListEntry, deleteListEntry, sendChange, setRecord } from "../core/changes.ts";
import { CliError, UsageError, toCliError } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { normalizeModule } from "../utils/er8411-backend.ts";

/** The only method known to change nothing on the router. Every other method is treated as a change. */
const READ_ONLY_METHODS = new Set(["get"]);

function warnIfUncatalogued(ctx: CommandContext, module: string, form: string, method: string): void {
  const e = tryFindEndpoint(module, form);
  if (e && !e.methods.includes(method)) {
    ctx.out.warning(`the web interface does not use "${method}" on ${e.module}?form=${e.form} (it uses: ${e.methods.join(", ")})`);
  }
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
            { maxColWidth: 60 },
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
        const r = await sendChange(ctx, { module, form, method, params });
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
        await setRecord(ctx, {
          module,
          form,
          getParams: parseParams(cmdOpts.getParams, "--get-params"),
          build: (current) => {
            const merged: Record<string, unknown> = { ...current, ...(extra ?? {}) };
            return Object.assign(merged, parseFields(cmdOpts.field, merged));
          },
          notARecordHint: "Use `api add`/`api delete`, or `api call ... set --params` with the full record.",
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
        await addListEntry(ctx, { module, form, entry, index });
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
        let index: number | undefined;
        if (cmdOpts.index !== undefined) {
          index = Number(cmdOpts.index);
          if (!Number.isInteger(index)) throw new UsageError(`--index must be an integer, got "${cmdOpts.index}"`);
        }
        warnIfUncatalogued(ctx, module, form, "delete");
        await deleteListEntry(ctx, { module, form, key: cmdOpts.key, index, extraKey: cmdOpts.extraKey });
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
            { maxColWidth: 60 },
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
