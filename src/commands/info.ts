// `info`: model, firmware, uptime, CPU, memory and temperature.
// Sources (all read-only `get` calls, checked on firmware 1.2.1):
//   firmware?form=upgrade      model, hardware_version, firmware_version, sn
//   locale?form=lang           uptime in seconds (answers without a login)
//   sys_status?form=cpu_usage  {"core1": <percent>, ...}
//   sys_status?form=mem_usage  {"mem": <percent>}
//   status?form=temperature    {"cpu_temp", "pcb_temp"} in degrees Celsius
// status?form=router|all answer error_code 1014 on 1.2.1, so they are not used. Any source that
// fails is listed under `unavailable` instead of failing the command; only the firmware read is
// required.
import type { Command } from "commander";
import { toCliError } from "../core/errors.ts";
import type { Runtime } from "../core/runtime.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

export function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

interface Unavailable {
  endpoint: string;
  error: string;
  error_code?: string;
}

async function optional<T>(client: Er8411Client, module: string, form: string, missing: Unavailable[]): Promise<T | undefined> {
  try {
    return (await client.call(module, form, "get")) as T;
  } catch (err) {
    const e = toCliError(err);
    if (e.type === "login_refused" || e.type === "usage") throw e;
    missing.push({ endpoint: `${module}?form=${form}`, error: e.message, ...(e.details.error_code !== undefined ? { error_code: String(e.details.error_code) } : {}) });
    return undefined;
  }
}

function num(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v.trim()) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function registerInfo(program: Command, rt: Runtime): void {
  program
    .command("info")
    .description("Show model, firmware, uptime, CPU, memory and temperature")
    .action(
      rt.action(async (ctx) => {
        const client = ctx.client();
        const unavailable: Unavailable[] = [];
        const fw = (await client.call("firmware", "upgrade", "get")) as Record<string, unknown>;
        let uptime: number | undefined;
        try {
          uptime = num((await client.publicInfo()).uptime);
        } catch (err) {
          unavailable.push({ endpoint: "locale?form=lang", error: toCliError(err).message });
        }
        const cpu = await optional<Record<string, unknown>>(client, "sys_status", "cpu_usage", unavailable);
        const mem = await optional<Record<string, unknown>>(client, "sys_status", "mem_usage", unavailable);
        const temp = await optional<Record<string, unknown>>(client, "status", "temperature", unavailable);

        const cpuCores = cpu ? Object.fromEntries(Object.entries(cpu).map(([k, v]) => [k, num(v)])) : undefined;
        const data = {
          model: fw.model ?? null,
          hardware_version: fw.hardware_version ?? null,
          firmware_version: fw.firmware_version ?? null,
          serial: fw.sn ?? null,
          uptime_seconds: uptime ?? null,
          cpu_percent: cpuCores ?? null,
          memory_percent: num(mem?.mem) ?? null,
          temperature_celsius: temp ? { cpu: num(temp.cpu_temp) ?? null, board: num(temp.pcb_temp) ?? null } : null,
          unavailable,
        };
        ctx.out.result(data, () => {
          const rows: Record<string, string> = {
            Model: String(data.model ?? ""),
            Hardware: String(data.hardware_version ?? ""),
            Firmware: String(data.firmware_version ?? ""),
            Serial: String(data.serial ?? ""),
          };
          if (uptime !== undefined) rows.Uptime = formatUptime(uptime);
          if (cpuCores) rows.CPU = Object.entries(cpuCores).map(([k, v]) => `${k} ${v ?? "?"}%`).join(", ");
          if (data.memory_percent !== null) rows.Memory = `${data.memory_percent}%`;
          if (data.temperature_celsius) rows.Temperature = `CPU ${data.temperature_celsius.cpu ?? "?"} °C, board ${data.temperature_celsius.board ?? "?"} °C`;
          ctx.out.skin.statusBlock(rows, "Router");
          for (const u of unavailable) ctx.out.warning(`${u.endpoint} unavailable: ${u.error}`);
        });
      }),
    );
}
