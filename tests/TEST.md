# TEST.md: cli-anything-er8411

This is CLI-Anything's test plan and results file (`HARNESS.md`, Phases 4 to 6), adapted to
TypeScript as `ER8411.md` ("Departures from HARNESS.md") describes: `node --test` instead of pytest,
and `resolveCli()` in `tests/helpers.ts` instead of `_resolve_cli()`.

- `npm test` runs the unit tests (`tests/*.unit.test.ts`): synthetic data only, no network except
  a fake router on 127.0.0.1.
- `npm run test:e2e` runs the E2E tests (`tests/*.e2e.test.ts`) against the real router named by the
  normal settings lookup (`ER8411.md`, "Settings"; for a developer, `./.env.local`).
- `CLI_ANYTHING_FORCE_INSTALLED=1 npm run test:e2e` requires the installed `cli-anything-er8411`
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
| `tests/diag.unit.test.ts` | ping and traceroute output parsing, limits, interface choice, a ping run | 14 |
| `tests/builders.unit.test.ts` | argument parsers and request builders (net, args, balance, detect, routes) | 18 |
| `tests/output.unit.test.ts` | formatting, JSON envelope, error types and exit codes, REPL line splitting | 12 |
| `tests/cli.unit.test.ts` | the CLI as a subprocess against the fake router: reads, writes, dry runs, exit codes | 24 |
| `tests/router.e2e.test.ts` | the live router: core reads and the CLI as a subprocess, read-only plus dry runs | 30 |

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
`resolveInterface`, wait times, `clientWithTimeout`, and a `ping()` run against the fake router.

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
- `audit` on a misconfigured fake router exits 3; `diag ping` runs start/continue.
- A wrong password exits 2 after exactly one login attempt; a second command reuses the cached login.

The CLI unit tests run `node src/cli.ts` from a temporary working directory with every `ER8411_*`
setting in the environment and the state and config directories pointed at temporary directories,
so they always test the working tree and can never reach a real router or read `./.env.local`.
The E2E tests use `resolveCli()`, as HARNESS.md requires.

### E2E test plan

The backend is the router itself; there are no output files to produce. Every E2E test sends only
`get` calls, dry runs, and one router-side ping (a diagnostic, which changes no network setting;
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
- **CLI subprocess** (`resolveCli("cli-anything-er8411")`, no `cwd` set): `--help`,
  `session status`, `info`, `wan list`, `wan active`, `balance show`, `detect show`,
  `routes table`, `logs show --limit 5`, `firmware show`, `firmware check`, `audit` (exit 0 or 3,
  findings shape), `watch --duration 6` (log written to a temporary file, deleted afterwards),
  `watch history --limit 5`, `api get balance balance_global`, `api list`, dry runs of `api set`,
  `balance enable`, `detect set`, `wan disable` and `diag ping`, and one `diag ping 1.1.1.1
  --count 2`.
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
   Operations: `diag ping <target> --via wan1`, `diag ping-all` (fake router); one `diag ping
   1.1.1.1 --count 2` on the live router.
   Verified: `start` then `continue` until `finish`; parsed replies and loss; `via` says which
   interface was used.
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

Run on 2026-11-27 on Windows 11 with Node.js 24.19.0, against an ER8411 on the developer's LAN for
the E2E runs. The output is pasted unchanged except for one line: the installed command's path in
the forced run is shown as `<npm global bin>`. No router value appears in it (the E2E tests print
none).

### Summary statistics

| Run | Command | Tests | Passed | Failed | Skipped | Time |
| --- | --- | --- | --- | --- | --- | --- |
| Unit | `npm test` | 211 | 211 | 0 | 0 | 23.1 s |
| E2E, source fallback | `npm run test:e2e` | 27 | 27 | 0 | 0 | 66.7 s |
| E2E, installed command | `npm run build && npm link`, then `CLI_ANYTHING_FORCE_INSTALLED=1 npm run test:e2e` | 27 | 27 | 0 | 0 | 64.8 s |

Pass rate: 100% (265 of 265 test runs). Tests per file:

| File | Tests |
| --- | --- |
| `audit.unit.test.ts` | 32 |
| `builders.unit.test.ts` | 14 |
| `catalog.unit.test.ts` | 5 |
| `changes.unit.test.ts` | 18 |
| `cli.unit.test.ts` | 34 |
| `client.unit.test.ts` | 16 |
| `config.unit.test.ts` | 13 |
| `diag.unit.test.ts` | 13 |
| `firmware.unit.test.ts` | 8 |
| `logs.unit.test.ts` | 9 |
| `output.unit.test.ts` | 10 |
| `session.unit.test.ts` | 9 |
| `wan.unit.test.ts` | 13 |
| `watch.unit.test.ts` | 17 |
| `router.e2e.test.ts` | 27 |

### Unit tests (`npm test -- --test-reporter=spec`)

```text
> cli-anything-er8411@0.1.0 test
> node --test "tests/**/*.unit.test.ts" --test-reporter=spec

▶ audit baseline
  ✔ a healthy failover setup gives only the standalone-failback note (5.8206ms)
  ✔ missing data skips its rules: no detections, routes, firmware or policies (0.6888ms)
✔ audit baseline (8.0442ms)
▶ Link Backup rules
  ✔ load-balancing-off fires when a rule is on and load balancing is off (1.0591ms)
  ✔ load-balancing-off does not fire when every rule is off (0.573ms)
  ✔ no-failover-rule fires with no rules, suggesting the primary and an up WAN; balance enable first when off (2.3106ms)
  ✔ primary-not-in-link-backup fires when the primary is a rule's backup (0.8043ms)
  ✔ link-backup-rule-off fires for a rule that is off (0.4862ms)
  ✔ link-backup-timer-mode fires for a Timing rule, which does not fail over (0.4776ms)
  ✔ several-primaries fires when the primary shares its rule (0.7143ms)
  ✔ link-backup-mode is info for fault_one with one primary and a warning with several (1.9312ms)
✔ Link Backup rules (9.3174ms)
▶ WAN state
  ✔ primary-down fires for a link that is down and for an offline verdict (0.8021ms)
  ✔ backup-wan-down fires when the backup is down; it offers Connect and an up spare WAN (0.5489ms)
  ✔ backup-wan-down without a spare suggests checking the cable; a static backup gets no Connect (0.3308ms)
  ✔ wan-outside-link-backup is a problem for an up WAN and a warning for a down one (0.3854ms)
  ✔ wan-outside-link-backup for a static WAN has no Disconnect and says so (0.3007ms)
  ✔ wan-gateway-private is info for a private or carrier-grade NAT gateway on an up WAN (0.4452ms)
✔ WAN state (3.2465ms)
▶ default routes
  ✔ equal-default-route-metrics is a warning with Link Backup in effect, a problem without (0.633ms)
  ✔ primary-not-preferred-route fires when another WAN has the lower metric (0.2877ms)
  ✔ primary-not-preferred-route does not fire while the primary is down (0.2541ms)
✔ default routes (1.3678ms)
▶ Online Detection
  ✔ detection-missing fires for a failover WAN with no entry (0.3833ms)
  ✔ always-online-primary is a problem; always-online-backup a warning (0.3264ms)
  ✔ detection-auto is a warning (0.3393ms)
  ✔ detection-no-target is a problem for manual mode with both targets off (0.3874ms)
  ✔ detection-single-target keeps the target set and fills the other (0.3385ms)
  ✔ detection-target-local fires for the WAN's own gateway and for a private address (0.3475ms)
  ✔ public manual targets fire no detection rule (0.3144ms)
✔ Online Detection (3.0587ms)
▶ policy routes, firmware, incomplete reads
  ✔ policy-route-only-mode fires for an enabled Only rule, not for Priority or a disabled rule (0.6148ms)
  ✔ firmware-missing-failover-fixes before 1.4.1; firmware-not-newest after it (0.9061ms)
  ✔ audit-incomplete lists the failed reads (0.4027ms)
  ✔ findings are sorted problem, warning, info; countFindings counts each (0.4177ms)
✔ policy routes, firmware, incomplete reads (2.5939ms)
▶ primary choice and address scope
  ✔ resolvePrimary: --primary, else the first rule's first primary, else WAN1 (0.9984ms)
  ✔ addressScope: private, shared, public, unknown (0.2426ms)
✔ primary choice and address scope (1.408ms)
▶ net
  ✔ ipToInt and intToIp round-trip; bad addresses are undefined (2.108ms)
  ✔ parseMask accepts 255.255.255.0, 24 or /24 and refuses non-contiguous masks (0.6738ms)
✔ net (4.3517ms)
▶ args
  ✔ parseParams takes a JSON object or array; parseRecordParam only an object (1.5474ms)
  ✔ parseFields keeps the current field's type and refuses unknown fields (0.8015ms)
  ✔ reads helpers: str, num, strList, formList (0.4178ms)
✔ args (3.1459ms)
▶ balance
  ✔ parseBackupMode and parseOnOff accept the aliases (0.6049ms)
  ✔ toBackupRule reads a rule; maxBackupRules and resolveSchedule (0.5919ms)
  ✔ buildBackupRule: one primary as a string, the default mode fault_all, no schedule outside timer (1.1518ms)
  ✔ buildBackupRule refuses a backup that is a primary, and a WAN already in another rule (0.5858ms)
✔ balance (3.4291ms)
▶ detect
  ✔ parseDetectMode and parseTarget (0.6667ms)
  ✔ buildDetection keeps unchanged fields, and refuses manual mode with no target (0.3597ms)
✔ detect (1.3439ms)
▶ routes
  ✔ buildStaticRoute stores the network address, escapes the note, and checks every field (1.0333ms)
  ✔ buildPolicyRoute resolves names, keeps IPGROUP_LAN out of destinations, and checks the mode (0.759ms)
  ✔ resolveInterface takes a bare number as WAN<n>; findEntry takes a number or a name (0.3582ms)
✔ routes (2.3788ms)
▶ catalog
  ✔ loads the endpoint list, every module without an admin/ prefix (5.3457ms)
  ✔ findEndpoint accepts the module with or without admin/ (1.4232ms)
  ✔ an unknown endpoint is undefined, also through tryFindEndpoint (0.4716ms)
  ✔ menuPath joins each menu path with > and several paths with ; (0.3102ms)
  ✔ the endpoints the curated commands use are catalogued with the methods they send (0.331ms)
✔ catalog (9.839ms)
▶ pure helpers
  ✔ diffRecords lists changed, added and removed keys (40.8169ms)
  ✔ sameValue: "WAN1" equals ["WAN1"]; numbers and strings compare as text; records as JSON (17.7333ms)
  ✔ entryKey uses the entry's key, else key-<position>; asList and isRecord (13.7281ms)
✔ pure helpers (74.0484ms)
▶ sendChange
  ✔ --dry-run sends nothing and reports the request with the token hidden (25.5976ms)
  ✔ --json without --yes is a usage error and sends nothing (15.3723ms)
  ✔ human mode with input that is not a terminal also needs --yes (22.1076ms)
  ✔ with --yes it sends exactly once (44.1451ms)
✔ sendChange (109.9038ms)
▶ setRecord
  ✔ reads, merges, sends the complete record, reads it back, and reports verified (27.6447ms)
  ✔ a partial record is what the router refuses (error 15102); setRecord never sends one (23.0215ms)
  ✔ no change sends nothing (17.7146ms)
  ✔ --dry-run reads but sends nothing, and shows the diff (21.3283ms)
  ✔ a list answer is refused with the hint (25.3644ms)
  ✔ a read-back that does not show the change reports verified: false (20.8274ms)
✔ setRecord (136.6867ms)
▶ list entries
  ✔ editListEntry sends {index, old, new, key} with old limited to the store fields (17.3055ms)
  ✔ editListEntry on a missing position is a usage error (14.702ms)
  ✔ addListEntry sends {index, old: add, new, key: add} and checks the list grew by one (18.7195ms)
  ✔ deleteListEntry sends {key, index, extraKey} and checks the list shrank by one (14.9627ms)
  ✔ add and delete under --dry-run read nothing and send nothing (16.5684ms)
✔ list entries (82.6401ms)
▶ basics
  ✔ --help lists the command groups; --version prints the package version (546.6296ms)
  ✔ an unknown command exits 2 with a JSON usage error (224.2408ms)
  ✔ an unknown option exits 2 with a JSON usage error (231.9395ms)
  ✔ session status shows the settings without the password and does not contact the router (227.3899ms)
  ✔ session login logs in once; later commands reuse the cached token (968.5293ms)
  ✔ an expired cached token causes exactly one fresh login (530.6357ms)
  ✔ a wrong password exits 2 after exactly one login attempt, naming the lockout (248.1889ms)
  ✔ a router API error exits 1 with the error code (246.0073ms)
  ✔ the REPL runs one command per line with one login, then quits (254.563ms)
✔ basics (3481.6994ms)
▶ reads
  ✔ wan list and wan active agree on which WAN carries traffic (711.8389ms)
  ✔ wan show resolves a label (258.9295ms)
  ✔ balance show, detect show, logs show, firmware check (941.9029ms)
  ✔ info lists a source the router lacks under unavailable instead of failing (248.8815ms)
  ✔ api list and api show read the catalog without the router (440.8777ms)
✔ reads (2603.2967ms)
▶ workflow: rebuild WAN outage history from the log
  ✔ watch history: events oldest first, renewals left out, the outage timed (247.6061ms)
  ✔ --renewals adds the DHCP renewal, --no-web drops the login, --since uses the router clock (466.364ms)
✔ workflow: rebuild WAN outage history from the log (714.3082ms)
▶ workflow: read-modify-write a setting with dry run
  ✔ api set --dry-run sends nothing (250.0958ms)
  ✔ api set under --json without --yes exits 2 and sends nothing (248.3475ms)
  ✔ api set --yes sends the complete record and verifies the read-back (249.0487ms)
  ✔ api set refuses an unknown field and lists the record's fields (247.2322ms)
  ✔ api call with a write method obeys --dry-run (225.8795ms)
✔ workflow: read-modify-write a setting with dry run (1221.2262ms)
▶ writes that affect connectivity
  ✔ wan disable --dry-run sends nothing and the link stays up (245.4649ms)
  ✔ wan disable and wan enable with --yes press Disconnect and Connect and wait for the link (495.1172ms)
  ✔ wan disable without --yes under --json exits 2; a static WAN has no Disconnect (472.5971ms)
  ✔ balance enable --dry-run sends nothing; --yes sends the record and verifies it (693.9358ms)
  ✔ detect set edits the WAN's entry the way the web page does (245.7642ms)
  ✔ balance backup add --dry-run validates the rule and sends nothing (468.1541ms)
✔ writes that affect connectivity (2621.773ms)
▶ workflow: audit a misconfigured failover setup and preview the fixes
  ✔ a healthy setup exits 0 with only notes (249.0039ms)
  ✔ load balancing off, a WAN outside every rule and Auto detection: exit 3 with fixes; the first fix's dry run sends nothing (487.7718ms)
✔ workflow: audit a misconfigured failover setup and preview the fixes (737.1199ms)
▶ workflow: ping through each WAN
  ✔ diag ping --via wan1 runs start and continue and reports the interface used (1247.712ms)
  ✔ diag ping without --via sends from the LAN; --dry-run starts nothing (249.221ms)
  ✔ diag ping-all pings through every WAN that is up and skips the down ones (1252.1754ms)
  ✔ diag traceroute parses the hops (1261.126ms)
✔ workflow: ping through each WAN (4010.7281ms)
▶ workflow: time a failover live
  ✔ watch logs link_down and the default route moving, and times the failover (7255.6501ms)
✔ workflow: time a failover live (7255.9892ms)
▶ login
  ✔ the RSA ciphertext decrypts to <password>_<uptime>, zero-filled to the modulus width (70.8966ms)
  ✔ a good login caches the token and cookie under url|username (28.7465ms)
  ✔ a wrong password throws LoginRefusedError after exactly one attempt and caches nothing (21.7855ms)
  ✔ no password: a usage error, and the router is never contacted (11.9271ms)
✔ login (135.4145ms)
▶ calls
  ✔ several calls, and a second client sharing the cache, log in exactly once (32.717ms)
  ✔ calls send the cookie and the login page as Referer; `admin/` and a leading slash are accepted (20.8987ms)
  ✔ an expired token (error_code 704) causes exactly one fresh login and one resend (36.5468ms)
  ✔ a cached token the router forgot (HTTP 500 Session ID is invalid) also re-logs in once (30.5637ms)
  ✔ a router that rejects every token fails after one re-login, never looping (25.6515ms)
  ✔ a refused re-login after a 704 stops at that one attempt (26.7891ms)
  ✔ a non-zero error_code throws RouterApiError with the endpoint (16.5792ms)
  ✔ HTTP 404 and a body that is not JSON throw TransportError (17.2265ms)
  ✔ an unreachable router is a TransportError naming the URL (22.4457ms)
✔ calls (231.0158ms)
▶ other client methods
  ✔ preview() hides the token and sends nothing (8.2916ms)
  ✔ publicInfo() reads the uptime without logging in (11.173ms)
  ✔ logout() logs out once, empties the cache, and never logs in (21.1154ms)
✔ other client methods (40.9078ms)
▶ normalizeUrl
  ✔ a bare host means https; the port is kept; path and slash are dropped (1.4327ms)
  ✔ other schemes and garbage are usage errors (0.83ms)
✔ normalizeUrl (3.7525ms)
▶ parseBool
  ✔ accepts true/false, 1/0, yes/no, on/off in any case (0.3799ms)
  ✔ anything else names the key in a usage error (0.2767ms)
✔ parseBool (0.9502ms)
▶ resolveSettings
  ✔ defaults when nothing is set (4.3483ms)
  ✔ order: flag > environment > --env-file > ./.env.local > config dir (5.4234ms)
  ✔ an empty value falls through to the next layer (8.2979ms)
  ✔ --env-file must exist; .env.local and the config file may be missing (2.8104ms)
  ✔ the verify-TLS flag and variable are read as booleans (3.4918ms)
  ✔ the timeout must be a positive number of seconds (2.7075ms)
✔ resolveSettings (27.9101ms)
▶ describeSettings
  ✔ never contains the password (2.2882ms)
✔ describeSettings (2.567ms)
▶ paths
  ✔ stateDir and configDir follow XDG_STATE_HOME and XDG_CONFIG_HOME (0.4594ms)
  ✔ without XDG variables, each platform's default ends in the app directory (0.9675ms)
✔ paths (1.6737ms)
▶ parsePing
  ✔ replies, a timeout, statistics and round-trip times (4.8114ms)
  ✔ without a statistics line the summary is computed from the replies; other lines are messages (0.5325ms)
  ✔ empty output (0.2645ms)
✔ parsePing (7.3481ms)
▶ parseTraceroute
  ✔ hops with names, bare addresses, timeouts, several hosts at one hop, flags, completion (1.6642ms)
  ✔ lines that are not hops are messages; no completion line (0.2658ms)
✔ parseTraceroute (2.3094ms)
▶ arguments
  ✔ validateTarget accepts addresses and names the router accepts (1.0973ms)
  ✔ checkRange: default, whole numbers inside the limits only (0.4613ms)
  ✔ wait times: 2 s per packet plus 20 s; 3 s per hop plus 20 s (0.3217ms)
  ✔ resolveInterface: wan1, WAN1, 1 or the label; an unknown name lists the choices (0.7129ms)
✔ arguments (3.1187ms)
▶ against the fake router
  ✔ listInterfaces gives WAN and LAN kinds with their up state (89.9323ms)
  ✔ ping() sends start, polls continue until finish, and parses the output (1033.9873ms)
  ✔ a test that does not finish in time is stopped (1016.9662ms)
  ✔ clientWithTimeout raises the per-request timeout only when needed (0.8854ms)
✔ against the fake router (2144.2042ms)
▶ versions
  ✔ parseFirmwareVersion reads version, build and rel; missing parts are null (2.668ms)
  ✔ compareVersions is numeric per part; missing parts count as 0 (0.3433ms)
  ✔ the release table is in version order, and the first safe build is in it (0.3748ms)
✔ versions (6.4434ms)
▶ checkFirmware
  ✔ 1.2.1: before the first safe build, every later fix missing, upgrade straight to the newest (1.0662ms)
  ✔ 1.3.3: the next upgrade must go to 1.3.6 first (0.5573ms)
  ✔ 1.4.11: up to date, nothing missing, no path (0.3583ms)
  ✔ a version newer than the table counts as up to date (0.3084ms)
  ✔ readFirmware requires a firmware_version (0.5235ms)
✔ checkFirmware (3.3604ms)
▶ parseLevel
  ✔ accepts a level or its prefix in any case (1.0625ms)
  ✔ an unknown level lists the levels (0.6952ms)
✔ parseLevel (3.3358ms)
▶ readLog
  ✔ reads pages until the limit, and reports total and lines scanned (2.755ms)
  ✔ stops at the end of the log (0.4876ms)
  ✔ filters by type (case-insensitive, - as _) and by level (that level and more severe) (0.753ms)
  ✔ match keeps only the lines it accepts (0.3998ms)
  ✔ since stops at the first older line, without reading further pages (0.5224ms)
  ✔ truncated when maxPages ends the scan before the limit and the end of the log (1.0625ms)
  ✔ a router without the log endpoint gives a clear not-available error (0.8548ms)
✔ readLog (7.6019ms)
▶ formatValue
  ✔ empty for null and undefined, text for scalars, JSON for the rest (1.3651ms)
✔ formatValue (2.3767ms)
▶ JSON envelope
  ✔ success is {ok: true, data}, one document (0.4651ms)
  ✔ failure is {ok: false, error: {type, message, ...details}} (0.4966ms)
  ✔ under --json, info, warning, success and progress print nothing (0.3154ms)
  ✔ human rendering: records become key-value blocks, lists of records become tables (0.8044ms)
✔ JSON envelope (2.5077ms)
▶ errors and exit codes
  ✔ each error class has its type and exit code (0.6941ms)
  ✔ toCliError wraps anything thrown as an internal error (0.3254ms)
  ✔ a missing endpoint (1014, HTTP 404 or 500) becomes a clear not-available error (0.5757ms)
✔ errors and exit codes (1.9588ms)
▶ splitLine
  ✔ splits like a POSIX shell: quotes, escapes, empty quoted words (0.5446ms)
  ✔ an unclosed quote is a usage error (0.6738ms)
✔ splitLine (1.4026ms)
▶ SessionStore
  ✔ sessionKey joins URL and username (2.4475ms)
  ✔ set, get and delete by key; two keys do not overwrite each other (11.0395ms)
  ✔ delete on a missing cache creates nothing (1.5787ms)
  ✔ a write leaves no temporary or lock file behind (3.2575ms)
  ✔ the cache file is 0600 and its directory 0700 (POSIX); on Windows it stays writable by its owner (3.3447ms)
  ✔ a corrupt or foreign cache reads as empty, and the next write repairs it (5.288ms)
  ✔ a lock left by a process that no longer exists is taken over (94.8642ms)
  ✔ a lock older than 10 s is taken over (4.519ms)
  ✔ a fresh lock held by a live process blocks, then fails naming the lock file (5024.8163ms)
✔ SessionStore (5154.1455ms)
▶ resolveWan
  ✔ "wan1", "WAN1", "1" and the label in any case and spacing all mean WAN1 (1.3083ms)
  ✔ an unknown name is a usage error listing the WANs (0.8868ms)
  ✔ resolveWans splits commas and drops repeats; labelOf maps names to labels (1.4775ms)
✔ resolveWan (5.3874ms)
▶ summarizeDefaultRoutes
  ✔ no default route (0.5473ms)
  ✔ one WAN holds the lowest metric (0.3015ms)
  ✔ equal lowest metrics (0.2753ms)
  ✔ a default route without a metric counts as the highest; only missing metrics give lowest null (0.2621ms)
  ✔ isDefaultRoute needs both 0.0.0.0 destination and mask; connectWaitSeconds per type (0.2701ms)
✔ summarizeDefaultRoutes (2.2146ms)
▶ WAN reads against the fake router
  ✔ listWans reads WAN Mode: names, ids and labels (65.0912ms)
  ✔ listWans falls back to the WAN<n> interfaces of status2 when WAN Mode does not answer (23.6775ms)
  ✔ wanList joins link, address, default route and detection per WAN (22.6949ms)
  ✔ an endpoint that fails is listed under unavailable, not fatal (30.3195ms)
  ✔ wanDetail adds the WAN's settings and its live status (23.31ms)
✔ WAN reads against the fake router (168.6247ms)
▶ snapshots
  ✔ snapshotFrom reads link, verdict and the lowest-metric default route (3.3375ms)
  ✔ diffSnapshots: link and verdict changes, and the default route moving (0.5575ms)
  ✔ a value the router did not report (null) is not a change; no change, no event (0.3778ms)
  ✔ startEvent describes the first poll (0.3661ms)
✔ snapshots (6.2722ms)
▶ switch timing
  ✔ failover runs from the primary going down to the route leaving it; failback from its return to the route coming back (0.7326ms)
  ✔ a route that never moved leaves seconds null; another WAN's events are ignored (0.2195ms)
  ✔ summarizeWatch counts changes by type, leaving out start and stop (0.5493ms)
  ✔ parseSeconds enforces the minimum (1.232ms)
✔ switch timing (3.2958ms)
▶ log lines
  ✔ wanFromLabel: the label, the name, or the label's trailing number (1.1139ms)
  ✔ DHCP: obtained (with address and gateway), released, renewed, lease expired, discover timeout, failed (1.401ms)
  ✔ link up/down and online/offline (the router's ONLINE_DECTION spelling) (0.331ms)
  ✔ web logins and logouts carry the client address; other web lines are web_other (0.3624ms)
  ✔ an unknown line naming a WAN label is wan_other; DHCP server lines and unrelated lines are null (0.2761ms)
✔ log lines (4.0132ms)
▶ outages and router time
  ✔ an outage runs from the first down or offline to the next online (0.7159ms)
  ✔ routerTimeMs and formatRouterTime round-trip; bad text is NaN (0.3353ms)
  ✔ routerClockText turns {date: MM/DD/YYYY, time} into log time text (0.4592ms)
  ✔ parseSince: date, date and time, clock time (today on the router), durations (0.6488ms)
✔ outages and router time (2.4661ms)
ℹ tests 211
ℹ suites 53
ℹ pass 211
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 23050.9014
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

### E2E tests, installed command (`CLI_ANYTHING_FORCE_INSTALLED=1 npm run test:e2e -- --test-reporter=spec`)

```text
> cli-anything-er8411@0.1.0 test:e2e
> node --test --test-concurrency=1 "tests/**/*.e2e.test.ts" --test-reporter=spec

[resolveCli] Using installed command: <npm global bin>\cli-anything-er8411.cmd
▶ core reads against the live router (in process, cached login)
  ✔ listWans: WAN names, ids and labels (358.6399ms)
  ✔ wanList: each WAN's link, address, default route and detection have the documented types (2208.2026ms)
  ✔ balanceState: load balancing and Link Backup rules (1247.8034ms)
  ✔ routingTable and summarizeDefaultRoutes: the preferred WANs hold default routes (466.3854ms)
  ✔ detections: one entry per WAN the router lists (2256.637ms)
  ✔ readFirmware and checkFirmware (187.514ms)
  ✔ readLog: the newest five lines (2707.6ms)
  ✔ runAudit: findings have the documented shape and the counts add up (5962.0156ms)
✔ core reads against the live router (in process, cached login) (15920.5986ms)
▶ TestCLISubprocess: the CLI against the live router
  ✔ --help (181.4495ms)
  ✔ an unknown command exits 2 without contacting the router (167.0332ms)
  ✔ session status: the login is cached and the password is never shown (175.1209ms)
  ✔ info: model, firmware and the unavailable list (1231.6361ms)
  ✔ wan list and detect show name the same WANs; wan active's preferred WANs have default routes (4431.5857ms)
  ✔ balance show (1163.6637ms)
  ✔ routes table (585.4188ms)
  ✔ logs show --limit 5 (2904.1857ms)
  ✔ firmware show and firmware check (883.7631ms)
  ✔ audit: exit 0 or 3, consistent with the problem count (5955.7667ms)
  ✔ watch --duration 6: start and stop events, written to the JSON Lines log (7911.448ms)
  ✔ watch history --limit 5 (3327.5016ms)
  ✔ api get balance balance_global and api list (577.1077ms)
✔ TestCLISubprocess: the CLI against the live router (29497.2691ms)
▶ dry runs against the live router (nothing is sent)
  ✔ api set --dry-run of the opposite load-balancing state; the router keeps its value (1366.0162ms)
  ✔ balance enable --dry-run (463.0598ms)
  ✔ detect set --dry-run on the first WAN (6194.5304ms)
  ✔ wan disable --dry-run: nothing sent, every WAN's link unchanged (7460.3858ms)
  ✔ diag ping --dry-run starts nothing (843.9558ms)
✔ dry runs against the live router (nothing is sent) (16328.6393ms)
▶ one diagnostic run on the live router
  ✔ diag ping 1.1.1.1 --count 2 (2828.9699ms)
✔ one diagnostic run on the live router (2829.3337ms)
ℹ tests 27
ℹ suites 4
ℹ pass 27
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 64802.7288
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
