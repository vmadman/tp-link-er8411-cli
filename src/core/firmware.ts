// Installed firmware, and how it compares with the known releases (src/core/firmware-releases.ts).
// Source: `firmware?form=upgrade` (`get`), which answers model, hardware_version and
// firmware_version, for example "1.2.1 Build 20240308 Rel.75819" (seen on firmware 1.2.1).
// Nothing here uploads or installs firmware.
import { UsageError } from "./errors.ts";
import { FIRMWARE_RELEASES, FIRST_SAFE_FOR_LINK_BACKUP, UNFIXED_GAPS, type FirmwareRelease } from "./firmware-releases.ts";
import type { Er8411Client } from "../utils/er8411-backend.ts";

export interface ParsedVersion {
  /** Dotted version, for example "1.2.1". */
  version: string;
  build: string | null;
  rel: string | null;
}

/** Parses "1.2.1 Build 20240308 Rel.75819" (any part after the version may be missing). */
export function parseFirmwareVersion(text: string): ParsedVersion {
  const m = text.match(/(\d+(?:\.\d+)+)/);
  if (!m) throw new UsageError(`cannot read a version number from "${text}"`);
  return {
    version: m[1],
    build: text.match(/Build\s*(\d+)/i)?.[1] ?? null,
    rel: text.match(/Rel\.?\s*(\d+)/i)?.[1] ?? null,
  };
}

/** Compares dotted versions numerically: "1.4.10" is newer than "1.4.9". */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

export interface InstalledFirmware extends ParsedVersion {
  model: string | null;
  hardware_version: string | null;
  /** The router's text, unchanged. */
  firmware_version: string;
}

export async function readFirmware(client: Er8411Client): Promise<InstalledFirmware> {
  const fw = ((await client.call("firmware", "upgrade", "get")) ?? {}) as Record<string, unknown>;
  const text = typeof fw.firmware_version === "string" ? fw.firmware_version : "";
  if (!text) throw new UsageError("the router did not report a firmware version (firmware?form=upgrade)");
  return {
    model: typeof fw.model === "string" ? fw.model : null,
    hardware_version: typeof fw.hardware_version === "string" ? fw.hardware_version : null,
    firmware_version: text,
    ...parseFirmwareVersion(text),
  };
}

export interface UpgradeStep {
  to: string;
  reason: string;
  url: string | null;
}

export interface FirmwareCheck {
  installed: InstalledFirmware;
  /** The installed version is in the table. */
  known: boolean;
  newest: string;
  up_to_date: boolean;
  /** The installed version is older than the first build the report treats as safe for Link Backup. */
  before_first_safe_for_link_backup: boolean;
  first_safe_for_link_backup: string;
  /** Releases newer than the installed one that carry failover items, oldest first. */
  missing_fixes: { version: string; prerelease: boolean; fixes: string[]; url: string | null }[];
  upgrade_path: UpgradeStep[];
  /** Notes that apply to the upgrade: downgrade limits and required steps. */
  warnings: string[];
  /** Known gaps no release in the table fixes. */
  unfixed: string[];
  /** Where the table comes from, and what it does not cover. */
  basis: string;
}

/** Compares an installed version with the release table. Pure: no router call. */
export function checkFirmware(installed: InstalledFirmware, releases: FirmwareRelease[] = FIRMWARE_RELEASES): FirmwareCheck {
  const v = installed.version;
  const general = releases.filter((r) => !r.prerelease);
  const newest = general.reduce((a, b) => (compareVersions(b.version, a.version) > 0 ? b : a)).version;
  const newer = releases.filter((r) => compareVersions(r.version, v) > 0).sort((a, b) => compareVersions(a.version, b.version));
  const current = releases.find((r) => compareVersions(r.version, v) === 0);

  const path: UpgradeStep[] = [];
  const warnings: string[] = [];
  let from = current;
  // Required intermediate steps: a release that says the next upgrade must go to a given version.
  while (from?.mustUpgradeTo && compareVersions(from.mustUpgradeTo, newest) < 0) {
    const step = releases.find((r) => r.version === from!.mustUpgradeTo);
    path.push({ to: from.mustUpgradeTo, reason: `${from.version} must be upgraded to ${from.mustUpgradeTo} first (${from.version} release note)`, url: step?.url ?? null });
    from = step;
  }
  if (compareVersions(newest, v) > 0) {
    const target = releases.find((r) => r.version === newest);
    path.push({ to: newest, reason: "the newest known release", url: target?.url ?? null });
  }
  const last = path[path.length - 1]?.to ?? v;
  for (const r of newer) {
    if (compareVersions(r.version, last) > 0 || r.prerelease) continue;
    // Quoted as the table has it; the path ends at or after this release.
    if (r.noDowngrade) warnings.push(`The target ${last} is at or after ${r.version}, whose release note says: "${r.notes.filter((n) => /irreversible|downgrade/i.test(n)).join(" ")}"`);
  }
  if (path.length && !current?.mustUpgradeTo) {
    warnings.push(`No release in the table requires an intermediate step from ${v}; read the target's release note before upgrading.`);
  }

  return {
    installed,
    known: Boolean(current),
    newest,
    up_to_date: compareVersions(v, newest) >= 0,
    before_first_safe_for_link_backup: compareVersions(v, FIRST_SAFE_FOR_LINK_BACKUP) < 0,
    first_safe_for_link_backup: FIRST_SAFE_FOR_LINK_BACKUP,
    missing_fixes: newer.filter((r) => r.fixes.length).map((r) => ({ version: r.version, prerelease: Boolean(r.prerelease), fixes: r.fixes, url: r.url ?? null })),
    upgrade_path: path,
    warnings,
    unfixed: UNFIXED_GAPS,
    basis:
      "Release notes from 1.3.1 to 1.4.11 as quoted in the project's failover research report; releases before 1.3.1 are not in the table, and 1.4.2 to 1.4.9 were not read.",
  };
}
