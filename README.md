# tp-link-er8411-cli

A command-line tool for the TP-Link ER8411 VPN router. It does what the router's web interface does,
and adds diagnostics for routers with more than one internet connection (multi-WAN).

- The `api` group reaches every setting the web interface has.
- Curated commands cover multi-WAN failover: `audit`, `wan`, `balance`, `detect`, `routes`, `ping`, `trace`,
  `watch`, `firmware` and `logs`.

It is written in TypeScript. It installs the command `rcli`.

Not affiliated with TP-Link. See [Disclaimer](#disclaimer).

## Install

You need:

- A reachable ER8411 and an admin account on it.
- Node.js 22.18 or newer.

From npm (the package is not published yet):

```bash
npm install -g tp-link-er8411-cli
```

From source:

```bash
git clone https://github.com/vmadman/tp-link-er8411-cli.git
cd tp-link-er8411-cli
npm install
npm run build
npm link
```

`npm link` puts `rcli` on your PATH, pointing at this checkout's `dist/`. While you change the
source, keep `npm run dev` running: it rebuilds `dist/` on every save, so `rcli` always runs the
current code.

## Configure

Copy `.env.local.example` to `.env.local` and fill it in. `.env.local` is gitignored; never commit it.

- `ER8411_URL` (`string`): the router's web address. The factory default is `https://192.168.0.1`.
- `ER8411_USERNAME` (`string`): the web interface login, usually `admin`.
- `ER8411_PASSWORD` (`string`): the password. Keep it in `.env.local` or the environment, never on the
  command line.
- `ER8411_VERIFY_TLS` (`boolean`): `true` or `false`. The router has a self-signed certificate, so
  most setups need `false` (the `--insecure` flag does the same for one command).
- `ER8411_TIMEOUT` (`number = 20`): seconds to wait for each answer.

Settings are read from these places, highest priority first:

1. Command-line flags.
2. `ER8411_*` environment variables.
3. The file named by `--env-file`.
4. `./.env.local`.
5. `<config dir>/rcli/.env`: `~/.config/rcli/.env` on Linux and macOS,
   `%APPDATA%\rcli\.env` on Windows. Put your settings here to use `rcli` from any
   folder; `./.env.local` only applies in the folder that holds it.

## Quick start

```bash
rcli audit                     # check the multi-WAN setup; changes nothing
rcli wan list                  # every WAN: link, address, gateway, online state
rcli wan active                # which WANs hold default routes now
rcli ping                      # ping a well-known address through every WAN that is up
rcli watch                     # log every link, detection and route change (Ctrl+C to stop)
rcli                           # no arguments: interactive REPL
rcli --json wan list           # one JSON document, for scripts and agents
```

Command groups:

- `session`: log in and out, show the cached login.
- `info`: model, firmware, uptime, CPU, memory.
- `wan`, `balance`, `detect`, `routes`: WAN state, load balancing and Link Backup, Online Detection,
  static and policy routes.
- `ping`, `trace`: ping and traceroute run by the router, through every WAN that is up, one WAN
  (`--via wan1`), or the WAN the routing table picks (`--via auto`). Without a target, one of ten
  well-known public addresses is picked at random.
- `audit`, `firmware`, `watch`, `logs`: checks, firmware status, failover timing, the router's log.
- `api`: every endpoint of the web interface (`list`, `show`, `get`, `set`, `add`, `delete`, `call`,
  `probe`).

A WAN can be given as `wan1`, `WAN1`, `1`, its port label (`"SFP+ WAN1"`) or its name. A WAN's
name is the "Host Name" set on the web interface's WAN page (DHCP WANs only), which the router also
sends to the ISP as the DHCP host name. Output shows it next to the WAN, for example `WAN5 (Cable)`,
and `--json` carries it as `alias` (`null` for a WAN without one). The CLI keeps the names for 5
minutes in `wan-aliases.json` in your state directory.

Run `rcli <group> --help` for the options of each. [ER8411.md](ER8411.md) describes how the router's
API works and how the commands map onto it.

## Safety

- `--dry-run` prints the request a change would send, without sending it.
- Changes that can cut connectivity (WAN, balancing, detection, routes) ask for confirmation. Under
  `--json` or piped input the CLI cannot ask, so it refuses unless you pass `--yes`.
- After every write the CLI reads the record back and reports whether the change took effect.
- Each command makes one login attempt. A wrong password counts toward the router's account lockout,
  so the CLI never retries a refused login. If you get exit code 2 with `login_refused`, fix the
  password before running anything again.
- The login token is cached in a file in your state directory, so later commands do not log in again:
  `$XDG_STATE_HOME/rcli/` (default `~/.local/state/rcli/`), or
  `%LOCALAPPDATA%\rcli\` on Windows. The file is owner-only.
- If the router allows only one web session at a time, a login from this CLI may replace the session in
  your browser. This is not verified.

## Firmware

The endpoint catalog was built from the GPL firmware source for version 1.3.2. Older firmware lacks
some endpoints, so a few commands answer errors there. `rcli api probe` reads every catalogued
endpoint (read-only) and shows which ones your router answers. `rcli firmware check` lists the known
failover fixes your version lacks.

## For AI agents

- The command reference is [skills/rcli/SKILL.md](skills/rcli/SKILL.md).
- Pass `--json`. Success prints `{ "ok": true, "data": ... }`; failure prints
  `{ "ok": false, "error": { "type": "...", "message": "..." } }`.
- Exit codes:
  - `0`: success.
  - `1`: router or API error (network, timeout, TLS, an `error_code` other than 0).
  - `2`: usage error, missing settings, or the router refused the login.
  - `3`: `audit` ran and found at least one finding of severity `problem`. The result is still
    printed.
- Pass `--yes` for any change under `--json`, and use `--dry-run` first.
- Never retry exit code 2 with `login_refused`.

## Development

```bash
npm test          # unit tests; no router needed
npm run test:e2e  # end-to-end tests against a live router
npm run catalog <firmware webpages dir>
npm run skill     # regenerate SKILL.md
```

- `npm run test:e2e` needs a router configured as above. It reads settings and sends one diagnostic
  ping; it changes no setting. It fails, rather than skips, when no router is configured. Set
  `RCLI_FORCE_INSTALLED=1` to make the tests use the installed command.
- `npm run catalog` rebuilds `src/catalog/endpoints.json` from the `www/webpages` directory of the GPL
  firmware source: https://github.com/kelemvor4/er8411
- `npm run skill` regenerates `skills/rcli/SKILL.md` from the command definitions.

## Credits

- The login flow was worked out by [omada-gateway-client](https://github.com/Mahocke/omada-gateway-client)
  (MIT).
- The endpoint catalog comes from the GPL firmware source at https://github.com/kelemvor4/er8411.

## License

MIT. See [LICENSE](LICENSE).

## Disclaimer

This project is not affiliated with, endorsed by or supported by TP-Link. Changes to WAN, balancing,
detection and route settings can cut the router's connectivity; use `--dry-run` first and keep a way
to reach the router locally.
