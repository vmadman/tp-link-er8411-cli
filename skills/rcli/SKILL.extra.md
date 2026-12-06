### Multi-WAN workflow

- Start with `audit`: it reads the whole multi-WAN setup and lists each problem with the commands that fix it. It exits 3 while any `problem` finding remains.
- Run `wan list` to see every WAN port and its state, then `wan active` to see which WAN holds the default route now.
- A WAN can be named by its user-set name (the WAN page's Host Name, DHCP only): `ping --via cable` works, and prints what it resolved to. In `--json`, `alias` (string or `null`) sits next to each WAN id (`*_alias` or `*_aliases` next to other WAN fields and lists). Scripts should still pass the canonical id (`WAN5`): a name can change, and a name two WANs share is refused.
- Run `firmware check` to see which known failover fixes the installed version lacks, before blaming the configuration.
- Read `balance`, `detect` and `routes` before changing anything: Online Detection decides when a WAN counts as down; load balancing, Link Backup and routes decide where traffic goes.
- To check each WAN reaches the internet, run `ping` (no target needed): one row per WAN, down ones included; `trace --via <wan>` shows the path through one WAN.
- To measure a failover, run `watch` while the primary fails and recovers; `watch history` rebuilds past WAN events from the router's log, with web logins interleaved.
- For anything the curated groups do not cover, `api list` shows the endpoint catalog; read with `api get`, change with `api set` (use `--dry-run` first).
