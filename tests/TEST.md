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
| `tests/wan.unit.test.ts` | WAN name parsing, default-route summary, WAN list against the fake router | 12 |
| `tests/audit.unit.test.ts` | every audit rule firing and not firing, primary choice, ordering | 34 |
| `tests/logs.unit.test.ts` | log levels, paging, filters, `since` | 8 |
| `tests/watch.unit.test.ts` | snapshot diffing, switch timing, log-line parsing, outages, `--since` | 24 |
| `tests/firmware.unit.test.ts` | version parsing and comparison, release-table check | 9 |
| `tests/diag.unit.test.ts` | ping and traceroute output parsing, limits, interface choice, status words, which WAN a LAN-sent test used, a ping run | 16 |
| `tests/ping-targets.unit.test.ts` | the default target: random pick from the list, injectable random source, naming a given target | 4 |
| `tests/builders.unit.test.ts` | argument parsers and request builders (net, args, balance, detect, routes) | 18 |
| `tests/output.unit.test.ts` | formatting, JSON envelope, table row colours, error types and exit codes, REPL line splitting | 12 |
| `tests/cli.unit.test.ts` | the CLI as a subprocess against the fake router: reads, writes, dry runs, exit codes | 37 |
| `tests/router.e2e.test.ts` | the live router: core reads and the CLI as a subprocess, read-only plus dry runs, router-side ping and traceroute | 29 |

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
- `resolveWan`: "wan1", "WAN1", "1", the label in any case and spacing; an unknown name lists the
  WANs. `resolveWans` splits commas and drops repeats. `labelOf`.
- `summarizeDefaultRoutes`: no default route, one preferred WAN, equal metrics, a missing metric.
- `listWans`, `wanList`, `wanDetail` against the fake router, including the `status2` fallback.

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
  WAN), `ping --via auto --count 1` and `trace 1.1.1.1 --via wan1 --max-hops 5`.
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
| Unit | `npm test` | 223 | 223 | 0 | 0 | 27.9 s |
| E2E, source fallback | `npm run test:e2e` | 27 | 27 | 0 | 0 | 66.7 s |
| E2E, installed command | `npm run build` (the command is `npm link`ed), then `npm run test:e2e` | 29 | 29 | 0 | 0 | 74.3 s |

The unit run and the installed-command E2E run are from 2026-11-28, after `diag` became `ping` and
`trace`; the source-fallback E2E run is from 2026-11-27 and still shows the `diag` tests.

Pass rate: 100% (279 of 279 test runs). Tests per file:

| File | Tests |
| --- | --- |
| `audit.unit.test.ts` | 32 |
| `builders.unit.test.ts` | 14 |
| `catalog.unit.test.ts` | 5 |
| `changes.unit.test.ts` | 18 |
| `cli.unit.test.ts` | 37 |
| `client.unit.test.ts` | 16 |
| `config.unit.test.ts` | 13 |
| `diag.unit.test.ts` | 16 |
| `firmware.unit.test.ts` | 8 |
| `logs.unit.test.ts` | 9 |
| `output.unit.test.ts` | 12 |
| `ping-targets.unit.test.ts` | 4 |
| `session.unit.test.ts` | 9 |
| `wan.unit.test.ts` | 13 |
| `watch.unit.test.ts` | 17 |
| `router.e2e.test.ts` | 29 |

### Unit tests (`npm test -- --test-reporter=spec`)

```text
> tp-link-er8411-cli@0.1.0 test
> node --test "tests/**/*.unit.test.ts" --test-reporter=spec

▶ audit baseline
  ✔ a healthy failover setup gives only the standalone-failback note (4.9332ms)
  ✔ missing data skips its rules: no detections, routes, firmware or policies (0.7148ms)
✔ audit baseline (7.1719ms)
▶ Link Backup rules
  ✔ load-balancing-off fires when a rule is on and load balancing is off (1.0466ms)
  ✔ load-balancing-off does not fire when every rule is off (6.8043ms)
  ✔ no-failover-rule fires with no rules, suggesting the primary and an up WAN; balance enable first when off (0.9261ms)
  ✔ primary-not-in-link-backup fires when the primary is a rule's backup (2.1415ms)
  ✔ link-backup-rule-off fires for a rule that is off (0.6624ms)
  ✔ link-backup-timer-mode fires for a Timing rule, which does not fail over (0.597ms)
  ✔ several-primaries fires when the primary shares its rule (0.7084ms)
  ✔ link-backup-mode is info for fault_one with one primary and a warning with several (0.7945ms)
✔ Link Backup rules (14.6226ms)
▶ WAN state
  ✔ primary-down fires for a link that is down and for an offline verdict (0.6755ms)
  ✔ backup-wan-down fires when the backup is down; it offers Connect and an up spare WAN (0.4934ms)
  ✔ backup-wan-down without a spare suggests checking the cable; a static backup gets no Connect (0.319ms)
  ✔ wan-outside-link-backup is a problem for an up WAN and a warning for a down one (0.3958ms)
  ✔ wan-outside-link-backup for a static WAN has no Disconnect and says so (0.3141ms)
  ✔ wan-gateway-private is info for a private or carrier-grade NAT gateway on an up WAN (0.4476ms)
✔ WAN state (3.0578ms)
▶ default routes
  ✔ equal-default-route-metrics is a warning with Link Backup in effect, a problem without (0.5248ms)
  ✔ primary-not-preferred-route fires when another WAN has the lower metric (0.2751ms)
  ✔ primary-not-preferred-route does not fire while the primary is down (0.2793ms)
✔ default routes (1.2717ms)
▶ Online Detection
  ✔ detection-missing fires for a failover WAN with no entry (0.365ms)
  ✔ always-online-primary is a problem; always-online-backup a warning (0.3025ms)
  ✔ detection-auto is a warning (0.2446ms)
  ✔ detection-no-target is a problem for manual mode with both targets off (0.2885ms)
  ✔ detection-single-target keeps the target set and fills the other (0.255ms)
  ✔ detection-target-local fires for the WAN's own gateway and for a private address (0.2907ms)
  ✔ public manual targets fire no detection rule (0.2648ms)
✔ Online Detection (2.4017ms)
▶ policy routes, firmware, incomplete reads
  ✔ policy-route-only-mode fires for an enabled Only rule, not for Priority or a disabled rule (0.6288ms)
  ✔ firmware-missing-failover-fixes before 1.4.1; firmware-not-newest after it (1.0216ms)
  ✔ audit-incomplete lists the failed reads (0.4132ms)
  ✔ findings are sorted problem, warning, info; countFindings counts each (0.4923ms)
✔ policy routes, firmware, incomplete reads (2.8626ms)
▶ primary choice and address scope
  ✔ resolvePrimary: --primary, else the first rule's first primary, else WAN1 (1.0993ms)
  ✔ addressScope: private, shared, public, unknown (0.2602ms)
✔ primary choice and address scope (1.5396ms)
▶ net
  ✔ ipToInt and intToIp round-trip; bad addresses are undefined (2.0427ms)
  ✔ parseMask accepts 255.255.255.0, 24 or /24 and refuses non-contiguous masks (0.6858ms)
✔ net (4.3552ms)
▶ args
  ✔ parseParams takes a JSON object or array; parseRecordParam only an object (1.5829ms)
  ✔ parseFields keeps the current field's type and refuses unknown fields (0.8073ms)
  ✔ reads helpers: str, num, strList, formList (0.4694ms)
✔ args (3.25ms)
▶ balance
  ✔ parseBackupMode and parseOnOff accept the aliases (1.9901ms)
  ✔ toBackupRule reads a rule; maxBackupRules and resolveSchedule (0.6601ms)
  ✔ buildBackupRule: one primary as a string, the default mode fault_all, no schedule outside timer (0.7988ms)
  ✔ buildBackupRule refuses a backup that is a primary, and a WAN already in another rule (0.9568ms)
✔ balance (5.1485ms)
▶ detect
  ✔ parseDetectMode and parseTarget (14.1773ms)
  ✔ buildDetection keeps unchanged fields, and refuses manual mode with no target (0.5502ms)
✔ detect (15.0483ms)
▶ routes
  ✔ buildStaticRoute stores the network address, escapes the note, and checks every field (1.1311ms)
  ✔ buildPolicyRoute resolves names, keeps IPGROUP_LAN out of destinations, and checks the mode (0.7873ms)
  ✔ resolveInterface takes a bare number as WAN<n>; findEntry takes a number or a name (0.3457ms)
✔ routes (2.5155ms)
▶ catalog
  ✔ loads the endpoint list, every module without an admin/ prefix (5.6926ms)
  ✔ findEndpoint accepts the module with or without admin/ (1.6177ms)
  ✔ an unknown endpoint is undefined, also through tryFindEndpoint (0.4518ms)
  ✔ menuPath joins each menu path with > and several paths with ; (0.2893ms)
  ✔ the endpoints the curated commands use are catalogued with the methods they send (0.2846ms)
✔ catalog (10.31ms)
▶ pure helpers
  ✔ diffRecords lists changed, added and removed keys (46.4709ms)
  ✔ sameValue: "WAN1" equals ["WAN1"]; numbers and strings compare as text; records as JSON (12.4556ms)
  ✔ entryKey uses the entry's key, else key-<position>; asList and isRecord (14.2321ms)
✔ pure helpers (75.441ms)
▶ sendChange
  ✔ --dry-run sends nothing and reports the request with the token hidden (14.5121ms)
  ✔ --json without --yes is a usage error and sends nothing (19.5465ms)
  ✔ human mode with input that is not a terminal also needs --yes (16.8914ms)
  ✔ with --yes it sends exactly once (49.157ms)
✔ sendChange (101.0317ms)
▶ setRecord
  ✔ reads, merges, sends the complete record, reads it back, and reports verified (32.3112ms)
  ✔ a partial record is what the router refuses (error 15102); setRecord never sends one (26.2849ms)
  ✔ no change sends nothing (26.1324ms)
  ✔ --dry-run reads but sends nothing, and shows the diff (23.9ms)
  ✔ a list answer is refused with the hint (17.8444ms)
  ✔ a read-back that does not show the change reports verified: false (18.5503ms)
✔ setRecord (145.7362ms)
▶ list entries
  ✔ editListEntry sends {index, old, new, key} with old limited to the store fields (22.39ms)
  ✔ editListEntry on a missing position is a usage error (16.5765ms)
  ✔ addListEntry sends {index, old: add, new, key: add} and checks the list grew by one (21.8454ms)
  ✔ deleteListEntry sends {key, index, extraKey} and checks the list shrank by one (19.9066ms)
  ✔ add and delete under --dry-run read nothing and send nothing (8.9003ms)
✔ list entries (90.0143ms)
▶ basics
  ✔ --help lists the command groups; --version prints the package version (580.588ms)
  ✔ an unknown command exits 2 with a JSON usage error (219.4273ms)
  ✔ an unknown option exits 2 with a JSON usage error (219.4138ms)
  ✔ session status shows the settings without the password and does not contact the router (223.5282ms)
  ✔ session login logs in once; later commands reuse the cached token (911.3551ms)
  ✔ an expired cached token causes exactly one fresh login (482.8087ms)
  ✔ a wrong password exits 2 after exactly one login attempt, naming the lockout (239.0748ms)
  ✔ a router API error exits 1 with the error code (242.2328ms)
  ✔ the REPL runs one command per line with one login, then quits (260.5946ms)
✔ basics (3381.9062ms)
▶ reads
  ✔ wan list and wan active agree on which WAN carries traffic (684.9759ms)
  ✔ wan show resolves a label (243.7147ms)
  ✔ balance show, detect show, logs show, firmware check (899.0133ms)
  ✔ info lists a source the router lacks under unavailable instead of failing (244.7227ms)
  ✔ api list and api show read the catalog without the router (461.1265ms)
✔ reads (2534.316ms)
▶ workflow: rebuild WAN outage history from the log
  ✔ watch history: events oldest first, renewals left out, the outage timed (265.1882ms)
  ✔ --renewals adds the DHCP renewal, --no-web drops the login, --since uses the router clock (490.2648ms)
✔ workflow: rebuild WAN outage history from the log (755.7904ms)
▶ workflow: read-modify-write a setting with dry run
  ✔ api set --dry-run sends nothing (248.3135ms)
  ✔ api set under --json without --yes exits 2 and sends nothing (249.9514ms)
  ✔ api set --yes sends the complete record and verifies the read-back (261.427ms)
  ✔ api set refuses an unknown field and lists the record's fields (248.8679ms)
  ✔ api call with a write method obeys --dry-run (238.3155ms)
✔ workflow: read-modify-write a setting with dry run (1247.5068ms)
▶ writes that affect connectivity
  ✔ wan disable --dry-run sends nothing and the link stays up (284.7915ms)
  ✔ wan disable and wan enable with --yes press Disconnect and Connect and wait for the link (516.6541ms)
  ✔ wan disable without --yes under --json exits 2; a static WAN has no Disconnect (482.9171ms)
  ✔ balance enable --dry-run sends nothing; --yes sends the record and verifies it (686.3846ms)
  ✔ detect set edits the WAN's entry the way the web page does (253.1252ms)
  ✔ balance backup add --dry-run validates the rule and sends nothing (478.2923ms)
✔ writes that affect connectivity (2702.9053ms)
▶ workflow: audit a misconfigured failover setup and preview the fixes
  ✔ a healthy setup exits 0 with only notes (250.1638ms)
  ✔ load balancing off, a WAN outside every rule and Auto detection: exit 3 with fixes; the first fix's dry run sends nothing (481.2596ms)
✔ workflow: audit a misconfigured failover setup and preview the fixes (731.7719ms)
▶ workflow: ping and trace through each WAN
  ✔ ping with no target picks a known address and pings through every WAN, down ones listed (1245.3342ms)
  ✔ ping --via wan1 runs start and continue through WAN1 and names a known target (1250.41ms)
  ✔ ping --via auto sends from the LAN and says which WAN the routing table chose (1252.4089ms)
  ✔ --dry-run starts nothing and lists one request per WAN that is up (240.4199ms)
  ✔ human ping output: one row per WAN, rounded times, the target named (1247.5327ms)
  ✔ trace parses the hops per WAN and reports whether the target was reached (3472.1977ms)
  ✔ with no WAN up, ping lists them all as down and exits 1 (239.3375ms)
✔ workflow: ping and trace through each WAN (8948.3967ms)
▶ workflow: time a failover live
  ✔ watch logs link_down and the default route moving, and times the failover (7253.4411ms)
✔ workflow: time a failover live (7253.7373ms)
▶ login
  ✔ the RSA ciphertext decrypts to <password>_<uptime>, zero-filled to the modulus width (77.6006ms)
  ✔ a good login caches the token and cookie under url|username (25.4253ms)
  ✔ a wrong password throws LoginRefusedError after exactly one attempt and caches nothing (36.8303ms)
  ✔ no password: a usage error, and the router is never contacted (19.5715ms)
✔ login (161.2314ms)
▶ calls
  ✔ several calls, and a second client sharing the cache, log in exactly once (29.7004ms)
  ✔ calls send the cookie and the login page as Referer; `admin/` and a leading slash are accepted (27.8468ms)
  ✔ an expired token (error_code 704) causes exactly one fresh login and one resend (39.5391ms)
  ✔ a cached token the router forgot (HTTP 500 Session ID is invalid) also re-logs in once (33.2646ms)
  ✔ a router that rejects every token fails after one re-login, never looping (32.6838ms)
  ✔ a refused re-login after a 704 stops at that one attempt (28.3082ms)
  ✔ a non-zero error_code throws RouterApiError with the endpoint (17.1833ms)
  ✔ HTTP 404 and a body that is not JSON throw TransportError (16.5732ms)
  ✔ an unreachable router is a TransportError naming the URL (19.9988ms)
✔ calls (246.3344ms)
▶ other client methods
  ✔ preview() hides the token and sends nothing (9.0144ms)
  ✔ publicInfo() reads the uptime without logging in (13.2653ms)
  ✔ logout() logs out once, empties the cache, and never logs in (20.6454ms)
✔ other client methods (43.3133ms)
▶ normalizeUrl
  ✔ a bare host means https; the port is kept; path and slash are dropped (1.3937ms)
  ✔ other schemes and garbage are usage errors (0.9629ms)
✔ normalizeUrl (3.9311ms)
▶ parseBool
  ✔ accepts true/false, 1/0, yes/no, on/off in any case (0.3428ms)
  ✔ anything else names the key in a usage error (0.2053ms)
✔ parseBool (0.9133ms)
▶ resolveSettings
  ✔ defaults when nothing is set (4.8618ms)
  ✔ order: flag > environment > --env-file > ./.env.local > config dir (8.8351ms)
  ✔ an empty value falls through to the next layer (2.285ms)
  ✔ --env-file must exist; .env.local and the config file may be missing (2.0193ms)
  ✔ the verify-TLS flag and variable are read as booleans (2.0562ms)
  ✔ the timeout must be a positive number of seconds (2.0383ms)
✔ resolveSettings (22.893ms)
▶ describeSettings
  ✔ never contains the password (3.2669ms)
✔ describeSettings (3.5533ms)
▶ paths
  ✔ stateDir and configDir follow XDG_STATE_HOME and XDG_CONFIG_HOME (0.4603ms)
  ✔ without XDG variables, each platform's default ends in the app directory (0.2447ms)
✔ paths (0.9382ms)
▶ parsePing
  ✔ replies, a timeout, statistics and round-trip times (2.8178ms)
  ✔ without a statistics line the summary is computed from the replies; other lines are messages (0.5027ms)
  ✔ empty output (0.2755ms)
✔ parsePing (5.1465ms)
▶ parseTraceroute
  ✔ hops with names, bare addresses, timeouts, several hosts at one hop, flags, completion (1.3738ms)
  ✔ lines that are not hops are messages; no completion line (0.2616ms)
✔ parseTraceroute (1.94ms)
▶ arguments
  ✔ validateTarget accepts addresses and names the router accepts (1.0434ms)
  ✔ checkRange: default, whole numbers inside the limits only (0.4429ms)
  ✔ wait times: 2 s per packet plus 20 s; 3 s per hop plus 20 s (0.328ms)
  ✔ resolveInterface: wan1, WAN1, 1 or the label; an unknown name lists the choices (0.6491ms)
✔ arguments (2.979ms)
▶ result status and the WAN a LAN-sent test went out of
  ✔ pingStatus: ok with no loss, loss with some, no reply with none (0.2899ms)
  ✔ routeFor: longest prefix, then lowest metric; equal routes give no answer (1.1187ms)
  ✔ wanFromFirstHop: the WAN whose gateway answered hop 1 (0.3277ms)
✔ result status and the WAN a LAN-sent test went out of (3.5263ms)
▶ against the fake router
  ✔ listInterfaces gives WAN and LAN kinds with their up state and gateway (73.1869ms)
  ✔ ping() sends start, polls continue until finish, and parses the output (1032.3637ms)
  ✔ a test that does not finish in time is stopped (1020.4321ms)
  ✔ clientWithTimeout raises the per-request timeout only when needed (0.8433ms)
✔ against the fake router (2129.6229ms)
▶ versions
  ✔ parseFirmwareVersion reads version, build and rel; missing parts are null (2.7307ms)
  ✔ compareVersions is numeric per part; missing parts count as 0 (0.3738ms)
  ✔ the release table is in version order, and the first safe build is in it (0.3766ms)
✔ versions (5.2514ms)
▶ checkFirmware
  ✔ 1.2.1: before the first safe build, every later fix missing, upgrade straight to the newest (2.4647ms)
  ✔ 1.3.3: the next upgrade must go to 1.3.6 first (0.5667ms)
  ✔ 1.4.11: up to date, nothing missing, no path (0.2876ms)
  ✔ a version newer than the table counts as up to date (0.2801ms)
  ✔ readFirmware requires a firmware_version (0.5501ms)
✔ checkFirmware (4.701ms)
▶ parseLevel
  ✔ accepts a level or its prefix in any case (1.2429ms)
  ✔ an unknown level lists the levels (0.9598ms)
✔ parseLevel (4.0644ms)
▶ readLog
  ✔ reads pages until the limit, and reports total and lines scanned (2.6311ms)
  ✔ stops at the end of the log (0.4447ms)
  ✔ filters by type (case-insensitive, - as _) and by level (that level and more severe) (1.082ms)
  ✔ match keeps only the lines it accepts (0.4852ms)
  ✔ since stops at the first older line, without reading further pages (0.4888ms)
  ✔ truncated when maxPages ends the scan before the limit and the end of the log (1.163ms)
  ✔ a router without the log endpoint gives a clear not-available error (1.6164ms)
✔ readLog (9.5331ms)
▶ formatValue
  ✔ empty for null and undefined, text for scalars, JSON for the rest (1.6378ms)
✔ formatValue (2.8442ms)
▶ JSON envelope
  ✔ success is {ok: true, data}, one document (0.4283ms)
  ✔ failure is {ok: false, error: {type, message, ...details}} (0.3819ms)
  ✔ under --json, info, warning, success and progress print nothing (0.2318ms)
  ✔ human rendering: records become key-value blocks, lists of records become tables (0.681ms)
✔ JSON envelope (2.0709ms)
▶ table row colours
  ✔ rowTones colours whole rows without changing the column widths (1.2628ms)
  ✔ no colour codes when colour is off (NO_COLOR or not a terminal) (0.794ms)
✔ table row colours (2.4782ms)
▶ errors and exit codes
  ✔ each error class has its type and exit code (0.7298ms)
  ✔ toCliError wraps anything thrown as an internal error (0.4342ms)
  ✔ a missing endpoint (1014, HTTP 404 or 500) becomes a clear not-available error (0.8636ms)
✔ errors and exit codes (2.4448ms)
▶ splitLine
  ✔ splits like a POSIX shell: quotes, escapes, empty quoted words (0.5297ms)
  ✔ an unclosed quote is a usage error (0.6242ms)
✔ splitLine (1.3337ms)
▶ chooseTarget
  ✔ without a target, picks from the list with the given random source (2.7946ms)
  ✔ Math.random by default; every pick is on the list (0.9061ms)
  ✔ a given target is kept, and named when it is on the list (0.9788ms)
  ✔ describeTarget names known targets only (0.4939ms)
✔ chooseTarget (7.2337ms)
▶ SessionStore
  ✔ sessionKey joins URL and username (1.2766ms)
  ✔ set, get and delete by key; two keys do not overwrite each other (13.3937ms)
  ✔ delete on a missing cache creates nothing (0.795ms)
  ✔ a write leaves no temporary or lock file behind (3.3057ms)
  ✔ the cache file is 0600 and its directory 0700 (POSIX); on Windows it stays writable by its owner (2.8014ms)
  ✔ a corrupt or foreign cache reads as empty, and the next write repairs it (5.0706ms)
  ✔ a lock left by a process that no longer exists is taken over (89.924ms)
  ✔ a lock older than 10 s is taken over (4.7331ms)
  ✔ a fresh lock held by a live process blocks, then fails naming the lock file (5028.2802ms)
✔ SessionStore (5152.1413ms)
▶ resolveWan
  ✔ "wan1", "WAN1", "1" and the label in any case and spacing all mean WAN1 (1.3134ms)
  ✔ an unknown name is a usage error listing the WANs (0.8609ms)
  ✔ resolveWans splits commas and drops repeats; labelOf maps names to labels (1.3806ms)
✔ resolveWan (5.2368ms)
▶ summarizeDefaultRoutes
  ✔ no default route (0.4419ms)
  ✔ one WAN holds the lowest metric (0.2875ms)
  ✔ equal lowest metrics (0.257ms)
  ✔ a default route without a metric counts as the highest; only missing metrics give lowest null (0.2621ms)
  ✔ isDefaultRoute needs both 0.0.0.0 destination and mask; connectWaitSeconds per type (0.2605ms)
✔ summarizeDefaultRoutes (2.0233ms)
▶ WAN reads against the fake router
  ✔ listWans reads WAN Mode: names, ids and labels (68.4678ms)
  ✔ listWans falls back to the WAN<n> interfaces of status2 when WAN Mode does not answer (21.2932ms)
  ✔ wanList joins link, address, default route and detection per WAN (22.9779ms)
  ✔ an endpoint that fails is listed under unavailable, not fatal (19.2767ms)
  ✔ wanDetail adds the WAN's settings and its live status (19.3249ms)
✔ WAN reads against the fake router (155.4601ms)
▶ snapshots
  ✔ snapshotFrom reads link, verdict and the lowest-metric default route (3.5449ms)
  ✔ diffSnapshots: link and verdict changes, and the default route moving (0.5601ms)
  ✔ a value the router did not report (null) is not a change; no change, no event (0.2829ms)
  ✔ startEvent describes the first poll (0.2939ms)
✔ snapshots (6.3058ms)
▶ switch timing
  ✔ failover runs from the primary going down to the route leaving it; failback from its return to the route coming back (1.3155ms)
  ✔ a route that never moved leaves seconds null; another WAN's events are ignored (0.2813ms)
  ✔ summarizeWatch counts changes by type, leaving out start and stop (0.6479ms)
  ✔ parseSeconds enforces the minimum (0.9885ms)
✔ switch timing (3.7741ms)
▶ log lines
  ✔ wanFromLabel: the label, the name, or the label's trailing number (1.0716ms)
  ✔ DHCP: obtained (with address and gateway), released, renewed, lease expired, discover timeout, failed (1.3803ms)
  ✔ link up/down and online/offline (the router's ONLINE_DECTION spelling) (0.3755ms)
  ✔ web logins and logouts carry the client address; other web lines are web_other (0.3527ms)
  ✔ an unknown line naming a WAN label is wan_other; DHCP server lines and unrelated lines are null (0.2761ms)
✔ log lines (3.9235ms)
▶ outages and router time
  ✔ an outage runs from the first down or offline to the next online (0.6445ms)
  ✔ routerTimeMs and formatRouterTime round-trip; bad text is NaN (0.3409ms)
  ✔ routerClockText turns {date: MM/DD/YYYY, time} into log time text (0.3591ms)
  ✔ parseSince: date, date and time, clock time (today on the router), durations (0.8483ms)
✔ outages and router time (2.508ms)
ℹ tests 223
ℹ suites 56
ℹ pass 223
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 27885.9507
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
  ✔ listWans: WAN names, ids and labels (330.489ms)
  ✔ wanList: each WAN's link, address, default route and detection have the documented types (2013.1431ms)
  ✔ balanceState: load balancing and Link Backup rules (948.0373ms)
  ✔ routingTable and summarizeDefaultRoutes: the preferred WANs hold default routes (361.7223ms)
  ✔ detections: one entry per WAN the router lists (2173.8226ms)
  ✔ readFirmware and checkFirmware (266.8771ms)
  ✔ readLog: the newest five lines (2915.2632ms)
  ✔ runAudit: findings have the documented shape and the counts add up (5700.4506ms)
✔ core reads against the live router (in process, cached login) (15190.5985ms)
▶ TestCLISubprocess: the CLI against the live router
  ✔ --help (172.4123ms)
  ✔ an unknown command exits 2 without contacting the router (184.2993ms)
  ✔ session status: the login is cached and the password is never shown (172.8073ms)
  ✔ info: model, firmware and the unavailable list (1121.1247ms)
  ✔ wan list and detect show name the same WANs; wan active's preferred WANs have default routes (5418.7586ms)
  ✔ balance show (1359.1287ms)
  ✔ routes table (514.0657ms)
  ✔ logs show --limit 5 (2946.635ms)
  ✔ firmware show and firmware check (815.6779ms)
  ✔ audit: exit 0 or 3, consistent with the problem count (6607.1909ms)
  ✔ watch --duration 6: start and stop events, written to the JSON Lines log (7796.5291ms)
  ✔ watch history --limit 5 (3493.2126ms)
  ✔ api get balance balance_global and api list (734.3467ms)
✔ TestCLISubprocess: the CLI against the live router (31337.9698ms)
▶ dry runs against the live router (nothing is sent)
  ✔ api set --dry-run of the opposite load-balancing state; the router keeps its value (1392.7156ms)
  ✔ balance enable --dry-run (420.3273ms)
  ✔ detect set --dry-run on the first WAN (5326.6345ms)
  ✔ wan disable --dry-run: nothing sent, every WAN's link unchanged (7646.4587ms)
  ✔ ping --dry-run starts nothing and lists one request per WAN that is up (799.0733ms)
✔ dry runs against the live router (nothing is sent) (15585.9065ms)
▶ diagnostic runs on the live router
  ✔ ping 1.1.1.1 --count 2: one row per WAN (2673.478ms)
  ✔ ping --via auto --count 1 sends from the LAN and says how it found the WAN (3360.1487ms)
  ✔ trace 1.1.1.1 --via wan1 --max-hops 5 (5944.7477ms)
✔ diagnostic runs on the live router (11978.9498ms)
ℹ tests 29
ℹ suites 4
ℹ pass 29
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 74321.2757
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
