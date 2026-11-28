// `routes`: the system routing table, static routes and policy routes. Endpoints and field
// meanings: src/core/routes.ts and src/core/wan.ts (routingTable).
import type { Command } from "commander";
import { addListEntry, deleteListEntry, entryAsChanges, entryKey } from "../core/changes.ts";
import type { Runtime } from "../core/runtime.ts";
import {
  buildPolicyRoute,
  buildStaticRoute,
  findEntry,
  policyChoices,
  policyRoutes,
  routeInterfaces,
  staticRoutes,
  type PolicyRouteInput,
  type StaticRouteInput,
} from "../core/routes.ts";
import { isDefaultRoute, routingTable, wanText } from "../core/wan.ts";
import { formatValue } from "../utils/output.ts";

/** A policy route's WANs as prose: "WAN1 (Fiber), WAN2". */
function wansText(r: { wans: string[]; wan_aliases: (string | null)[] }): string {
  return r.wans.map((name, i) => wanText({ name, alias: r.wan_aliases[i] })).join(", ");
}

function strip<T extends { raw: unknown }>(list: T[]): Omit<T, "raw">[] {
  return list.map(({ raw: _raw, ...rest }) => rest);
}

export function registerRoutes(program: Command, rt: Runtime): void {
  const routes = program.command("routes").description("Routing table, static routes and policy routes. Changes here affect connectivity");

  routes
    .command("table")
    .description("Show the system routing table (default routes are 0.0.0.0/0.0.0.0)")
    .action(
      rt.action(async (ctx) => {
        const table = await routingTable(ctx.client());
        ctx.out.result(table, () =>
          ctx.out.skin.table(
            ["destination", "mask", "gateway", "interface", "name", "metric", "default"],
            table.map((r) => [r.dest, r.mask, r.gateway, `${r.interface}${r.label !== r.interface ? ` (${r.label})` : ""}`, r.alias ?? "", formatValue(r.metric), isDefaultRoute(r) ? "yes" : ""]),
            { dropEmpty: ["name"] },
          ),
        );
      }),
    );

  const st = routes.command("static").description("Static routes: list, add, delete");

  st.command("list")
    .description("List the static routes")
    .action(
      rt.action(async (ctx) => {
        const list = strip(await staticRoutes(ctx.client()));
        ctx.out.result(list, () => {
          if (!list.length) return ctx.out.info("No static routes.");
          ctx.out.skin.table(
            ["#", "name", "destination", "mask", "gateway", "interface", "wan name", "metric", "enabled", "note"],
            list.map((r) => [String(r.id), r.name, r.dest, r.mask, r.gateway, r.interface, r.alias ?? "", r.metric, r.enabled ? "yes" : "no", r.note]),
            { dropEmpty: ["wan name"] },
          );
        });
      }),
    );

  st.command("add")
    .description("Add a static route. Affects connectivity")
    .requiredOption("--name <name>", "a name for the route (at most 32 characters)")
    .requiredOption("--dest <network>", "destination network, as 10.0.0.0 with --mask, or 10.0.0.0/8")
    .option("--mask <mask>", "subnet mask, 255.0.0.0 or 8")
    .requiredOption("--gateway <ip>", "next-hop gateway address")
    .requiredOption("--interface <name>", "outgoing interface: WAN1, LAN1, a VPN tunnel, its label, or a WAN's name")
    .option("--metric <n>", "0 to 15 (default 0)")
    .option("--note <text>", "description (at most 32 characters)")
    .option("--disabled", "add the route turned off")
    .addHelpText("after", "\nExample: routes static add --name office --dest 10.20.0.0/16 --gateway 192.168.0.254 --interface LAN1")
    .action(
      rt.action(async (ctx, o: StaticRouteInput) => {
        const client = ctx.client();
        const existing = await staticRoutes(client);
        const ifaces = await routeInterfaces(client);
        const entry = buildStaticRoute(o, ifaces, existing, ctx.out);
        const on = ifaces.find((i) => i.name === entry.interface) ?? { name: String(entry.interface) };
        await addListEntry(ctx, {
          module: "routing",
          form: "static_routing",
          entry,
          index: existing.length,
          summary: `Add static route "${o.name}": ${String(entry.target)}/${String(entry.netmask)} via ${String(entry.gateway)} on ${wanText(on)}.`,
          changes: entryAsChanges(entry, "add"),
          affectsConnectivity: true,
        });
      }),
    );

  st.command("delete")
    .description("Delete a static route. Affects connectivity")
    .argument("<route>", "the route's number in `routes static list`, or its name")
    .action(
      rt.action(async (ctx, which: string) => {
        const client = ctx.client();
        const route = findEntry(which, await staticRoutes(client), "static route");
        await deleteListEntry(ctx, {
          module: "routing",
          form: "static_routing",
          key: entryKey(route.raw, route.id - 1),
          index: route.id - 1,
          summary: `Delete static route ${route.id} "${route.name}": ${route.dest}/${route.mask} via ${route.gateway} on ${wanText({ name: route.interface, alias: route.alias })}.`,
          affectsConnectivity: true,
        });
      }),
    );

  const pol = routes
    .command("policy")
    .description("Policy routes: list, add, delete")
    .addHelpText(
      "after",
      "\nModes (--mode): priority applies the rule while any of its WANs is online (Online Detection);\n" +
        "only applies it always, whatever the WAN state, so it bypasses failover.",
    );

  pol
    .command("list")
    .description("List the policy routes")
    .action(
      rt.action(async (ctx) => {
        const list = strip(await policyRoutes(ctx.client()));
        ctx.out.result(list, () => {
          if (!list.length) return ctx.out.info("No policy routes.");
          ctx.out.skin.table(
            ["#", "name", "service", "source", "destination", "wans", "schedule", "mode", "enabled", "id"],
            list.map((r) => [String(r.id), r.name, r.service, r.src, r.dst, wansText(r), r.schedule, r.mode, r.enabled ? "yes" : "no", r.rule_id]),
          );
          for (const r of list) {
            if (r.enabled && r.mode === "Only") ctx.out.warning(`policy route "${r.name}" uses mode Only: its traffic stays on ${wansText(r)} even when offline.`);
          }
        });
      }),
    );

  pol
    .command("add")
    .description("Add a policy route. Affects which WAN carries the matched traffic")
    .requiredOption("--name <name>", "a name for the rule")
    .requiredOption("--wan <wans...>", "the WAN(s) the matched traffic uses (wan1, its label or its name)")
    .option("--service <name>", "service type (default ALL)")
    .option("--src <group>", "source IP group (default IPGROUP_ANY)")
    .option("--dst <group>", "destination IP group (default IPGROUP_ANY)")
    .option("--schedule <name>", "time range (default Any)")
    .option("--mode <mode>", "priority or only (default priority)")
    .option("--comment <text>", "description (at most 50 characters)")
    .option("--id <n>", "rule ID; a smaller ID takes effect first")
    .option("--disabled", "add the rule turned off")
    .action(
      rt.action(async (ctx, o: Omit<PolicyRouteInput, "wans" | "ruleId"> & { wan: string[]; id?: string }) => {
        const client = ctx.client();
        const existing = await policyRoutes(client);
        const wanIfaces = (await routeInterfaces(client)).filter((i) => !/^LAN/i.test(i.name));
        const entry = buildPolicyRoute({ ...o, wans: o.wan, ruleId: o.id }, wanIfaces, await policyChoices(client), existing, ctx.out);
        const via = [entry.interfaces].flat().map((n) => wanText(wanIfaces.find((i) => i.name === n) ?? { name: String(n) }));
        await addListEntry(ctx, {
          module: "policy_route",
          form: "policy_route",
          entry,
          index: existing.length,
          summary: `Add policy route "${o.name}": ${String(entry.src_ipgroup)} to ${String(entry.dst_ipgroup)} (${String(entry.service_type)}) via ${via.join(", ")}, mode ${String(entry.mode)}.`,
          changes: entryAsChanges(entry, "add"),
          affectsConnectivity: true,
        });
      }),
    );

  pol
    .command("delete")
    .description("Delete a policy route. Affects which WAN carries traffic")
    .argument("<rule>", "the rule's number in `routes policy list`, or its name")
    .action(
      rt.action(async (ctx, which: string) => {
        const client = ctx.client();
        const rule = findEntry(which, await policyRoutes(client), "policy route");
        await deleteListEntry(ctx, {
          module: "policy_route",
          form: "policy_route",
          key: entryKey(rule.raw, rule.id - 1),
          index: rule.id - 1,
          summary: `Delete policy route ${rule.id} "${rule.name}" (via ${wansText(rule)}).`,
          affectsConnectivity: true,
        });
      }),
    );
}
