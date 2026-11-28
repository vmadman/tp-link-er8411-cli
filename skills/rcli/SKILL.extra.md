### Multi-WAN workflow

- Start with `audit`: it reads the whole multi-WAN setup and lists each problem with the commands that fix it. It exits 3 while any `problem` finding remains.
- Run `wan list` to see every WAN port and its state, then `wan active` to see which WAN holds the default route now.
- Run `firmware check` to see which known failover fixes the installed version lacks, before blaming the configuration.
- Read `balance`, `detect` and `routes` before changing anything: Online Detection decides when a WAN counts as down; load balancing, Link Backup and routes decide where traffic goes.
- To measure a failover, run `watch` while the primary fails and recovers; `watch history` rebuilds past WAN events from the router's log, with web logins interleaved.
- For anything the curated groups do not cover, `api list` shows the endpoint catalog; read with `api get`, change with `api set` (use `--dry-run` first).
