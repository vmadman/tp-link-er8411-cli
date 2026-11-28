// `detect`: Online Detection per WAN, which decides when a WAN counts as offline for Link Backup
// and policy routing. Endpoints and field meanings: src/core/detect.ts.
import type { Command } from "commander";
import { editListEntry } from "../core/changes.ts";
import { UsageError } from "../core/errors.ts";
import type { Runtime } from "../core/runtime.ts";
import { DETECT_MODES, DETECT_STORE_FIELDS, buildDetection, detectionFor, detections } from "../core/detect.ts";
import { listWans, resolveWan, wanText } from "../core/wan.ts";

const MODE_HELP =
  "Modes (--mode):\n" + Object.entries(DETECT_MODES).map(([k, v]) => `  ${k.padEnd(10)} ${v}`).join("\n") +
  "\nIn manual mode the WAN counts as online when either check succeeds; 0.0.0.0 (or off) turns a check off.";

export function registerDetect(program: Command, rt: Runtime): void {
  const detect = program
    .command("detect")
    .description("Online Detection per WAN: mode, ping and DNS targets, online state")
    .addHelpText("after", `\n${MODE_HELP}`);

  detect
    .command("show")
    .description("Show Online Detection for every WAN, or one")
    .argument("[wan]", "wan1, WAN1, 1 or the port label")
    .action(
      rt.action(async (ctx, input?: string) => {
        const client = ctx.client();
        const data = await detections(client);
        let list = data.detections;
        if (input) {
          const wan = resolveWan(input, await listWans(client), ctx.out);
          list = [detectionFor(wan, list)];
        }
        const out = list.map(({ raw: _raw, position: _p, ...d }) => d);
        ctx.out.result({ detections: out, unavailable: data.unavailable }, () => {
          ctx.out.skin.table(
            ["wan", "name", "label", "mode", "ping", "dns", "state"],
            out.map((d) => [d.wan, d.alias ?? "", d.label, d.mode ?? "", d.ping ?? "", d.dns ?? "", d.state === "up" ? "online" : d.state === "down" ? "offline" : (d.state ?? "")]),
            { dropEmpty: ["name"] },
          );
          for (const d of out) {
            if (d.mode === "always_on") ctx.out.warning(`${wanText({ name: d.wan, label: d.label, alias: d.alias })} is set to always_on: it always counts as online, so failover cannot fire for it.`);
          }
          for (const u of data.unavailable) ctx.out.warning(`${u.endpoint} unavailable: ${u.error}`);
        });
      }),
    );

  detect
    .command("set")
    .description("Set a WAN's Online Detection mode and targets. Affects failover and connectivity")
    .argument("<wan>", "wan1, WAN1, 1 or the port label")
    .option("--mode <mode>", "auto, manual or always_on (always-online is accepted)")
    .option("--ping <ip>", "ping target, one IPv4 address; off or 0.0.0.0 turns ping detection off")
    .option("--dns <ip>", "DNS lookup target, one IPv4 address; off or 0.0.0.0 turns DNS detection off")
    .addHelpText("after", `\n${MODE_HELP}\nExample: detect set wan1 --mode manual --ping 8.8.8.8 --dns 1.1.1.1`)
    .action(
      rt.action(async (ctx, input: string, o: { mode?: string; ping?: string; dns?: string }) => {
        if (o.mode === undefined && o.ping === undefined && o.dns === undefined) throw new UsageError("nothing to change: pass --mode, --ping or --dns");
        const client = ctx.client();
        const wan = resolveWan(input, await listWans(client), ctx.out);
        const current = detectionFor(wan, (await detections(client)).detections);
        const next = buildDetection(current, o);
        if (next.mode !== "manual" && (o.ping !== undefined || o.dns !== undefined)) {
          ctx.out.warning(`the targets are saved, but mode ${String(next.mode)} does not use them; only manual mode does.`);
        }
        await editListEntry(ctx, {
          module: "online",
          form: "online",
          position: current.position,
          storeFields: DETECT_STORE_FIELDS,
          writeOnlyFields: ["enable"],
          build: () => next,
          summary: `Set Online Detection for ${wanText(wan)}: mode ${String(next.mode)}, ping ${String(next.gateway)}, DNS ${String(next.dns)}.`,
          affectsConnectivity: true,
        });
      }),
    );
}
