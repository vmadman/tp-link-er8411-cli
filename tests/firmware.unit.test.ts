// Firmware version parsing and the release-table check (src/core/firmware.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkFirmware, compareVersions, parseFirmwareVersion, readFirmware, type InstalledFirmware } from "../src/core/firmware.ts";
import { FIRMWARE_RELEASES, FIRST_SAFE_FOR_LINK_BACKUP } from "../src/core/firmware-releases.ts";
import type { Er8411Client } from "../src/utils/er8411-backend.ts";

function installed(text: string): InstalledFirmware {
  return { model: "ER8411", hardware_version: "ER8411 v1.0", firmware_version: text, ...parseFirmwareVersion(text) };
}

describe("versions", () => {
  test("parseFirmwareVersion reads version, build and rel; missing parts are null", () => {
    assert.deepEqual(parseFirmwareVersion("1.2.1 Build 20240308 Rel.75819"), { version: "1.2.1", build: "20240308", rel: "75819" });
    assert.deepEqual(parseFirmwareVersion("v1.4.11"), { version: "1.4.11", build: null, rel: null });
    assert.throws(() => parseFirmwareVersion("unknown"), /cannot read a version number/);
  });

  test("compareVersions is numeric per part; missing parts count as 0", () => {
    assert.equal(compareVersions("1.4.10", "1.4.9"), 1);
    assert.equal(compareVersions("1.3.2", "1.4.1"), -1);
    assert.equal(compareVersions("1.4", "1.4.0"), 0);
  });

  test("the release table is in version order, and the first safe build is in it", () => {
    const versions = FIRMWARE_RELEASES.map((r) => r.version);
    assert.deepEqual(versions, [...versions].sort(compareVersions));
    assert.ok(versions.includes(FIRST_SAFE_FOR_LINK_BACKUP));
  });
});

describe("checkFirmware", () => {
  test("1.2.1: before the first safe build, every later fix missing, upgrade straight to the newest", () => {
    const c = checkFirmware(installed("1.2.1 Build 20240308 Rel.75819"));
    assert.equal(c.known, false);
    assert.equal(c.newest, "1.4.11");
    assert.equal(c.up_to_date, false);
    assert.equal(c.before_first_safe_for_link_backup, true);
    assert.deepEqual(c.missing_fixes.map((m) => m.version), ["1.3.1", "1.4.0", "1.4.1", "1.4.10", "1.4.11"]);
    assert.equal(c.missing_fixes.find((m) => m.version === "1.4.0")?.prerelease, true);
    assert.deepEqual(c.upgrade_path.map((s) => s.to), ["1.4.11"]);
    assert.ok(c.warnings.some((w) => w.includes("1.3.3") && w.includes("irreversible")), "the path crosses the irreversible 1.3.3");
    assert.ok(c.warnings.some((w) => w.includes("1.4.1") && w.includes("Cannot be downgraded")));
    assert.ok(c.unfixed.length >= 1);
  });

  test("1.3.3: the next upgrade must go to 1.3.6 first", () => {
    const c = checkFirmware(installed("1.3.3 Build 20251001 Rel.00000"));
    assert.equal(c.known, true);
    assert.deepEqual(c.upgrade_path.map((s) => s.to), ["1.3.6", "1.4.11"]);
    assert.match(c.upgrade_path[0].reason, /1\.3\.3 must be upgraded to 1\.3\.6 first/);
    assert.ok(!c.warnings.some((w) => /No release in the table requires an intermediate step/.test(w)));
  });

  test("1.4.11: up to date, nothing missing, no path", () => {
    const c = checkFirmware(installed("1.4.11 Build 20261020 Rel.00000"));
    assert.equal(c.up_to_date, true);
    assert.equal(c.before_first_safe_for_link_backup, false);
    assert.deepEqual(c.missing_fixes, []);
    assert.deepEqual(c.upgrade_path, []);
    assert.deepEqual(c.warnings, []);
  });

  test("a version newer than the table counts as up to date", () => {
    const c = checkFirmware(installed("1.9.0"));
    assert.equal(c.up_to_date, true);
    assert.equal(c.known, false);
  });

  test("readFirmware requires a firmware_version", async () => {
    const client = (answer: unknown) => ({ call: async () => answer }) as unknown as Er8411Client;
    const f = await readFirmware(client({ model: "ER8411", hardware_version: "ER8411 v1.0", firmware_version: "1.3.2 Build 20250101 Rel.1" }));
    assert.equal(f.version, "1.3.2");
    await assert.rejects(readFirmware(client({})), /did not report a firmware version/);
  });
});
