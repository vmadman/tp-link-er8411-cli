// `wan`: every WAN port's state, and switching a WAN connection on and off.
// Reads and endpoints: src/core/wan.ts. On/off is the WAN page's Connect / Disconnect buttons
// (interface_wan_standalone.html): `interface_wan?form=connect|disconnect` with
// {"method":"set","params":{"wan_id":"<index>"}}. They bring the connection up or down without
// changing the WAN's settings; the page shows them only for DHCP, PPPoE, L2TP and PPTP. Taking a
// port out of WAN use (WAN Mode) is a different setting that restarts the router, and is not done here.
import type { Command } from "commander";
import { sendChange } from "../core/changes.ts";
import { UsageError } from "../core/errors.ts";
import type { CommandContext, Runtime } from "../core/runtime.ts";
import { activeRoutes, CONNECTABLE_TYPES, connectWaitSeconds, listWans, resolveWan, wanDetail, wanLink, wanList, wanText, type WanSummary } from "../core/wan.ts";
import type { Unavailable } from "../core/reads.ts";
import { formatValue } from "../utils/output.ts";

function detectionText(w: WanSummary): string {
  if (!w.detection) return "";
  const verdict = w.detection.state === "up" ? "online" : w.detection.state === "down" ? "offline" : "";
  return [verdict, w.detection.mode ? `(${w.detection.mode})` : ""].filter(Boolean).join(" ");
}

function warnUnavailable(ctx: CommandContext, unavailable: Unavailable[]): void {
  for (const u of unavailable) ctx.out.warning(`${u.endpoint} unavailable: ${u.error}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function switchWan(ctx: CommandContext, input: string, on: boolean, waitOpt: string | undefined): Promise<void> {
  const client = ctx.client();
  const { wan: detail } = await wanDetail(client, resolveWan(input, await listWans(client), ctx.out));
  const wan = detail;
  const proto = detail.connection_type ?? "";
  if (!CONNECTABLE_TYPES.includes(proto)) {
    throw new UsageError(
      `${wanText(wan)} uses connection type "${proto || "unknown"}"; the web interface offers Connect and Disconnect only for ${CONNECTABLE_TYPES.slice(0, 4).join(", ")}.`,
      { wan: wan.name, alias: wan.alias, connection_type: proto || null },
    );
  }
  let wait = connectWaitSeconds(proto);
  if (waitOpt !== undefined) {
    wait = Number(waitOpt);
    if (!Number.isInteger(wait) || wait < 0) throw new UsageError(`--wait takes whole seconds, 0 or more; got "${waitOpt}"`);
  }
  const wanted = on ? "up" : "down";
  const r = await sendChange(ctx, {
    module: "interface_wan",
    form: on ? "connect" : "disconnect",
    method: "set",
    params: { wan_id: wan.id },
    summary: `${on ? "Connect" : "Disconnect"} ${wanText(wan)}; its link is ${detail.link ?? "unknown"} now.`,
    affectsConnectivity: true,
    extra: { wan: wan.name, label: wan.label, alias: wan.alias, link_before: detail.link },
  });
  if (!r.sent) return;
  let link = await wanLink(client, wan, proto).catch(() => null);
  let waited = 0;
  while (link !== wanted && waited < wait) {
    await sleep(1000);
    waited++;
    ctx.out.progress(waited, wait, `waiting for ${wanText(wan)} to go ${wanted}`);
    link = await wanLink(client, wan, proto).catch(() => null);
  }
  ctx.out.progressDone();
  const verified = link === wanted;
  ctx.out.result({ sent: true, wan: wan.name, label: wan.label, alias: wan.alias, wanted, link, verified, waited_seconds: waited }, () => {
    if (verified) ctx.out.success(`${wanText(wan)} is ${link}.`);
    else ctx.out.warning(`${on ? "Connect" : "Disconnect"} was accepted, but after ${waited} s ${wanText(wan)} is ${link ?? "unknown"}, not ${wanted}. Check again with \`wan show ${wan.name}\`.`);
  });
}

export function registerWan(program: Command, rt: Runtime): void {
  const wan = program
    .command("wan")
    .description("WAN ports: state, address, default routes; connect and disconnect")
    .addHelpText(
      "after",
      "\nWAN names: wan1, WAN1, 1, the port label (\"SFP+ WAN1\") or the WAN's name all mean WAN1.\n" +
        "A WAN's name is the Host Name box of the web interface's WAN page (DHCP WANs only). The\n" +
        "router also sends it to the ISP as the DHCP host name. Output shows it as \"WAN1 (Name)\".\n" +
        "enable and disable are the WAN page's Connect and Disconnect buttons: they bring the\n" +
        "connection up or down and keep its settings. They can cut internet connectivity.",
    );

  wan
    .command("list")
    .description("List every WAN: link, connection type, IP, gateway, DNS, default route, online detection")
    .action(
      rt.action(async (ctx) => {
        const data = await wanList(ctx.client());
        ctx.out.result(data, () => {
          ctx.out.skin.table(
            ["wan", "name", "label", "link", "type", "ip", "gateway", "dns", "default route", "detection"],
            data.wans.map((w) => [
              w.name,
              w.alias ?? "",
              w.label,
              w.link ?? "",
              w.connection_type ?? "",
              w.ip ? `${w.ip}${w.netmask ? ` / ${w.netmask}` : ""}` : "",
              w.gateway ?? "",
              w.dns.join(", "),
              w.default_route ? `yes (metric ${w.default_route_metric ?? "?"})` : "no",
              detectionText(w),
            ]),
            { dropEmpty: ["name"] },
          );
          warnUnavailable(ctx, data.unavailable);
        });
      }),
    );

  wan
    .command("show")
    .description("Show one WAN: state, address, and its settings from Network > WAN")
    .argument("<wan>", "wan1, WAN1, 1, the port label or the WAN's name")
    .action(
      rt.action(async (ctx, input: string) => {
        const client = ctx.client();
        const ref = resolveWan(input, await listWans(client), ctx.out);
        const data = await wanDetail(client, ref);
        const w = data.wan;
        ctx.out.result(data, () => {
          const rows: Record<string, string> = {
            WAN: `${w.name} (${w.label})`,
            ...(w.alias ? { Name: w.alias } : {}),
            Link: w.link ?? "unknown",
            "Connection type": w.connection_type ?? "",
            IP: w.ip ? `${w.ip}${w.netmask ? ` / ${w.netmask}` : ""}` : "",
            Gateway: w.gateway ?? "",
            DNS: w.dns.join(", "),
            "Default route": w.default_route ? `yes (metric ${w.default_route_metric ?? "?"})` : "no",
          };
          if (w.detection) {
            rows["Online detection"] = `${detectionText(w)}; ping ${w.detection.ping ?? "?"}, DNS ${w.detection.dns ?? "?"}`;
          }
          ctx.out.skin.statusBlock(rows, w.name);
          if (w.config) ctx.out.skin.statusBlock(Object.fromEntries(Object.entries(w.config).map(([k, v]) => [k, formatValue(v)])), "Settings");
          warnUnavailable(ctx, data.unavailable);
        });
      }),
    );

  const waitHelp = "seconds to wait for the link to change (default: 15 for DHCP, 45 for L2TP, 30 otherwise, as the web page waits)";
  wan
    .command("enable")
    .description("Connect a WAN (the WAN page's Connect button). Can change which WAN carries traffic")
    .argument("<wan>", "wan1, WAN1, 1, the port label or the WAN's name")
    .option("--wait <seconds>", waitHelp)
    .action(rt.action(async (ctx, input: string, o: { wait?: string }) => switchWan(ctx, input, true, o.wait)));

  wan
    .command("disable")
    .description("Disconnect a WAN (the WAN page's Disconnect button). CUTS that WAN's connectivity")
    .argument("<wan>", "wan1, WAN1, 1, the port label or the WAN's name")
    .option("--wait <seconds>", waitHelp)
    .action(rt.action(async (ctx, input: string, o: { wait?: string }) => switchWan(ctx, input, false, o.wait)));

  wan
    .command("active")
    .description("Show which WANs hold default routes in the routing table, and their metrics")
    .action(
      rt.action(async (ctx) => {
        const data = await activeRoutes(ctx.client());
        ctx.out.result(data, () => {
          if (!data.default_routes.length) {
            ctx.out.warning("The routing table has no default route: no WAN carries internet traffic.");
            return;
          }
          ctx.out.skin.table(
            ["wan", "name", "label", "gateway", "metric", "lowest metric"],
            data.default_routes.map((r) => [r.interface, r.alias ?? "", r.label, r.gateway, formatValue(r.metric), data.preferred.includes(r.interface) ? "yes" : ""]),
            { dropEmpty: ["name"] },
          );
          if (data.equal_metric) {
            ctx.out.warning(
              `${data.preferred.length} WANs (${data.preferred.map((name, i) => wanText({ name, alias: data.preferred_aliases[i] })).join(", ")}) hold default routes with the same metric (${data.lowest_metric}); ` +
                "the routing table alone does not show which one carries traffic (`balance show` shows the Link Backup rules).",
            );
          }
        });
      }),
    );
}
