// Online Detection (Transmission > Load Balancing > Online Detection), from online.html:
//   online?form=online  [{interface, t_label, mode, gateway, dns, state, index}]   one entry per WAN
//   online?form=state   [{interface, t_label, state, index}]                      the current verdict
// Fields: mode is auto, manual or always_on; gateway is the ping target and dns the DNS lookup
// target, one IPv4 address each, 0.0.0.0 turning that check off; state is "up" (online) or "down".
// The page edits an entry with {"method":"set","params":{"index","old","new","key"}}, `new` being
// {interface, mode, gateway, dns, enable:"on"}; in manual mode ping and DNS may not both be 0.0.0.0.
// Modes, in the page's help (locale/en_US/help.js, ONLINE_PARAM):
//   auto       "the DNS server of the WAN port will be selected as the destination for DNS Lookup"
//   manual     "you can configure the destination IP address for PING and DNS Lookup manually"
//   always_on  "the status of the port will always be online"
import { UsageError } from "./errors.ts";
import { asList, type JsonRecord } from "./changes.ts";
import { parseIp } from "./net.ts";
import { readOptional, readRequired, str, type Unavailable } from "./reads.ts";
import { choicesText, wanAliases, wanText, type WanRef } from "./wan.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

export const DETECT_MODES: Record<string, string> = {
  auto: "DNS lookups to the WAN's own DNS server",
  manual: "ping and DNS lookups to the targets you set (--ping, --dns)",
  always_on: "always reported online; failover can never fire for this WAN",
};

const MODE_ALIASES: Record<string, string> = {
  auto: "auto",
  automatic: "auto",
  manual: "manual",
  alwayson: "always_on",
  alwaysonline: "always_on",
  always: "always_on",
};

export function parseDetectMode(text: string): string {
  const m = MODE_ALIASES[text.toLowerCase().replace(/[\s_-]+/g, "")];
  if (!m) throw new UsageError(`unknown Online Detection mode "${text}"; use auto, manual or always_on`);
  return m;
}

/** Parses --ping / --dns: one IPv4 address, or off/none/0.0.0.0 to turn that check off. */
export function parseTarget(text: string, flag: string): string {
  const parts = text.split(",").map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1) throw new UsageError(`${flag} takes one address: the router's Online Detection has one ${flag === "--ping" ? "ping" : "DNS"} target per WAN`);
  const t = parts[0] ?? "";
  if (["off", "none", "disable", "disabled"].includes(t.toLowerCase())) return "0.0.0.0";
  return parseIp(t, flag);
}

export interface Detection {
  wan: string;
  label: string;
  alias: string | null;
  mode: string | null;
  ping: string | null;
  dns: string | null;
  /** "up" (online) or "down" (offline), from online?form=state when it answers. */
  state: string | null;
  /** 0-based position in online?form=online, which the edit request needs. */
  position: number;
  raw: JsonRecord;
}

export async function detections(client: Er8411Client): Promise<{ detections: Detection[]; unavailable: Unavailable[] }> {
  const unavailable: Unavailable[] = [];
  const list = asList(await readRequired(client, "online", "online"));
  const live = await readOptional<unknown>(client, "online", "state", unavailable);
  const states = asList(live);
  const aliases = await wanAliases(client, list.map((d) => String(d.interface)));
  return {
    detections: list.map((d, i) => ({
      wan: String(d.interface),
      label: str(d.t_label) ?? String(d.interface),
      alias: aliases.get(String(d.interface)) ?? null,
      mode: str(d.mode) ?? null,
      ping: str(d.gateway) ?? null,
      dns: str(d.dns) ?? null,
      state: str(states.find((s) => s.interface === d.interface)?.state) ?? str(d.state) ?? null,
      position: i,
      raw: d,
    })),
    unavailable,
  };
}

export function detectionFor(wan: WanRef, list: Detection[]): Detection {
  const d = list.find((x) => x.wan === wan.name);
  if (!d) throw new UsageError(`${wanText(wan)} has no Online Detection entry; the entries are: ${choicesText(list.map((x) => ({ name: x.wan, label: x.label, alias: x.alias })))}`);
  return d;
}

/** The store fields of online.html: they make up `old` when an entry is edited. */
export const DETECT_STORE_FIELDS = ["interface", "mode", "gateway", "dns", "enable", "state", "t_label"];

export function buildDetection(current: Detection, o: { mode?: string; ping?: string; dns?: string }): JsonRecord {
  const mode = o.mode !== undefined ? parseDetectMode(o.mode) : (current.mode ?? "auto");
  const gateway = o.ping !== undefined ? parseTarget(o.ping, "--ping") : (current.ping ?? "0.0.0.0");
  const dns = o.dns !== undefined ? parseTarget(o.dns, "--dns") : (current.dns ?? "0.0.0.0");
  if (mode === "manual" && gateway === "0.0.0.0" && dns === "0.0.0.0") {
    throw new UsageError("manual mode needs a ping target (--ping) or a DNS target (--dns); both are 0.0.0.0");
  }
  return { interface: current.wan, mode, gateway, dns, enable: "on" };
}
