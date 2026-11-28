# tp-link-er8411-cli

{% comment %}
Sous compiles this file, and every other file under `.sous/memories/`, into the
instructions your coding tool reads in every session. Edit it and run `sous build`.
{% endcomment -%}

## What This Project Is

A command-line tool that controls a TP-Link ER8411 VPN router: diagnostics, settings, and anything
else the router's web interface can do. It is built with CLI-Anything
(https://github.com/HKUDS/CLI-Anything), and the finished CLI is to be submitted to CLI-Anything's
cli-hub. Ruling by the user in an agent session (2026-11-27): "We will also want to submit this CLI,
when we're done, to the `cli-hub` to "pay it forward"."

## Goals

1. A CLI covering everything the ER8411 web interface does, plus diagnostics beyond it.
2. Generated with the CLI-Anything Claude Code plugin (`/cli-anything`), fed the GPL firmware source
   https://github.com/kelemvor4/er8411 (version 1.3.2), with every call checked against a live
   router. The user chose this path in an agent session (2026-11-27). The project also tests how well
   CLI-Anything works.
3. Submitted to cli-hub (https://clianything.cc/) as a registry-only pull request to
   https://github.com/HKUDS/CLI-Anything. CONTRIBUTING.md, "Option 2: Standalone repository", sets
   the requirements: installable package, `SKILL.md`, the project's own tests, and a registry entry.
4. Side goal: make CLI-Anything installable through Sous, which the user owns. Anything learned that
   helps goes in the task file's "Sous Packaging Notes" section.

## Router API Facts

- Prior art: https://github.com/Mahocke/omada-gateway-client (MIT; reuse with credit) has the
  reverse-engineered login. https://github.com/oskirby/omada-er8411-tools is GPL-2.0, so it is read
  for reference only and never copied.
- A wrong login answers `error_code 700` and counts toward an account lockout. Never retry a failed
  login in a loop; stop and report.
- The agent's own internet runs through the user's router. Never send the live router anything
  that could even potentially cut connectivity (WAN connect/disconnect, load balancing, Link Backup,
  Online Detection, routes, reboot, firmware); test those with `--dry-run` or the fake router.
  The router's current state is the user's deliberate setup. Ruling by the user (2026-11-28): "if
  you do anything that could even potentially cut your internet, everything stops (including you).
  I manually made the changes, it is how I set it, right now."
- Read-only tests against the live router need no asking. Ruling by the user (2026-11-28): "you're
  free to run as many non-mutating tests as you want". Any write, however harmless, still needs
  the user's approval.
- The command is `rcli`; the npm package is `tp-link-er8411-cli` (npm's `rcli` is taken). Ruling by
  the user (2026-11-28): "make the cli `rcli`.. no one wants to type that long shit."
- Each WAN's user-set name (the DHCP `hostname` in `interface_wan?form=wanconfig`) is shown wherever
  a WAN appears and accepted wherever a WAN is typed; it may be cached briefly. Ruling by the user
  (2026-11-28): "everywhere we practically can, we should show that hostname/alias/whatever, if it
  is available."
- Nothing a user sees (output, package, paths, README, SKILL.md) names CLI-Anything; only developer
  records (ER8411.md, TEST.md, the task file) do. Ruling by the user (2026-11-28): "There's no
  reason to mention `cli-anything` anywhere. What does it matter to a user that I used
  `cli-anything` to build the CLI tool?"

## The Repository Is Public

Ruling by the user in an agent session (2026-11-27): "This project's repo is PUBLIC, so we need to
be very careful about what we put into the repo. We also need to ensure that the app stays
portable".

- Credentials and router settings live only in `.env.local` (gitignored); `.env.local.example`
  documents every key with placeholder values.
- Never commit anything captured from the user's router: real IP addresses other than the factory
  default `192.168.0.1`, MAC addresses, serial numbers, hostnames, WAN details, VPN keys, logs, HAR
  files or response dumps. Test fixtures are scrubbed to placeholder values first.
- Nothing may depend on this machine: no absolute paths, no user names, no Windows-only code.
- Before every commit, review the staged diff for any of the above.
