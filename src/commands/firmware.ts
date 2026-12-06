// `firmware`: the installed version, and which known failover fixes it lacks (src/core/firmware.ts).
// Read-only: `firmware?form=upgrade` (`get`). Uploading or installing firmware is not provided.
import type { Command } from "commander";
import { checkFirmware, readFirmware } from "../core/firmware.ts";
import type { Runtime } from "../core/runtime.ts";

export function registerFirmware(program: Command, rt: Runtime): void {
  const fw = program.command("firmware").description("Installed firmware, and which known failover fixes it lacks");

  fw.command("show")
    .description("Show the installed firmware version, build and hardware version")
    .action(
      rt.action(async (ctx) => {
        const f = await readFirmware(ctx.client());
        ctx.out.result(f, () =>
          ctx.out.skin.statusBlock(
            {
              Model: f.model ?? "",
              Hardware: f.hardware_version ?? "",
              Version: f.version,
              Build: f.build ?? "",
              Rel: f.rel ?? "",
              "As reported": f.firmware_version,
            },
            "Firmware",
          ),
        );
      }),
    );

  fw.command("check")
    .description("Compare the installed firmware with the known releases: missing failover fixes and the upgrade path")
    .action(
      rt.action(async (ctx) => {
        const c = checkFirmware(await readFirmware(ctx.client()));
        ctx.out.result(c, () => {
          const skin = ctx.out.skin;
          skin.statusBlock(
            {
              Installed: c.installed.firmware_version,
              "Newest known": c.newest,
              Status: c.up_to_date ? "up to date" : "an upgrade is available",
            },
            "Firmware check",
          );
          if (c.before_first_safe_for_link_backup) {
            ctx.out.warning(`${c.installed.version} is older than ${c.first_safe_for_link_backup}, the first build the research report treats as safe for Link Backup`);
          }
          if (c.missing_fixes.length) {
            skin.section("Failover fixes this router lacks");
            for (const r of c.missing_fixes) {
              const label = r.version + (r.prerelease ? " (pre-release)" : "");
              if (r.url) skin.status(label, r.url);
              else skin.hint(label);
              for (const f of r.fixes) skin.hint(`  - ${f}`);
            }
          }
          if (c.upgrade_path.length) {
            skin.section("Upgrade path");
            c.upgrade_path.forEach((s, i) => skin.status(`${i + 1}. ${s.to}`, `${s.reason}${s.url ? ` (${s.url})` : ""}`));
          }
          for (const w of c.warnings) ctx.out.warning(w);
          skin.section("Not fixed in any known release");
          for (const u of c.unfixed) skin.hint(`- ${u}`);
          ctx.out.info(c.basis);
        });
      }),
    );
}
