// `audit`: checks the multi-WAN setup and lists what to change (src/core/audit.ts). Read-only.
import type { Command } from "commander";
import { describePrimary, runAudit, type Finding } from "../core/audit.ts";
import { EXIT_AUDIT_PROBLEMS } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { annotateWans, type WanRef } from "../core/wan.ts";
import { formatValue } from "../utils/output.ts";

function renderFinding(ctx: CommandContext, f: Finding, wans: WanRef[]): void {
  const skin = ctx.out.skin;
  const head = `[${f.severity}] ${f.id}: ${f.title}`;
  if (f.severity === "info") skin.info(head);
  else skin.warning(head);
  const evidence = annotateWans(Object.entries(f.evidence).map(([k, v]) => `${k}=${formatValue(v)}`).join("; "), wans);
  if (evidence) skin.hint(`    evidence: ${evidence}`);
  skin.hint(`    why: ${f.why}`);
  for (const c of f.fix) skin.status("    fix", c);
  if (f.fix_note) skin.hint(`    note: ${f.fix_note}`);
}

export function registerAudit(program: Command, rt: Runtime): void {
  program
    .command("audit")
    .description("Check the multi-WAN failover setup against known requirements and bugs; list fixes as commands (changes nothing)")
    .option("--primary <wan>", "the WAN that should carry all traffic while it works: wan1, its label or its name (default: the first Link Backup rule's primary, else WAN1)")
    .addHelpText(
      "after",
      "\nEach finding has an id, a severity (problem, warning, info), the values read, why it matters,\n" +
        "and the commands that would fix it. Nothing is applied.\n\n" +
        "Exit codes: 0 no finding of severity problem; 3 at least one problem; 1 or 2 the audit\n" +
        "could not run (router or usage error).",
    )
    .action(
      rt.action(async (ctx, o: { primary?: string }) => {
        const r = await runAudit(ctx.client(), o.primary, ctx.out);
        const wans = r.wans.map((w) => ({ name: w.wan, id: w.wan.slice(3), label: w.label, alias: w.alias }));
        ctx.out.result(r, () => {
          const skin = ctx.out.skin;
          skin.status("Primary", describePrimary(r.primary));
          for (const sev of ["problem", "warning", "info"] as const) {
            const list = r.findings.filter((f) => f.severity === sev);
            if (!list.length) continue;
            skin.section(`${sev === "problem" ? "Problems" : sev === "warning" ? "Warnings" : "Notes"} (${list.length})`);
            for (const f of list) renderFinding(ctx, f, wans);
          }
          skin.hint("");
          if (r.counts.problem) ctx.out.warning(`${r.counts.problem} problem(s), ${r.counts.warning} warning(s), ${r.counts.info} note(s). Nothing was changed.`);
          else ctx.out.success(`No problems; ${r.counts.warning} warning(s), ${r.counts.info} note(s). Nothing was changed.`);
        });
        if (r.counts.problem) ctx.exitCode = EXIT_AUDIT_PROBLEMS;
      }),
    );
}
