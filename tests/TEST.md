# TEST.md: cli-anything-er8411

This is CLI-Anything's test plan and results file (`HARNESS.md`, Phases 4 to 6), adapted to
TypeScript as `ER8411.md` ("Departures from HARNESS.md") describes: `node --test` instead of pytest,
and `resolveCli()` in `tests/helpers.ts` instead of `_resolve_cli()`.

- `npm test` runs the unit tests (`tests/*.unit.test.ts`): synthetic data only, no network except
  a fake router on 127.0.0.1.
- `npm run test:e2e` runs the E2E tests (`tests/*.e2e.test.ts`) against the real router named by the
  normal settings lookup (`ER8411.md`, "Settings"; for a developer, `./.env.local`).
- `RCLI_FORCE_INSTALLED=1 npm run test:e2e` requires the installed `rcli`
  command (after `npm run build && npm link`) instead of falling back to `node src/cli.ts`.

The repository is public, so every fixture is synthetic: LAN addresses in 192.168.0.0/24, WAN
addresses in the documentation ranges 198.51.100.0/24 and 203.0.113.0/24, MAC addresses of the form
`00:00:00:00:00:xx`, and no real host names. E2E tests check the structure and types of the router's
answers, never its values, and write nothing the router sent to disk.

## Part 1: Test plan

### Test inventory

| File | Kind | Planned tests |
| --- | --- | --- |
| `tests/helpers.ts` | `resolveCli()`, the CLI runner, temporary directories | (helper) |
| `tests/fake-router.ts` | a fake ER8411 on 127.0.0.1, random port | (helper) |
| `tests/config.unit.test.ts` | settings resolution, URL and boolean parsing, state and config directories | 14 |
| `tests/session.unit.test.ts` | the login cache: keying, lock, permissions, corrupt files | 9 |
| `tests/client.unit.test.ts` | the router client against the fake router: RSA login, login counts, 704 and 700 handling | 14 |
| `tests/catalog.unit.test.ts` | endpoint catalog lookup | 5 |
| `tests/changes.unit.test.ts` | read-modify-write, diff, dry run, `--yes` requirement, list edits | 14 |
| `tests/wan.unit.test.ts` | WAN names and aliases (resolution, ambiguity, output naming), the alias cache, default-route summary, WAN list against the fake router | 25 |
| `tests/audit.unit.test.ts` | every audit rule firing and not firing, primary choice, ordering | 34 |
| `tests/logs.unit.test.ts` | log levels, paging, filters, `since` | 8 |
| `tests/watch.unit.test.ts` | snapshot diffing, switch timing, log-line parsing, outages, `--since` | 18 |
| `tests/firmware.unit.test.ts` | version parsing and comparison, release-table check | 9 |
| `tests/diag.unit.test.ts` | ping and traceroute output parsing, limits, interface choice, status words, which WAN a LAN-sent test used, a ping run | 16 |
| `tests/ping-targets.unit.test.ts` | the default target: random pick from the list, injectable random source, naming a given target | 4 |
| `tests/builders.unit.test.ts` | argument parsers and request builders (net, args, balance, detect, routes) | 18 |
| `tests/output.unit.test.ts` | formatting, JSON envelope, table row colours, error types and exit codes, REPL line splitting | 12 |
| `tests/cli.unit.test.ts` | the CLI as a subprocess against the fake router: reads, writes, dry runs, exit codes | 43 |
| `tests/router.e2e.test.ts` | the live router: core reads and the CLI as a subprocess, read-only plus dry runs, router-side ping and traceroute | 30 |

### Unit test plan

**`src/core/config.ts`, `src/core/paths.ts`** (`config.unit.test.ts`)
- `normalizeUrl`: bare host means https, port kept, path and trailing slash dropped, http kept,
  other schemes and garbage refused.
- `parseBool`: true/false, 1/0, yes/no, on/off in any case; anything else is a usage error.
- `resolveSettings` order: flag over `ER8411_*` environment over `--env-file` over `./.env.local`
  over `<config dir>/.env`; an empty value falls through; `--env-file` must exist, the others may
  be missing; defaults (`https://192.168.0.1`, `admin`, TLS verification off, 20 s); bad timeout.
- `describeSettings` never contains the password.
- `stateDir` / `configDir` follow `XDG_STATE_HOME` / `XDG_CONFIG_HOME`.

**`src/core/session.ts`** (`session.unit.test.ts`)
- Set, get and delete by `sessionKey(url, username)`; two keys do not overwrite each other.
- The file is mode 0600 and its directory 0700 where the platform supports POSIX permissions.
- A missing or corrupt cache reads as empty; a write leaves no temporary file behind.
- Lock: a lock held by a live process blocks and then fails with a message naming the lock file;
  a lock left by a dead process, or older than 10 s, is taken over; the lock is released after a
  write.

**`src/utils/er8411-backend.ts`** (`client.unit.test.ts`, with the fake router)
- RSA login: the fake router decrypts the client's ciphertext with a key generated in the test by
  `node:crypto`; the plaintext is `<password>_<uptime>`, zero-filled on the right to the modulus
  width.
- Exactly one login per run: several calls, and a second client sharing the cache, log in once.
- An expired token (`error_code 704`, or HTTP 500 "Session ID is invalid!") causes exactly one
  fresh login and one resend; a router that keeps rejecting fails after that one retry.
- A wrong password (`error_code 700`) throws `LoginRefusedError` after exactly one attempt, also
  when it happens during the re-login after a 704; no missing password ever contacts the router.
- Non-zero `error_code` throws `RouterApiError`; HTTP 404 and non-JSON bodies throw
  `TransportError`; `preview()` hides the token; `logout()` empties the cache; `publicInfo()` does
  not log in; the Referer and cookie headers are sent.

**`src/core/catalog.ts`** (`catalog.unit.test.ts`): `loadCatalog`, `findEndpoint` with and without
the `admin/` prefix, `tryFindEndpoint` for an unknown endpoint, `menuPath`.

**`src/core/changes.ts`** (`changes.unit.test.ts`, with a recording client)
- `diffRecords`, `sameValue` ("WAN1" equals `["WAN1"]`), `entryKey`, `asList`, `entryAsChanges`.
- `sendChange`: `--dry-run` sends nothing and reports the request; `--json` without `--yes` is a
  usage error and sends nothing; with `--yes` it sends once.
- `setRecord`: reads, merges, sends the complete record, reads it back and reports `verified`; no
  change sends nothing; a list answer is refused.
- `editListEntry`, `addListEntry`, `deleteListEntry`: request shapes (`index`, `old`, `new`,
  `key`), and the entry-count check.

**`src/core/wan.ts`** (`wan.unit.test.ts`)
- `resolveWan`: "wan1", "WAN1", "1", the label in any case and spacing, and the alias (with its
  "lte -> WAN5 (LTE)" note); names, numbers and labels win over aliases; an alias two
  WANs share is refused naming both; an unknown name lists the WANs. `resolveWans` splits commas
  and drops repeats. `labelOf`, `wanText`, `wanTextOf`, `aliasOf`, `annotateWans`, `wansMentioned`.
- `summarizeDefaultRoutes`: no default route, one preferred WAN, equal metrics, a missing metric.
- `listWans`, `wanList`, `wanDetail`, `routingTable` against the fake router, including the
  `status2` fallback; the alias is the Host Name of a DHCP WAN only.
- The alias cache: a fresh cache reads nothing, keyed by router URL; a stale entry is read again;
  `wanDetail` refreshes its WAN's entry; a failed read gives `null`, is not kept and fails nothing;
  an unreadable cache file is ignored.

**`src/core/audit.ts`** (`audit.unit.test.ts`, pure, on recorded inputs)
- A healthy baseline (WAN1 primary, WAN2 backup, fault_all, manual detection with public targets,
  WAN1 preferred route, newest firmware) gives only `standalone-failback`.
- Each rule fires on the smallest change from the baseline that triggers it, with the expected
  severity and fix command: `load-balancing-off`, `no-failover-rule`, `primary-not-in-link-backup`,
  `link-backup-rule-off`, `link-backup-timer-mode`, `several-primaries`, `link-backup-mode`,
  `primary-down`, `backup-wan-down`, `wan-outside-link-backup` (problem when up, warning when
  down), `equal-default-route-metrics`, `primary-not-preferred-route`, `detection-missing`,
  `always-online-primary`, `always-online-backup`, `detection-auto`, `detection-no-target`,
  `detection-single-target`, `detection-target-local`, `policy-route-only-mode`,
  `firmware-missing-failover-fixes`, `firmware-not-newest`, `wan-gateway-private` (private and
  shared), `audit-incomplete`.
- `resolvePrimary`, `addressScope`, `countFindings`, findings sorted by severity.

**`src/core/logs.ts`** (`logs.unit.test.ts`): `parseLevel`; `readLog` paging and `total`, type and
level filters, `match`, `since` stopping at the first older line, `truncated` at `maxPages`.

**`src/core/watch.ts`** (`watch.unit.test.ts`)
- `snapshotFrom` and `diffSnapshots`: link and online changes, `null` is not a change, the
  lowest-metric route moving.
- `measureSwitches` and `summarizeWatch`: failover and failback times, a route that never moved.
- `parseLogLine` for each line shape in the module header (DHCP obtained, released, renewed, lease
  expired, discover timeout, failed; link up/down; online/offline; web login/logout; `wan_other`;
  unrelated lines), `wanFromLabel`, `outagesFrom` (closed and open outages), router time helpers,
  `routerClockText`, `parseSince` (date, date and time, clock time, durations, bad input),
  `parseSeconds`.

**`src/core/firmware.ts`** (`firmware.unit.test.ts`): `parseFirmwareVersion`, `compareVersions`
("1.4.10" after "1.4.9"), `checkFirmware` for 1.2.1 (before the first safe build, missing fixes,
upgrade path), 1.3.3 (required step to 1.3.6), 1.4.11 (up to date), an unknown version.

**`src/core/diag.ts`** (`diag.unit.test.ts`): `parsePing` (replies, `time<1`, timeouts, statistics,
messages, summary computed without a statistics line), `parseTraceroute` (hops, `*`, several
hosts at one hop, `!H` flags, "Trace Complete."), `validateTarget`, `checkRange`,
`resolveInterface`, wait times, `clientWithTimeout`, `pingStatus` (ok, loss, no reply), `routeFor`
(longest prefix, then lowest metric; equal routes give no answer), `wanFromFirstHop`, and a
`ping()` run against the fake router.

**`src/core/ping-targets.ts`** (`ping-targets.unit.test.ts`): `chooseTarget` without a target picks
from the list using the random source passed in (every index reachable, a source returning 1 stays
in range, `Math.random` by default); a given target is kept and named when it is on the list;
`describeTarget`.

**Table row colours** (`output.unit.test.ts`): `rowTones` colours whole rows; with the colour codes
stripped the text equals the uncoloured table, so the codes change no column width; no codes when
colour is off.

**Builders** (`builders.unit.test.ts`): `ipToInt`/`parseIp`/`parseMask`/`networkOf`;
`parseParams`, `parseFields` (keeps the field's type, refuses unknown fields); `parseBackupMode`,
`parseOnOff`, `buildBackupRule` (one rule per WAN, backup not a primary, schedule only for timer);
`parseDetectMode`, `parseTarget`, `buildDetection`; `buildStaticRoute`, `buildPolicyRoute`,
`findEntry`.

**Output and errors** (`output.unit.test.ts`): `formatValue`; the JSON envelope for success and
failure; each error class's type and exit code (0, 1, 2, 3); `toCliError`; `splitLine` quoting.

**CLI subprocess against the fake router** (`cli.unit.test.ts`)
- `--help`, `--version`, unknown command (exit 2, JSON error), `session status` (password never
  printed), `session login`.
- Reads: `wan list`, `wan active`, `balance show`, `detect show`, `routes table`, `logs show`,
  `firmware check`, `watch history`, `info` (an unavailable source is listed, not fatal).
- Writes: `api set` with `--yes` (complete record sent, read back, `verified`), without `--yes`
  under `--json` (exit 2, nothing sent), with `--dry-run` (nothing sent); `wan disable` and
  `wan enable` with `--yes` and with `--dry-run`; `balance enable` with `--yes` and with
  `--dry-run`.
- `audit` on a misconfigured fake router exits 3; `ping` and `trace` run start/continue per WAN.
- WAN names (the fake WANs' Host Names "Fiber" and "Cable"): the `name` column of `wan list` (left
  out when no WAN has a name) and `alias` in `--json`; a name accepted by `ping --via`,
  `detect show` and `audit --primary`, with its "cable -> WAN2 (Cable)" note, and cached between
  commands; a name two WANs share refused; a failed name read fails nothing; names in
  `balance show`, `logs show` and `watch history`.
- A wrong password exits 2 after exactly one login attempt; a second command reuses the cached login.

The CLI unit tests run `node src/cli.ts` from a temporary working directory with every `ER8411_*`
setting in the environment and the state and config directories pointed at temporary directories,
so they always test the working tree and can never reach a real router or read `./.env.local`.
The E2E tests use `resolveCli()`, as HARNESS.md requires.

### E2E test plan

The backend is the router itself; there are no output files to produce. Every E2E test sends only
`get` calls, dry runs, and router-side pings and one traceroute (diagnostics, which change no network setting;
`src/core/diag.ts`). Nothing sends `set`, `add`, `delete`, `connect` or `disconnect`: dry runs are
also run under `--json` without `--yes`, which refuses to send even if the dry-run check failed.

- **Settings.** No router settings found (no password) fails the suite with a message naming
  `.env.local.example`; it never skips (HARNESS.md, "No graceful degradation").
- **One login.** `session login` runs once; every later command reuses the cached token. If the
  router refuses the login, every later test fails at once without contacting the router, so a
  wrong password is sent exactly once (failed logins count toward the router's account lockout).
- **Core reads** (in process, sharing the cached login): `listWans`, `wanList`, `balanceState`,
  `routingTable` and `summarizeDefaultRoutes`, `detections`, `readFirmware` and `checkFirmware`,
  `readLog`, `runAudit`.
- **CLI subprocess** (`resolveCli("rcli")`, no `cwd` set): `--help`,
  `session status`, `info`, `wan list`, `wan active`, `balance show`, `detect show`,
  `routes table`, `logs show --limit 5`, `firmware show`, `firmware check`, `audit` (exit 0 or 3,
  findings shape), `watch --duration 6` (log written to a temporary file, deleted afterwards),
  `watch history --limit 5`, `api get balance balance_global`, `api list`, dry runs of `api set`,
  `balance enable`, `detect set`, `wan disable` and `ping`, then `ping 1.1.1.1 --count 2` (every
  WAN), `ping --via auto --count 1`, `ping --via <a WAN's alias> --dry-run` and
  `trace 1.1.1.1 --via wan1 --max-hops 5`.
- **Verified:** exit codes; the `{ok, data}` envelope; field types (IPv4 text or `null`, `up`/`down`
  or `null`, numbers, lists); consistency between commands (the WANs in `wan list` are the WANs in
  `detect show`; `wan active`'s preferred WANs hold default routes); dry runs report `sent: false`
  and the WAN link states are the same before and after.

### Realistic workflow scenarios

1. **Audit a misconfigured failover setup and preview the fixes.**
   Simulates: an administrator whose standby WAN carries traffic.
   Operations: `audit --json` on a fake router with load balancing off, WAN2 outside every Link
   Backup rule and Auto detection; then a dry run of the first fix command.
   Verified: exit 3; findings `load-balancing-off`, `wan-outside-link-backup`, `detection-auto`
   with fix commands; the fix's dry run sends nothing.
2. **Find which WAN carries traffic.**
   Operations: `wan active`, `routes table`, `wan list` (fake router and live router).
   Verified: the preferred WANs hold the lowest-metric default route; `wan list` marks the same
   WANs `default_route: true`.
3. **Ping through each WAN.**
   Operations: `ping` with no target, `ping <target> --via wan1`, `ping --via auto`, `trace`,
   `traceroute --via 2`, `--dry-run ping` (fake router); `ping 1.1.1.1 --count 2`, `ping --via
   auto` and `trace 1.1.1.1 --via wan1` on the live router.
   Verified: `start` then `continue` until `finish`, one WAN at a time; one result per WAN with the
   down ones listed as `down`; a random target from the list, a known target named; `auto` says
   which WAN carried the test or why it cannot tell; the human table rounds times and names the
   target; with no WAN up, exit 1 and nothing sent.
4. **Read-modify-write a setting with dry run.**
   Operations: `api set balance balance_global --field global_state=on` with `--dry-run`, then
   without `--yes` under `--json`, then with `--yes` (fake router only).
   Verified: the dry run and the refusal send nothing; the real send carries the complete record;
   the read-back reports `verified: true`.
5. **Rebuild WAN outage history from the log.**
   Operations: `watch history` on a fake log with link down, offline and online lines.
   Verified: events are oldest first; DHCP renewals are left out unless `--renewals`; the outage
   lasts from the first down to the next online, in seconds.
6. **Time a failover live.**
   Operations: `watch --interval 2 --duration 7` on the fake router while the test takes WAN1's
   link down.
   Verified: `link_down` and `default_route_moved` events, and a `failover` switch with its seconds.

## Part 2: Test results

Run on 2026-11-27 and 2026-11-28 (see the summary for which run is from which day) on Windows 11
with Node.js 24.19.0, against an ER8411 on the developer's LAN for the E2E runs. The output is
pasted unchanged except for one line: the installed command's path is shown as `<npm global bin>`.
No router value appears in it (the E2E tests print none).

### Summary statistics

| Run | Command | Tests | Passed | Failed | Skipped | Time |
| --- | --- | --- | --- | --- | --- | --- |
| Unit | `npm test` | 244 | 244 | 0 | 0 | 34.3 s |
| E2E, source fallback | `npm run test:e2e` | 27 | 27 | 0 | 0 | 66.7 s |
| E2E, installed command | `npm run build` (the command is `npm link`ed), then `npm run test:e2e` | 30 | 30 | 0 | 0 | 75.4 s |

The unit run and the installed-command E2E run are from 2026-11-28, after WAN names (aliases) were
added; the source-fallback E2E run is from 2026-11-27 and still shows the `diag` tests.

Pass rate: 100% (301 of 301 test runs). Tests per file:

| File | Tests |
| --- | --- |
| `audit.unit.test.ts` | 34 |
| `builders.unit.test.ts` | 14 |
| `catalog.unit.test.ts` | 5 |
| `changes.unit.test.ts` | 18 |
| `cli.unit.test.ts` | 43 |
| `client.unit.test.ts` | 16 |
| `config.unit.test.ts` | 13 |
| `diag.unit.test.ts` | 16 |
| `firmware.unit.test.ts` | 8 |
| `logs.unit.test.ts` | 9 |
| `output.unit.test.ts` | 12 |
| `ping-targets.unit.test.ts` | 4 |
| `session.unit.test.ts` | 9 |
| `wan.unit.test.ts` | 25 |
| `watch.unit.test.ts` | 18 |
| `router.e2e.test.ts` | 30 |

### Unit tests (`npm test -- --test-reporter=spec`)

```text
> tp-link-er8411-cli@0.1.0 test
> node --test "tests/**/*.unit.test.ts" --test-reporter=spec

▶ audit baseline
  ✔ a healthy failover setup gives only the standalone-failback note (5.602ms)
  ✔ missing data skips its rules: no detections, routes, firmware or policies (1.0144ms)
✔ audit baseline (8.4781ms)
▶ Link Backup rules
  ✔ load-balancing-off fires when a rule is on and load balancing is off (6.8869ms)
  ✔ load-balancing-off does not fire when every rule is off (0.7328ms)
  ✔ no-failover-rule fires with no rules, suggesting the primary and an up WAN; balance enable first when off (0.914ms)
  ✔ titles name WANs by alias; a finding carries its WAN's alias (3.1407ms)
  ✔ primary-not-in-link-backup fires when the primary is a rule's backup (0.7875ms)
  ✔ link-backup-rule-off fires for a rule that is off (0.4953ms)
  ✔ link-backup-timer-mode fires for a Timing rule, which does not fail over (0.5522ms)
  ✔ several-primaries fires when the primary shares its rule (0.5232ms)
  ✔ link-backup-mode is info for fault_one with one primary and a warning with several (0.4475ms)
✔ Link Backup rules (15.564ms)
▶ WAN state
  ✔ primary-down fires for a link that is down and for an offline verdict (0.5826ms)
  ✔ backup-wan-down fires when the backup is down; it offers Connect and an up spare WAN (0.4162ms)
  ✔ backup-wan-down without a spare suggests checking the cable; a static backup gets no Connect (0.3132ms)
  ✔ wan-outside-link-backup is a problem for an up WAN and a warning for a down one (0.3666ms)
  ✔ wan-outside-link-backup for a static WAN has no Disconnect and says so (0.2779ms)
  ✔ wan-gateway-private is info for a private or carrier-grade NAT gateway on an up WAN (0.4256ms)
✔ WAN state (2.7568ms)
▶ default routes
  ✔ equal-default-route-metrics is a warning with Link Backup in effect, a problem without (0.5019ms)
  ✔ primary-not-preferred-route fires when another WAN has the lower metric (0.2894ms)
  ✔ primary-not-preferred-route does not fire while the primary is down (0.255ms)
✔ default routes (1.2607ms)
▶ Online Detection
  ✔ detection-missing fires for a failover WAN with no entry (0.3312ms)
  ✔ always-online-primary is a problem; always-online-backup a warning (0.2818ms)
  ✔ detection-auto is a warning (0.2863ms)
  ✔ detection-no-target is a problem for manual mode with both targets off (0.2665ms)
  ✔ detection-single-target keeps the target set and fills the other (0.268ms)
  ✔ detection-target-local fires for the WAN's own gateway and for a private address (0.2855ms)
  ✔ public manual targets fire no detection rule (0.2355ms)
✔ Online Detection (2.3092ms)
▶ policy routes, firmware, incomplete reads
  ✔ policy-route-only-mode fires for an enabled Only rule, not for Priority or a disabled rule (0.528ms)
  ✔ firmware-missing-failover-fixes before 1.4.1; firmware-not-newest after it (0.9084ms)
  ✔ audit-incomplete lists the failed reads (0.3327ms)
  ✔ findings are sorted problem, warning, info; countFindings counts each (0.47ms)
✔ policy routes, firmware, incomplete reads (2.5033ms)
▶ primary choice and address scope
  ✔ resolvePrimary: --primary, else the first rule's first primary, else WAN1 (1.4674ms)
  ✔ --primary takes an alias and says what it resolved to (0.2239ms)
  ✔ addressScope: private, shared, public, unknown (0.225ms)
✔ primary choice and address scope (2.1892ms)
▶ net
  ✔ ipToInt and intToIp round-trip; bad addresses are undefined (2.0585ms)
  ✔ parseMask accepts 255.255.255.0, 24 or /24 and refuses non-contiguous masks (1.0662ms)
✔ net (4.6632ms)
▶ args
  ✔ parseParams takes a JSON object or array; parseRecordParam only an object (2.3184ms)
  ✔ parseFields keeps the current field's type and refuses unknown fields (0.8826ms)
  ✔ reads helpers: str, num, strList, formList (0.4293ms)
✔ args (4.0583ms)
▶ balance
  ✔ parseBackupMode and parseOnOff accept the aliases (0.6219ms)
  ✔ toBackupRule reads a rule; maxBackupRules and resolveSchedule (0.9818ms)
  ✔ buildBackupRule: one primary as a string, the default mode fault_all, no schedule outside timer (3.1246ms)
  ✔ buildBackupRule refuses a backup that is a primary, and a WAN already in another rule (1.0131ms)
✔ balance (23.4337ms)
▶ detect
  ✔ parseDetectMode and parseTarget (0.8006ms)
  ✔ buildDetection keeps unchanged fields, and refuses manual mode with no target (0.3157ms)
✔ detect (1.3979ms)
▶ routes
  ✔ buildStaticRoute stores the network address, escapes the note, and checks every field (0.9514ms)
  ✔ buildPolicyRoute resolves names, keeps IPGROUP_LAN out of destinations, and checks the mode (2.2284ms)
  ✔ resolveInterface takes a bare number as WAN<n>; findEntry takes a number or a name (0.4283ms)
✔ routes (3.8624ms)
▶ catalog
  ✔ loads the endpoint list, every module without an admin/ prefix (6.9893ms)
  ✔ findEndpoint accepts the module with or without admin/ (1.289ms)
  ✔ an unknown endpoint is undefined, also through tryFindEndpoint (0.8703ms)
  ✔ menuPath joins each menu path with > and several paths with ; (0.3792ms)
  ✔ the endpoints the curated commands use are catalogued with the methods they send (0.3351ms)
✔ catalog (12.4509ms)
▶ pure helpers
  ✔ diffRecords lists changed, added and removed keys (48.7189ms)
  ✔ sameValue: "WAN1" equals ["WAN1"]; numbers and strings compare as text; records as JSON (21.2777ms)
  ✔ entryKey uses the entry's key, else key-<position>; asList and isRecord (18.2893ms)
✔ pure helpers (90.5508ms)
▶ sendChange
  ✔ --dry-run sends nothing and reports the request with the token hidden (22.0645ms)
  ✔ --json without --yes is a usage error and sends nothing (15.7933ms)
  ✔ human mode with input that is not a terminal also needs --yes (18.737ms)
  ✔ with --yes it sends exactly once (56.8602ms)
✔ sendChange (114.6681ms)
▶ setRecord
  ✔ reads, merges, sends the complete record, reads it back, and reports verified (59.2959ms)
  ✔ a partial record is what the router refuses (error 15102); setRecord never sends one (40.7059ms)
  ✔ no change sends nothing (30.4364ms)
  ✔ --dry-run reads but sends nothing, and shows the diff (27.7933ms)
  ✔ a list answer is refused with the hint (23.8976ms)
  ✔ a read-back that does not show the change reports verified: false (24.698ms)
✔ setRecord (207.967ms)
▶ list entries
  ✔ editListEntry sends {index, old, new, key} with old limited to the store fields (26.0718ms)
  ✔ editListEntry on a missing position is a usage error (23.0391ms)
  ✔ addListEntry sends {index, old: add, new, key: add} and checks the list grew by one (29.5441ms)
  ✔ deleteListEntry sends {key, index, extraKey} and checks the list shrank by one (19.0597ms)
  ✔ add and delete under --dry-run read nothing and send nothing (8.5325ms)
✔ list entries (106.763ms)
▶ basics
  ✔ --help lists the command groups; --version prints the package version (739.5023ms)
  ✔ an unknown command exits 2 with a JSON usage error (263.0017ms)
  ✔ an unknown option exits 2 with a JSON usage error (238.1275ms)
  ✔ session status shows the settings without the password and does not contact the router (231.6417ms)
  ✔ session login logs in once; later commands reuse the cached token (940.3478ms)
  ✔ an expired cached token causes exactly one fresh login (481.0551ms)
  ✔ a wrong password exits 2 after exactly one login attempt, naming the lockout (236.3415ms)
  ✔ a router API error exits 1 with the error code (249.829ms)
  ✔ the REPL runs one command per line with one login, then quits (261.1346ms)
✔ basics (3644.846ms)
▶ reads
  ✔ wan list and wan active agree on which WAN carries traffic (713.9681ms)
  ✔ wan show resolves a label (266.0912ms)
  ✔ balance show, detect show, logs show, firmware check (939.8053ms)
  ✔ info lists a source the router lacks under unavailable instead of failing (248.626ms)
  ✔ api list and api show read the catalog without the router (456.7949ms)
✔ reads (2625.9871ms)
▶ WAN names (the Host Name of each DHCP WAN)
  ✔ wan list: a name column after the WAN id, and alias next to each WAN in --json (480.006ms)
  ✔ without any name the column is left out, and --json says alias null (486.8938ms)
  ✔ a name is accepted wherever a WAN is, says what it resolved to, and is cached between commands (2963.2518ms)
  ✔ a name two WANs share is refused, naming both (265.8338ms)
  ✔ a failed name read leaves the names out and the command works (253.2761ms)
  ✔ balance, logs and watch history show the names (1166.5899ms)
✔ WAN names (the Host Name of each DHCP WAN) (5616.6733ms)
▶ workflow: rebuild WAN outage history from the log
  ✔ watch history: events oldest first, renewals left out, the outage timed (266.9822ms)
  ✔ --renewals adds the DHCP renewal, --no-web drops the login, --since uses the router clock (491.8393ms)
✔ workflow: rebuild WAN outage history from the log (759.2677ms)
▶ workflow: read-modify-write a setting with dry run
  ✔ api set --dry-run sends nothing (254.1734ms)
  ✔ api set under --json without --yes exits 2 and sends nothing (258.669ms)
  ✔ api set --yes sends the complete record and verifies the read-back (267.2121ms)
  ✔ api set refuses an unknown field and lists the record's fields (259.0532ms)
  ✔ api call with a write method obeys --dry-run (238.9819ms)
✔ workflow: read-modify-write a setting with dry run (1278.735ms)
▶ writes that affect connectivity
  ✔ wan disable --dry-run sends nothing and the link stays up (261.3033ms)
  ✔ wan disable and wan enable with --yes press Disconnect and Connect and wait for the link (508.0605ms)
  ✔ wan disable without --yes under --json exits 2; a static WAN has no Disconnect (517.6711ms)
  ✔ balance enable --dry-run sends nothing; --yes sends the record and verifies it (710.3208ms)
  ✔ detect set edits the WAN's entry the way the web page does (261.041ms)
  ✔ balance backup add --dry-run validates the rule and sends nothing (498.5448ms)
✔ writes that affect connectivity (2757.7716ms)
▶ workflow: audit a misconfigured failover setup and preview the fixes
  ✔ a healthy setup exits 0 with only notes (279.78ms)
  ✔ load balancing off, a WAN outside every rule and Auto detection: exit 3 with fixes; the first fix's dry run sends nothing (553.0023ms)
✔ workflow: audit a misconfigured failover setup and preview the fixes (833.3017ms)
▶ workflow: ping and trace through each WAN
  ✔ ping with no target picks a known address and pings through every WAN, down ones listed (1292.1024ms)
  ✔ ping --via wan1 runs start and continue through WAN1 and names a known target (1263.4332ms)
  ✔ ping --via auto sends from the LAN and says which WAN the routing table chose (1260.6491ms)
  ✔ --dry-run starts nothing and lists one request per WAN that is up (254.8004ms)
  ✔ human ping output: one row per WAN, rounded times, the target named (1265.0913ms)
  ✔ trace parses the hops per WAN and reports whether the target was reached (3529.7347ms)
  ✔ with no WAN up, ping lists them all as down and exits 1 (262.4493ms)
✔ workflow: ping and trace through each WAN (9129.2099ms)
▶ workflow: time a failover live
  ✔ watch logs link_down and the default route moving, and times the failover (7255.3597ms)
✔ workflow: time a failover live (7255.671ms)
▶ login
  ✔ the RSA ciphertext decrypts to <password>_<uptime>, zero-filled to the modulus width (88.1072ms)
  ✔ a good login caches the token and cookie under url|username (28.6973ms)
  ✔ a wrong password throws LoginRefusedError after exactly one attempt and caches nothing (23.8882ms)
  ✔ no password: a usage error, and the router is never contacted (26.5971ms)
✔ login (169.152ms)
▶ calls
  ✔ several calls, and a second client sharing the cache, log in exactly once (35.3088ms)
  ✔ calls send the cookie and the login page as Referer; `admin/` and a leading slash are accepted (46.5675ms)
  ✔ an expired token (error_code 704) causes exactly one fresh login and one resend (66.6821ms)
  ✔ a cached token the router forgot (HTTP 500 Session ID is invalid) also re-logs in once (32.4666ms)
  ✔ a router that rejects every token fails after one re-login, never looping (41.6363ms)
  ✔ a refused re-login after a 704 stops at that one attempt (29.4147ms)
  ✔ a non-zero error_code throws RouterApiError with the endpoint (21.6233ms)
  ✔ HTTP 404 and a body that is not JSON throw TransportError (22.9127ms)
  ✔ an unreachable router is a TransportError naming the URL (20.4254ms)
✔ calls (318.4483ms)
▶ other client methods
  ✔ preview() hides the token and sends nothing (12.1516ms)
  ✔ publicInfo() reads the uptime without logging in (13.4871ms)
  ✔ logout() logs out once, empties the cache, and never logs in (31.9832ms)
✔ other client methods (58.1302ms)
▶ normalizeUrl
  ✔ a bare host means https; the port is kept; path and slash are dropped (1.6656ms)
  ✔ other schemes and garbage are usage errors (2.1657ms)
✔ normalizeUrl (7.7892ms)
▶ parseBool
  ✔ accepts true/false, 1/0, yes/no, on/off in any case (0.3903ms)
  ✔ anything else names the key in a usage error (0.2584ms)
✔ parseBool (0.9255ms)
▶ resolveSettings
  ✔ defaults when nothing is set (9.3875ms)
  ✔ order: flag > environment > --env-file > ./.env.local > config dir (6.4531ms)
  ✔ an empty value falls through to the next layer (2.5035ms)
  ✔ --env-file must exist; .env.local and the config file may be missing (2.5922ms)
  ✔ the verify-TLS flag and variable are read as booleans (2.8428ms)
  ✔ the timeout must be a positive number of seconds (2.7909ms)
✔ resolveSettings (27.326ms)
▶ describeSettings
  ✔ never contains the password (2.1617ms)
✔ describeSettings (2.5425ms)
▶ paths
  ✔ stateDir and configDir follow XDG_STATE_HOME and XDG_CONFIG_HOME (0.4729ms)
  ✔ without XDG variables, each platform's default ends in the app directory (0.3913ms)
✔ paths (1.1375ms)
▶ parsePing
  ✔ replies, a timeout, statistics and round-trip times (4.091ms)
  ✔ without a statistics line the summary is computed from the replies; other lines are messages (0.5747ms)
  ✔ empty output (0.3768ms)
✔ parsePing (7.554ms)
▶ parseTraceroute
  ✔ hops with names, bare addresses, timeouts, several hosts at one hop, flags, completion (2.1276ms)
  ✔ lines that are not hops are messages; no completion line (0.3119ms)
✔ parseTraceroute (2.8581ms)
▶ arguments
  ✔ validateTarget accepts addresses and names the router accepts (3.7524ms)
  ✔ checkRange: default, whole numbers inside the limits only (0.5841ms)
  ✔ wait times: 2 s per packet plus 20 s; 3 s per hop plus 20 s (0.2835ms)
  ✔ resolveInterface: wan1, WAN1, 1, the label or the alias; an unknown name lists the choices (0.9778ms)
✔ arguments (6.234ms)
▶ result status and the WAN a LAN-sent test went out of
  ✔ pingStatus: ok with no loss, loss with some, no reply with none (0.461ms)
  ✔ routeFor: longest prefix, then lowest metric; equal routes give no answer (1.359ms)
  ✔ wanFromFirstHop: the WAN whose gateway answered hop 1 (0.2922ms)
✔ result status and the WAN a LAN-sent test went out of (2.399ms)
▶ against the fake router
  ✔ listInterfaces gives WAN and LAN kinds with their up state and gateway (93.5372ms)
  ✔ ping() sends start, polls continue until finish, and parses the output (1049.5896ms)
  ✔ a test that does not finish in time is stopped (1020.0585ms)
  ✔ clientWithTimeout raises the per-request timeout only when needed (0.7964ms)
✔ against the fake router (2166.7246ms)
▶ versions
  ✔ parseFirmwareVersion reads version, build and rel; missing parts are null (2.6428ms)
  ✔ compareVersions is numeric per part; missing parts count as 0 (0.3446ms)
  ✔ the release table is in version order, and the first safe build is in it (0.3585ms)
✔ versions (4.9482ms)
▶ checkFirmware
  ✔ 1.2.1: before the first safe build, every later fix missing, upgrade straight to the newest (6.2472ms)
  ✔ 1.3.3: the next upgrade must go to 1.3.6 first (0.7244ms)
  ✔ 1.4.11: up to date, nothing missing, no path (0.3312ms)
  ✔ a version newer than the table counts as up to date (0.2855ms)
  ✔ readFirmware requires a firmware_version (0.6257ms)
✔ checkFirmware (9.7986ms)
▶ parseLevel
  ✔ accepts a level or its prefix in any case (1.0035ms)
  ✔ an unknown level lists the levels (0.6687ms)
✔ parseLevel (3.0555ms)
▶ readLog
  ✔ reads pages until the limit, and reports total and lines scanned (2.1242ms)
  ✔ stops at the end of the log (0.4063ms)
  ✔ filters by type (case-insensitive, - as _) and by level (that level and more severe) (0.76ms)
  ✔ match keeps only the lines it accepts (0.4322ms)
  ✔ since stops at the first older line, without reading further pages (0.4684ms)
  ✔ truncated when maxPages ends the scan before the limit and the end of the log (1.1477ms)
  ✔ a router without the log endpoint gives a clear not-available error (1.1502ms)
✔ readLog (7.2983ms)
▶ formatValue
  ✔ empty for null and undefined, text for scalars, JSON for the rest (2.2576ms)
✔ formatValue (3.7082ms)
▶ JSON envelope
  ✔ success is {ok: true, data}, one document (0.5618ms)
  ✔ failure is {ok: false, error: {type, message, ...details}} (0.4956ms)
  ✔ under --json, info, warning, success and progress print nothing (0.3472ms)
  ✔ human rendering: records become key-value blocks, lists of records become tables (1.0964ms)
✔ JSON envelope (2.9768ms)
▶ table row colours
  ✔ rowTones colours whole rows without changing the column widths (2.326ms)
  ✔ no colour codes when colour is off (NO_COLOR or not a terminal) (1.9181ms)
✔ table row colours (4.658ms)
▶ errors and exit codes
  ✔ each error class has its type and exit code (0.8691ms)
  ✔ toCliError wraps anything thrown as an internal error (0.4011ms)
  ✔ a missing endpoint (1014, HTTP 404 or 500) becomes a clear not-available error (1.1691ms)
✔ errors and exit codes (3.3903ms)
▶ splitLine
  ✔ splits like a POSIX shell: quotes, escapes, empty quoted words (0.5892ms)
  ✔ an unclosed quote is a usage error (1.2197ms)
✔ splitLine (2.1064ms)
▶ chooseTarget
  ✔ without a target, picks from the list with the given random source (3.0904ms)
  ✔ Math.random by default; every pick is on the list (0.5897ms)
  ✔ a given target is kept, and named when it is on the list (0.4018ms)
  ✔ describeTarget names known targets only (0.3112ms)
✔ chooseTarget (7.4546ms)
▶ SessionStore
  ✔ sessionKey joins URL and username (1.5982ms)
  ✔ set, get and delete by key; two keys do not overwrite each other (11.4977ms)
  ✔ delete on a missing cache creates nothing (0.8362ms)
  ✔ a write leaves no temporary or lock file behind (3.0728ms)
  ✔ the cache file is 0600 and its directory 0700 (POSIX); on Windows it stays writable by its owner (2.934ms)
  ✔ a corrupt or foreign cache reads as empty, and the next write repairs it (5.9617ms)
  ✔ a lock left by a process that no longer exists is taken over (94.8702ms)
  ✔ a lock older than 10 s is taken over (5.0296ms)
  ✔ a fresh lock held by a live process blocks, then fails naming the lock file (5023.0597ms)
✔ SessionStore (5152.5321ms)
▶ resolveWan
  ✔ "wan1", "WAN1", "1" and the label in any case and spacing all mean WAN1 (1.8059ms)
  ✔ an unknown name is a usage error listing the WANs by their names (0.9398ms)
  ✔ an alias resolves in any case and spacing, and says what it resolved to; a name or number does not (1.2456ms)
  ✔ names, numbers and labels win over an alias that looks like one (0.2066ms)
  ✔ an alias two WANs share is refused, naming both (0.4295ms)
  ✔ resolveWans splits commas and drops repeats, aliases included; labelOf maps names to labels (0.3723ms)
✔ resolveWan (6.858ms)
▶ naming WANs in output
  ✔ wanText: the alias when there is one, else the label when it differs, else the name (0.3774ms)
  ✔ annotateWans adds the alias after each label or name, longest label first, once (1.298ms)
✔ naming WANs in output (2.0214ms)
▶ summarizeDefaultRoutes
  ✔ no default route (0.5679ms)
  ✔ one WAN holds the lowest metric (0.3907ms)
  ✔ equal lowest metrics (0.2115ms)
  ✔ a default route without a metric counts as the highest; only missing metrics give lowest null (0.235ms)
  ✔ isDefaultRoute needs both 0.0.0.0 destination and mask; connectWaitSeconds per type (0.1884ms)
✔ summarizeDefaultRoutes (1.9978ms)
▶ WAN reads against the fake router
  ✔ listWans reads WAN Mode: names, ids, labels, and the Host Name of each DHCP WAN as its alias (103.164ms)
  ✔ a WAN that is not DHCP, or has an empty Host Name, has no alias (35.3396ms)
  ✔ listWans falls back to the WAN<n> interfaces of status2 when WAN Mode does not answer (26.8998ms)
  ✔ wanList joins link, address, default route and detection per WAN (30.3212ms)
  ✔ an endpoint that fails is listed under unavailable, not fatal (32.2691ms)
  ✔ wanDetail adds the WAN's settings and its live status (27.7558ms)
  ✔ the routing table carries each WAN's alias, null for other interfaces (18.7215ms)
✔ WAN reads against the fake router (283.0261ms)
▶ the alias cache
  ✔ a fresh cache answers without reading the router; it is kept per router URL (30.3482ms)
  ✔ a stale entry is read again, and the new name kept (23.3021ms)
  ✔ reading a WAN's settings (wan show) refreshes its entry (27.4974ms)
  ✔ a failed read gives no alias, is not cached, and never fails the command (30.4742ms)
  ✔ an unreadable cache file is ignored and rewritten (24.2416ms)
✔ the alias cache (140.3373ms)
▶ snapshots
  ✔ snapshotFrom reads link, verdict and the lowest-metric default route (5.0655ms)
  ✔ diffSnapshots: link and verdict changes, and the default route moving (0.7217ms)
  ✔ events name each WAN by its alias and carry the alias next to each WAN id (0.6453ms)
  ✔ a value the router did not report (null) is not a change; no change, no event (0.2962ms)
  ✔ startEvent describes the first poll (8.2858ms)
✔ snapshots (19.2532ms)
▶ switch timing
  ✔ failover runs from the primary going down to the route leaving it; failback from its return to the route coming back (0.6344ms)
  ✔ a route that never moved leaves seconds null; another WAN's events are ignored (0.281ms)
  ✔ summarizeWatch counts changes by type, leaving out start and stop (0.7332ms)
  ✔ parseSeconds enforces the minimum (2.222ms)
✔ switch timing (4.5915ms)
▶ log lines
  ✔ wanFromLabel: the label, the name, or the label's trailing number (1.5884ms)
  ✔ DHCP: obtained (with address and gateway), released, renewed, lease expired, discover timeout, failed (5.1714ms)
  ✔ link up/down and online/offline (the router's ONLINE_DECTION spelling) (0.406ms)
  ✔ web logins and logouts carry the client address; other web lines are web_other (0.3631ms)
  ✔ an unknown line naming a WAN label is wan_other; DHCP server lines and unrelated lines are null (0.3759ms)
✔ log lines (8.7901ms)
▶ outages and router time
  ✔ an outage runs from the first down or offline to the next online (1.3964ms)
  ✔ routerTimeMs and formatRouterTime round-trip; bad text is NaN (0.3343ms)
  ✔ routerClockText turns {date: MM/DD/YYYY, time} into log time text (0.4311ms)
  ✔ parseSince: date, date and time, clock time (today on the router), durations (1.534ms)
✔ outages and router time (4.0066ms)
ℹ tests 244
ℹ suites 59
ℹ pass 244
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 34297.4145
```

### E2E tests, source fallback (`npm run test:e2e -- --test-reporter=spec`)

```text
> cli-anything-er8411@0.1.0 test:e2e
> node --test --test-concurrency=1 "tests/**/*.e2e.test.ts" --test-reporter=spec

[resolveCli] Falling back to: node src/cli.ts
▶ core reads against the live router (in process, cached login)
  ✔ listWans: WAN names, ids and labels (278.2738ms)
  ✔ wanList: each WAN's link, address, default route and detection have the documented types (1991.8097ms)
  ✔ balanceState: load balancing and Link Backup rules (1070.2683ms)
  ✔ routingTable and summarizeDefaultRoutes: the preferred WANs hold default routes (314.8691ms)
  ✔ detections: one entry per WAN the router lists (2295.9985ms)
  ✔ readFirmware and checkFirmware (248.4818ms)
  ✔ readLog: the newest five lines (3365.2197ms)
  ✔ runAudit: findings have the documented shape and the counts add up (5361.674ms)
✔ core reads against the live router (in process, cached login) (15410.5366ms)
▶ TestCLISubprocess: the CLI against the live router
  ✔ --help (213.321ms)
  ✔ an unknown command exits 2 without contacting the router (215.6906ms)
  ✔ session status: the login is cached and the password is never shown (217.9083ms)
  ✔ info: model, firmware and the unavailable list (1405.1884ms)
  ✔ wan list and detect show name the same WANs; wan active's preferred WANs have default routes (5296.3725ms)
  ✔ balance show (1202.8992ms)
  ✔ routes table (637.9591ms)
  ✔ logs show --limit 5 (2728.0247ms)
  ✔ firmware show and firmware check (930.2607ms)
  ✔ audit: exit 0 or 3, consistent with the problem count (6575.1202ms)
  ✔ watch --duration 6: start and stop events, written to the JSON Lines log (7750.2262ms)
  ✔ watch history --limit 5 (3953.8844ms)
  ✔ api get balance balance_global and api list (762.0615ms)
✔ TestCLISubprocess: the CLI against the live router (31890.6378ms)
▶ dry runs against the live router (nothing is sent)
  ✔ api set --dry-run of the opposite load-balancing state; the router keeps its value (1443.7823ms)
  ✔ balance enable --dry-run (464.3021ms)
  ✔ detect set --dry-run on the first WAN (5842.4708ms)
  ✔ wan disable --dry-run: nothing sent, every WAN's link unchanged (7652.167ms)
  ✔ diag ping --dry-run starts nothing (823.4941ms)
✔ dry runs against the live router (nothing is sent) (16226.9251ms)
▶ one diagnostic run on the live router
  ✔ diag ping 1.1.1.1 --count 2 (2965.8324ms)
✔ one diagnostic run on the live router (2966.1103ms)
ℹ tests 27
ℹ suites 4
ℹ pass 27
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 66724.7872
```

### E2E tests, installed command (`npm run test:e2e -- --test-reporter=spec`, with `rcli` linked)

```text
> tp-link-er8411-cli@0.1.0 test:e2e
> node --test --test-concurrency=1 "tests/**/*.e2e.test.ts" --test-reporter=spec

[resolveCli] Using installed command: <npm global bin>/rcli.cmd
▶ core reads against the live router (in process, cached login)
  ✔ listWans: WAN names, ids, labels and aliases (398.3016ms)
  ✔ wanList: each WAN's link, address, default route and detection have the documented types (1916.8346ms)
  ✔ balanceState: load balancing and Link Backup rules (1023.8795ms)
  ✔ routingTable and summarizeDefaultRoutes: the preferred WANs hold default routes (445.7103ms)
  ✔ detections: one entry per WAN the router lists (2505.6128ms)
  ✔ readFirmware and checkFirmware (235.1487ms)
  ✔ readLog: the newest five lines (2921.4432ms)
  ✔ runAudit: findings have the documented shape and the counts add up (5510.881ms)
✔ core reads against the live router (in process, cached login) (15445.5432ms)
▶ TestCLISubprocess: the CLI against the live router
  ✔ --help (181.9951ms)
  ✔ an unknown command exits 2 without contacting the router (179.4343ms)
  ✔ session status: the login is cached and the password is never shown (177.6754ms)
  ✔ info: model, firmware and the unavailable list (1262.6504ms)
  ✔ wan list and detect show name the same WANs; wan active's preferred WANs have default routes (5328.32ms)
  ✔ balance show (1231.6532ms)
  ✔ routes table (500.3057ms)
  ✔ logs show --limit 5 (3168.3534ms)
  ✔ firmware show and firmware check (922.1672ms)
  ✔ audit: exit 0 or 3, consistent with the problem count (6199.4629ms)
  ✔ watch --duration 6: start and stop events, written to the JSON Lines log (8022.8666ms)
  ✔ watch history --limit 5 (3372.6328ms)
  ✔ api get balance balance_global and api list (658.9071ms)
✔ TestCLISubprocess: the CLI against the live router (31208.0443ms)
▶ dry runs against the live router (nothing is sent)
  ✔ api set --dry-run of the opposite load-balancing state; the router keeps its value (1319.5963ms)
  ✔ balance enable --dry-run (415.9562ms)
  ✔ detect set --dry-run on the first WAN (6025.5782ms)
  ✔ wan disable --dry-run: nothing sent, every WAN's link unchanged (7185.8913ms)
  ✔ ping --dry-run starts nothing and lists one request per WAN that is up (895.5418ms)
✔ dry runs against the live router (nothing is sent) (15843.2726ms)
▶ diagnostic runs on the live router
  ✔ ping 1.1.1.1 --count 2: one row per WAN (2708.0247ms)
  ✔ ping --via auto --count 1 sends from the LAN and says how it found the WAN (3184.2276ms)
  ✔ ping --via <alias> --dry-run resolves a WAN's alias to that WAN (986.5599ms)
  ✔ trace 1.1.1.1 --via wan1 --max-hops 5 (5790.2794ms)
✔ diagnostic runs on the live router (12669.7082ms)
ℹ tests 30
ℹ suites 4
ℹ pass 30
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 75397.5041
```

### Coverage notes and gaps

- **Writes on the real router are not tested.** By design the E2E tests send only reads, dry runs
  and one ping. Every write path (`api set/add/delete/call`, `wan enable/disable`, `balance`,
  `detect set`, `routes static/policy add/delete`, `balance backup add/edit/delete`) is tested
  against the fake router only, whose request handling follows ER8411.md and the firmware pages,
  not captured router traffic.
- **HTTPS is not exercised by the unit tests.** The fake router speaks plain HTTP on 127.0.0.1
  (`ER8411_URL=http://...`); TLS, `--insecure` and the certificate-error hint are covered only by
  the E2E runs against the router's self-signed certificate.
- **Firmware 1.2.1 quirks are not simulated:** the traceroute `start` answer that is two JSON
  documents run together, and the HTTP 500 answers of endpoints that need `wan_id`.
- **Not covered by any test:** `routes static add/delete` and `routes policy add/delete` as
  subprocesses (their builders are unit-tested), `balance set-members`, `balance backup edit` and
  `delete` as subprocesses, `logs settings`, `api probe`, `session logout` as a subprocess, the
  human-readable (non-`--json`) rendering of most commands, an interactive confirmation prompt
  (tests have no terminal), and the REPL's banner, history file and Ctrl+C handling.
- **Catalog gap found by the tests (fixed):** `diagnostic.html` sends `start`, `continue` and `stop`
  through a variable (`{method: opt}`), which the page scan cannot trace. `scripts/build-catalog.ts`
  now adds them from its `VARIABLE_METHODS` table. Other methods passed through variables may still
  be missing from the catalog.
- **Platform-specific checks:** the session cache's 0600/0700 modes are asserted on Linux and macOS;
  on Windows the test checks only that the file is writable by its owner, since Windows has no
  POSIX modes. These runs were on Windows only.
- **Not run (HARNESS.md items 6 and 7):** a round trip through the web interface, and an agent
  completing a task with only the CLI.
