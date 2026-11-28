// `balance`: load balancing on/off, the WANs bandwidth-based balance routing uses, and the Link
// Backup rules (Transmission > Load Balancing). Endpoints and field meanings: src/core/balance.ts.
import type { Command } from "commander";
import { addListEntry, asList, deleteListEntry, editListEntry, entryAsChanges, entryKey, setRecord } from "../core/changes.ts";
import { UsageError } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { formList } from "../core/reads.ts";
import {
  BACKUP_MODES,
  BACKUP_STORE_FIELDS,
  backupRules,
  balanceState,
  balanceWans,
  buildBackupRule,
  maxBackupRules,
  parseOnOff,
  schedules,
  toBackupRule,
  type BackupRule,
} from "../core/balance.ts";
import { resolveWans, wanText } from "../core/wan.ts";

const MODE_HELP =
  "Link Backup modes (--mode):\n" + Object.entries(BACKUP_MODES).map(([k, v]) => `  ${k.padEnd(10)} ${v.label}: ${v.meaning}`).join("\n") +
  "\n  Also accepted: timing, any (fault_one), all (fault_all).";

/** "WAN1 (Fiber)" for a rule's or the balance settings' WAN names and their aliases. */
function namesText(names: string[], aliases: (string | null)[]): string {
  return names.map((name, i) => wanText({ name, alias: aliases[i] })).join(", ");
}

function renderRules(ctx: CommandContext, rules: BackupRule[]): void {
  if (!rules.length) {
    ctx.out.info("No Link Backup rules.");
    return;
  }
  ctx.out.skin.table(
    ["#", "primary", "backup", "mode", "schedule", "state"],
    rules.map((r) => [String(r.id), namesText(r.primary, r.primary_aliases), r.backup ? namesText([r.backup], [r.backup_alias]) : "", r.mode ?? "", r.schedule ?? "", r.state ?? ""]),
  );
}

function ruleNumber(text: string, rules: BackupRule[]): BackupRule {
  const n = Number(text);
  const rule = Number.isInteger(n) ? rules.find((r) => r.id === n) : undefined;
  if (!rule) throw new UsageError(`no Link Backup rule ${text}; the rules are numbered 1 to ${rules.length} (see \`balance backup list\`)`);
  return rule;
}

interface RuleOpts {
  primary?: string[];
  backup?: string;
  mode?: string;
  schedule?: string;
  state?: string;
  disabled?: boolean;
}

function ruleInput(o: RuleOpts) {
  return {
    primary: o.primary,
    backup: o.backup,
    mode: o.mode,
    schedule: o.schedule,
    state: o.disabled ? ("off" as const) : o.state !== undefined ? parseOnOff(o.state, "--state") : undefined,
  };
}

export function registerBalance(program: Command, rt: Runtime): void {
  const balance = program
    .command("balance")
    .description("Load balancing on/off, its WANs, and Link Backup rules. Changes here affect connectivity")
    .addHelpText(
      "after",
      "\nLoad balancing is the master switch for Link Backup and Online Detection: TP-Link says\n" +
        "\"Enable Load Balancing must be checked if you want to configure link backup\".",
    );

  balance
    .command("show")
    .description("Show load balancing (on/off), the bandwidth-balance WANs, and the Link Backup rules")
    .action(
      rt.action(async (ctx) => {
        const data = await balanceState(ctx.client());
        const named = (n: string, alias: string | null) => wanText({ name: n, label: data.available.find((a) => a.wan === n)?.label, alias });
        ctx.out.result(data, () => {
          ctx.out.skin.statusBlock(
            {
              "Load balancing": data.load_balancing ?? "unknown",
              "Bandwidth based balance routing": data.bandwidth_balance ?? "unknown",
              "Balance WANs": data.members.map((m, i) => named(m, data.member_aliases[i])).join(", ") || "none",
              "Application optimized routing": data.application_optimized_routing ?? "unknown",
              "WANs offered": data.available.map((a) => named(a.wan, a.alias)).join(", "),
            },
            "Load balancing",
          );
          ctx.out.skin.section("Link Backup rules");
          renderRules(ctx, data.backup_rules);
          if (data.backup_rules.some((r) => r.state === "on") && data.load_balancing === "off") {
            ctx.out.warning("A Link Backup rule is on while load balancing is off; Link Backup needs load balancing enabled.");
          }
          for (const u of data.unavailable) ctx.out.warning(`${u.endpoint} unavailable: ${u.error}`);
        });
      }),
    );

  for (const on of [true, false]) {
    balance
      .command(on ? "enable" : "disable")
      .description(`${on ? "Enable" : "Disable"} load balancing ("Enable Load Balancing"). Affects which WANs carry traffic${on ? "" : " and turns Link Backup off in effect"}`)
      .action(
        rt.action(async (ctx) =>
          setRecord(ctx, {
            module: "balance",
            form: "balance_global",
            build: (cur) => ({ ...cur, global_state: on ? "on" : "off" }),
            summary: `${on ? "Enable" : "Disable"} load balancing.`,
            affectsConnectivity: true,
          }),
        ),
      );
  }

  balance
    .command("set-members")
    .description("Set the WANs that bandwidth-based balance routing uses (\"off\" turns it off). Affects connectivity")
    .argument("<wans...>", "WAN names (wan1 WAN4, or wan1,wan4), or off")
    .addHelpText("after", "\nThe router splits traffic between these WANs in the ratio of their bandwidth settings (Network > WAN).")
    .action(
      rt.action(async (ctx, inputs: string[]) => {
        const client = ctx.client();
        const off = inputs.length === 1 && ["off", "none"].includes(inputs[0].toLowerCase());
        const chosen = off ? [] : resolveWans(inputs, await balanceWans(client), ctx.out);
        const members = chosen.map((w) => w.name);
        await setRecord(ctx, {
          module: "balance",
          form: "balance_basic",
          build: (cur) => {
            const next = { ...cur, balance_state: off ? "off" : "on" };
            // The page disables the WAN list while balance routing is off, so the form omits it.
            if (off) delete (next as Record<string, unknown>).use_iface;
            else (next as Record<string, unknown>).use_iface = formList(members);
            return next;
          },
          summary: off ? "Turn bandwidth based balance routing off." : `Balance traffic over ${chosen.map(wanText).join(", ")}.`,
          affectsConnectivity: true,
        });
      }),
    );

  const backup = balance
    .command("backup")
    .description("Link Backup rules: list, add, edit, delete. Changes affect failover and connectivity")
    .addHelpText("after", `\n${MODE_HELP}\nThe schedule (--schedule) is a time range from Preferences > Time Range; "Any" means always.`);

  backup
    .command("list")
    .description("List the Link Backup rules: primary WANs, backup WAN, mode, schedule, state")
    .action(
      rt.action(async (ctx) => {
        const rules = await backupRules(ctx.client());
        ctx.out.result(rules, () => renderRules(ctx, rules));
      }),
    );

  const ruleOptions = (cmd: Command, forAdd: boolean) =>
    cmd
      .option("--primary <wans...>", `primary WAN(s)${forAdd ? " (required)" : ""}`)
      .option("--backup <wan>", `backup WAN${forAdd ? " (required)" : ""}`)
      .option("--mode <mode>", `timer, fault_one or fault_all${forAdd ? " (default fault_all)" : ""}`)
      .option("--schedule <name>", "time range for the timer mode (default Any)")
      .option("--state <on|off>", "turn the rule on or off")
      .option("--disabled", "same as --state off");

  ruleOptions(backup.command("add").description("Add a Link Backup rule. Affects failover and connectivity"), true).action(
    rt.action(async (ctx, o: RuleOpts) => {
      const client = ctx.client();
      if (!o.primary || !o.backup) throw new UsageError("add needs --primary <wans...> and --backup <wan>");
      const raw = await client.callRaw("balance", "line_backup", "get");
      const parsed = asList(raw.result).map((r, i) => toBackupRule(r, i));
      const max = maxBackupRules(raw.others);
      if (max !== undefined && parsed.length >= max) throw new UsageError(`the router allows ${max} Link Backup rules and has ${parsed.length}`);
      const wans = await balanceWans(client);
      const entry = buildBackupRule(ruleInput(o), undefined, parsed, wans, await schedules(client), ctx.out);
      const named = (v: unknown) => [v].flat().map((n) => wanText(wans.find((w) => w.name === n) ?? { name: String(n) })).join(", ");
      await addListEntry(ctx, {
        module: "balance",
        form: "line_backup",
        entry,
        index: parsed.length,
        summary: `Add Link Backup rule: primary ${named(entry.master_iface)}, backup ${named(entry.slave_iface)}, mode ${String(entry.mode)}.`,
        changes: entryAsChanges(entry, "add"),
        affectsConnectivity: true,
      });
    }),
  );

  ruleOptions(backup.command("edit").description("Change a Link Backup rule. Affects failover and connectivity").argument("<rule>", "the rule's number in `balance backup list`"), false).action(
    rt.action(async (ctx, ruleText: string, o: RuleOpts) => {
      const client = ctx.client();
      const rules = await backupRules(client);
      const rule = ruleNumber(ruleText, rules);
      const wans = await balanceWans(client);
      const names = await schedules(client);
      const next = buildBackupRule(ruleInput(o), rule, rules.filter((r) => r.id !== rule.id), wans, names, ctx.out);
      await editListEntry(ctx, {
        module: "balance",
        form: "line_backup",
        position: rule.id - 1,
        storeFields: BACKUP_STORE_FIELDS,
        build: () => next,
        summary: `Change Link Backup rule ${rule.id}.`,
        affectsConnectivity: true,
      });
    }),
  );

  backup
    .command("delete")
    .description("Delete a Link Backup rule. Affects failover and connectivity")
    .argument("<rule>", "the rule's number in `balance backup list`")
    .action(
      rt.action(async (ctx, ruleText: string) => {
        const client = ctx.client();
        const rules = await backupRules(client);
        const rule = ruleNumber(ruleText, rules);
        await deleteListEntry(ctx, {
          module: "balance",
          form: "line_backup",
          key: entryKey(rule.raw, rule.id - 1),
          index: rule.id - 1,
          summary: `Delete Link Backup rule ${rule.id}: primary ${namesText(rule.primary, rule.primary_aliases)}, backup ${rule.backup ? namesText([rule.backup], [rule.backup_alias]) : "?"}, mode ${rule.mode ?? "?"}.`,
          changes: entryAsChanges({ master_iface: rule.primary, slave_iface: rule.backup, mode: rule.mode, timeobj: rule.schedule, state: rule.state }, "delete"),
          affectsConnectivity: true,
        });
      }),
    );
}
