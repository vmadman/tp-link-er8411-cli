---
name: "cli-anything-er8411"
description: >-
  Command-line control and diagnostics for the TP-Link ER8411 VPN router: WAN state, load balancing, link detection, routes, logs, firmware and every endpoint of the web interface, with JSON output for agents.
---

# cli-anything-er8411

Control and diagnose a TP-Link ER8411 router. With no command, opens the REPL. It covers what the router's web interface does, plus diagnostics beyond it.

## Installation

```bash
npm install -g cli-anything-er8411
```

**Prerequisites:**
- Node.js >=22.18
- A reachable TP-Link ER8411 and an admin account on it

The package installs two commands, `cli-anything-er8411` and `er8411`.

## Configuration

Settings come from, highest priority first: command-line flags, `ER8411_*` environment variables, the file named by `--env-file`, `./.env.local`, and `<config dir>/cli-anything-er8411/.env`.

- `ER8411_URL` (example: `https://192.168.0.1`): Base URL of the router's web interface. The factory default LAN address of the TP-Link ER8411 is 192.168.0.1.
- `ER8411_USERNAME` (example: `admin`): Login for the router's web interface.
- `ER8411_PASSWORD` (example: `(empty)`): 
- `ER8411_VERIFY_TLS` (example: `false`): Whether to verify the router's TLS certificate (true or false). The router ships with a self-signed certificate, so most setups need false.
- `ER8411_TIMEOUT` (example: `20`): Seconds to wait for each answer from the router. Default: 20.

Keep the password in `.env.local` or the environment, never on the command line.

## Usage

```bash
# Show help
cli-anything-er8411 --help

# Start the interactive REPL (the default with no command)
cli-anything-er8411

# Run one command with JSON output (for agent consumption)
cli-anything-er8411 --json wan list
```

### Global options

  - `-V, --version`: output the version number
  - `--json`: print one JSON document per command on stdout
  - `--env-file <path>`: read settings from this file (overrides ./.env.local)
  - `--url <url>`: router address, for example https://192.168.0.1 (ER8411_URL)
  - `--username <name>`: router login name (ER8411_USERNAME)
  - `--insecure`: do not verify the router's TLS certificate (ER8411_VERIFY_TLS=false)
  - `--verify-tls`: verify the router's TLS certificate (ER8411_VERIFY_TLS=true)
  - `--timeout <seconds>`: seconds to wait for each router answer (ER8411_TIMEOUT, default 20)
  - `--dry-run`: print changes without sending them
  - `--yes`: do not ask before changes (required for changes under --json or piped input)

### REPL Mode

When invoked without a command, the CLI opens a REPL with history. Global options given with no command apply to every line typed in it.

## Command Groups

### session

Log in, log out, and show the cached login token

- `cli-anything-er8411 session login`: Log in (one attempt, never retried) and cache the token
- `cli-anything-er8411 session logout`: Log out and delete the cached token
- `cli-anything-er8411 session status`: Show the settings in use and whether a login token is cached (does not contact the router)

### info

Show model, firmware, uptime, CPU, memory and temperature

- `cli-anything-er8411 info`: Show model, firmware, uptime, CPU, memory and temperature

### wan

WAN ports: state, address, default routes; connect and disconnect

- `cli-anything-er8411 wan list`: List every WAN: link, connection type, IP, gateway, DNS, default route, online detection
- `cli-anything-er8411 wan show <wan>`: Show one WAN: state, address, and its settings from Network > WAN
- `cli-anything-er8411 wan enable <wan>`: Connect a WAN (the WAN page's Connect button). Can change which WAN carries traffic
  - `--wait <seconds>`: seconds to wait for the link to change (default: 15 for DHCP, 45 for L2TP, 30 otherwise, as the web page waits)
- `cli-anything-er8411 wan disable <wan>`: Disconnect a WAN (the WAN page's Disconnect button). CUTS that WAN's connectivity
  - `--wait <seconds>`: seconds to wait for the link to change (default: 15 for DHCP, 45 for L2TP, 30 otherwise, as the web page waits)
- `cli-anything-er8411 wan active`: Show which WANs hold default routes in the routing table, and their metrics

### balance

Load balancing on/off, its WANs, and Link Backup rules. Changes here affect connectivity

- `cli-anything-er8411 balance show`: Show load balancing (on/off), the bandwidth-balance WANs, and the Link Backup rules
- `cli-anything-er8411 balance enable`: Enable load balancing ("Enable Load Balancing"). Affects which WANs carry traffic
- `cli-anything-er8411 balance disable`: Disable load balancing ("Enable Load Balancing"). Affects which WANs carry traffic and turns Link Backup off in effect
- `cli-anything-er8411 balance set-members <wans...>`: Set the WANs that bandwidth-based balance routing uses ("off" turns it off). Affects connectivity
- `cli-anything-er8411 balance backup list`: List the Link Backup rules: primary WANs, backup WAN, mode, schedule, state
- `cli-anything-er8411 balance backup add`: Add a Link Backup rule. Affects failover and connectivity
  - `--primary <wans...>`: primary WAN(s) (required)
  - `--backup <wan>`: backup WAN (required)
  - `--mode <mode>`: timer, fault_one or fault_all (default fault_all)
  - `--schedule <name>`: time range for the timer mode (default Any)
  - `--state <on|off>`: turn the rule on or off
  - `--disabled`: same as --state off
- `cli-anything-er8411 balance backup edit <rule>`: Change a Link Backup rule. Affects failover and connectivity
  - `--primary <wans...>`: primary WAN(s)
  - `--backup <wan>`: backup WAN
  - `--mode <mode>`: timer, fault_one or fault_all
  - `--schedule <name>`: time range for the timer mode (default Any)
  - `--state <on|off>`: turn the rule on or off
  - `--disabled`: same as --state off
- `cli-anything-er8411 balance backup delete <rule>`: Delete a Link Backup rule. Affects failover and connectivity

### detect

Online Detection per WAN: mode, ping and DNS targets, online state

- `cli-anything-er8411 detect show [wan]`: Show Online Detection for every WAN, or one
- `cli-anything-er8411 detect set <wan>`: Set a WAN's Online Detection mode and targets. Affects failover and connectivity
  - `--mode <mode>`: auto, manual or always_on (always-online is accepted)
  - `--ping <ip>`: ping target, one IPv4 address; off or 0.0.0.0 turns ping detection off
  - `--dns <ip>`: DNS lookup target, one IPv4 address; off or 0.0.0.0 turns DNS detection off

### routes

Routing table, static routes and policy routes. Changes here affect connectivity

- `cli-anything-er8411 routes table`: Show the system routing table (default routes are 0.0.0.0/0.0.0.0)
- `cli-anything-er8411 routes static list`: List the static routes
- `cli-anything-er8411 routes static add`: Add a static route. Affects connectivity
  - `--name <name>`: a name for the route (at most 32 characters)
  - `--dest <network>`: destination network, as 10.0.0.0 with --mask, or 10.0.0.0/8
  - `--mask <mask>`: subnet mask, 255.0.0.0 or 8
  - `--gateway <ip>`: next-hop gateway address
  - `--interface <name>`: outgoing interface: WAN1, LAN1, a VPN tunnel, or its label
  - `--metric <n>`: 0 to 15 (default 0)
  - `--note <text>`: description (at most 32 characters)
  - `--disabled`: add the route turned off
- `cli-anything-er8411 routes static delete <route>`: Delete a static route. Affects connectivity
- `cli-anything-er8411 routes policy list`: List the policy routes
- `cli-anything-er8411 routes policy add`: Add a policy route. Affects which WAN carries the matched traffic
  - `--name <name>`: a name for the rule
  - `--wan <wans...>`: the WAN(s) the matched traffic uses
  - `--service <name>`: service type (default ALL)
  - `--src <group>`: source IP group (default IPGROUP_ANY)
  - `--dst <group>`: destination IP group (default IPGROUP_ANY)
  - `--schedule <name>`: time range (default Any)
  - `--mode <mode>`: priority or only (default priority)
  - `--comment <text>`: description (at most 50 characters)
  - `--id <n>`: rule ID; a smaller ID takes effect first
  - `--disabled`: add the rule turned off
- `cli-anything-er8411 routes policy delete <rule>`: Delete a policy route. Affects which WAN carries traffic

### diag

Ping and traceroute run by the router, through a chosen WAN

- `cli-anything-er8411 diag ping <target>`: Ping a host from the router, optionally through one WAN
  - `--via <wan>`: interface to send through: wan1, WAN1, 1, or its label (default: the LAN, so the routing table chooses the WAN)
  - `--count <n>`: packets to send, 1-50 (default 4)
  - `--size <bytes>`: packet size, 4-1472 (default 64)
  - `--max-wait <seconds>`: stop the test after this long (default: 2 s per packet plus 20 s)
- `cli-anything-er8411 diag traceroute <target>`: Trace the route to a host from the router, optionally through one WAN
  - `--via <wan>`: interface to send through: wan1, WAN1, 1, or its label (default: the LAN, so the routing table chooses the WAN)
  - `--max-hops <n>`: maximum hops, 1-30 (default 20)
  - `--max-wait <seconds>`: stop the trace after this long (default: 3 s per hop plus 20 s)
- `cli-anything-er8411 diag ping-all <target>`: Ping a host through every WAN that is up, one after another, side by side
  - `--count <n>`: packets per WAN, 1-50 (default 4)
  - `--size <bytes>`: packet size, 4-1472 (default 64)
  - `--max-wait <seconds>`: stop each WAN's test after this long (default: 2 s per packet plus 20 s)

### audit

Check the multi-WAN failover setup against known requirements and bugs; list fixes as commands (changes nothing)

- `cli-anything-er8411 audit`: Check the multi-WAN failover setup against known requirements and bugs; list fixes as commands (changes nothing)
  - `--primary <wan>`: the WAN that should carry all traffic while it works (default: the first Link Backup rule's primary, else WAN1)

### firmware

Installed firmware, and which known failover fixes it lacks

- `cli-anything-er8411 firmware show`: Show the installed firmware version, build and hardware version
- `cli-anything-er8411 firmware check`: Compare the installed firmware with the known releases: missing failover fixes and the upgrade path

### watch

Poll WAN state and log every change (link, online detection, default route); `watch history` reads the router's log

- `cli-anything-er8411 watch`: Poll WAN state and log every change (link, online detection, default route); `watch history` reads the router's log
  - `--interval <seconds>`: seconds between polls (default 5, minimum 2) (default: 5)
  - `--duration <seconds>`: stop after this many seconds (default: until Ctrl+C)
  - `--log <path>`: append events to this JSON Lines file (default: watch.jsonl in the state directory)
  - `--primary <wan>`: the WAN whose failover and failback are timed (default: the first Link Backup rule's primary, else WAN1)
- `cli-anything-er8411 watch history`: WAN events from the router's own log (up/down, online/offline, DHCP), with web logins and logouts
  - `--since <time>`: only events after this router time: "YYYY-MM-DD HH:MM", "HH:MM" (today), or 30m, 2h, 1d
  - `--limit <n>`: events to show at most, newest kept (default 100) (default: 100)
  - `--max-pages <n>`: pages of 500 log lines to read at most (default 40) (default: 40)
  - `--renewals`: include DHCP lease renewals (left out by default; a DHCP WAN renews every few minutes)
  - `--no-web`: leave out web logins and logouts

### logs

The router's system log and log settings

- `cli-anything-er8411 logs show`: Show the newest log lines, optionally of some types or levels only
  - `--limit <n>`: lines to show (default 50) (default: 50)
  - `--type <types>`: only these types, comma-separated, as the log names them (WEB, DHCP_CLIENT, ...)
  - `--level <level>`: only this level and more severe ones (EMERGENCY, ALERT, CRITICAL, ERROR, WARNING, NOTICE, INFO, DEBUG)
  - `--max-pages <n>`: pages of 50 lines to read at most while filtering (default 20) (default: 20)
- `cli-anything-er8411 logs settings`: Show the log settings: severity and module filters, remote log server

### api

Every endpoint of the router's API: list, show, get, set, add, delete, call, probe

- `cli-anything-er8411 api list`: List the catalogued endpoints
  - `--search <text>`: only endpoints whose module, form, menu path or page contains this text
  - `--module <module>`: only this module
- `cli-anything-er8411 api show <module> <form>`: Show one catalogued endpoint: menu path, pages, methods, fields
- `cli-anything-er8411 api get <module> <form>`: Read an endpoint (method get); works for endpoints missing from the catalog
  - `--params <json>`: params to send with get, as JSON
- `cli-anything-er8411 api call <module> <form> <method>`: Send any method to an endpoint; any method other than get counts as a change
  - `--params <json>`: params, as JSON
- `cli-anything-er8411 api set <module> <form>`: Change fields of a record: reads it, merges the changes, shows the diff, sends the whole record, reads it back
  - `--field <key=value>`: a field to change (repeatable); the value takes the field's current type (default: )
  - `--params <json>`: a JSON object merged into the record (may add keys); --field is applied after it
  - `--get-params <json>`: params for the get that reads the current record
- `cli-anything-er8411 api add <module> <form>`: Add an entry to a list endpoint
  - `--params <json>`: the new entry, as a JSON object
  - `--field <key=value>`: a field of the new entry (repeatable; values are strings) (default: )
  - `--index <n>`: the index sent with the entry (default: 0)
- `cli-anything-er8411 api delete <module> <form>`: Delete an entry from a list endpoint
  - `--key <key>`: the entry's key (as the web interface sends it)
  - `--index <n>`: the entry's index
  - `--extra-key <value>`: extraKey, for endpoints that need it
- `cli-anything-er8411 api probe`: Call get on every catalogued endpoint that the web interface reads, and report which answer (read-only)
  - `--module <module>`: only this module
  - `--search <text>`: only endpoints whose module, form or menu path contains this text

## Examples

### Audit the multi-WAN setup

Check the configuration for problems; run this first.

```bash
cli-anything-er8411 --json audit
```

### List the WAN ports

Show each WAN port's state.

```bash
cli-anything-er8411 --json wan list
```

### See which WAN carries traffic

Show the WAN connections that currently carry routed traffic.

```bash
cli-anything-er8411 --json wan active
```

### Watch WAN state

Poll WAN state and log each change, to time a failover.

```bash
cli-anything-er8411 watch
```

### Check the firmware

Show the installed version and which known failover fixes it lacks.

```bash
cli-anything-er8411 firmware
```

### Browse the endpoint catalog

List every endpoint the web interface uses.

```bash
cli-anything-er8411 --json api list
```

### Preview a change

Print the request without sending it.

```bash
cli-anything-er8411 --dry-run wan disable WAN1
```

### Interactive REPL session

With no command, the CLI opens a REPL.

```bash
cli-anything-er8411
# Type help for commands, quit to leave
```

## State Management

- **Login**: the token and cookie are cached in a file in the user's state directory, so later commands do not log in again. A token the router rejects causes exactly one fresh login.
- **No project files**: each change goes straight to the router, and the CLI reads the record back and reports whether it took effect.

## Output Formats

- **Human-readable** (default): tables and text.
- **Machine-readable** (`--json`): one JSON document per command on stdout.

```json
{ "ok": true, "data": {} }
{ "ok": false, "error": { "type": "usage", "message": "..." } }
```

## For AI Agents

1. **Always use `--json`** for parseable output. Success is `{ "ok": true, "data": ... }`; failure is `{ "ok": false, "error": ... }`.
2. **Check the exit code**: 0 success; 1 router or API error (network, timeout, TLS, an `error_code` other than 0); 2 usage error, missing settings, or the router refused the login; 3 `audit` found at least one finding of severity `problem` (the result is still printed).
3. **Preview changes with `--dry-run`**, which prints the request without sending it.
4. **Pass `--yes` for any change under `--json`** (or piped input): without it the CLI cannot ask for confirmation and refuses.
5. **Never retry a refused login.** A wrong login counts toward an account lockout on the router. On exit code 2 with error type `login_refused`, stop and report; do not loop.

### Multi-WAN workflow

- Start with `audit`: it reads the whole multi-WAN setup and lists each problem with the commands that fix it. It exits 3 while any `problem` finding remains.
- Run `wan list` to see every WAN port and its state, then `wan active` to see which WAN holds the default route now.
- Run `firmware check` to see which known failover fixes the installed version lacks, before blaming the configuration.
- Read `balance`, `detect` and `routes` before changing anything: Online Detection decides when a WAN counts as down; load balancing, Link Backup and routes decide where traffic goes.
- To measure a failover, run `watch` while the primary fails and recovers; `watch history` rebuilds past WAN events from the router's log, with web logins interleaved.
- For anything the curated groups do not cover, `api list` shows the endpoint catalog; read with `api get`, change with `api set` (use `--dry-run` first).

## More Information

- Full documentation: ER8411.md and README.md in the package
- Method: CLI-Anything, https://github.com/HKUDS/CLI-Anything

## Version

0.1.0
