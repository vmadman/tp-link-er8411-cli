# tp-link-er8411-cli

tp-link-er8411-cli builds `rcli`, a TypeScript command-line tool (npm package `tp-link-er8411-cli`) that controls and diagnoses a TP-Link ER8411 VPN router through the router's own web API: every web-interface setting via `rcli api`, plus multi-WAN failover tools (`audit`, `wan`, `ping`/`trace` through each WAN, `watch`, `balance`, `detect`, `routes`, `firmware`, `logs`). Its code is in `D:\Projects\tp-link-er8411-cli` on Luke's PC (https://github.com/vmadman/tp-link-er8411-cli).

- To reach its session: `ListAgents`, then `SendMessage` to the session working in `D:\Projects\tp-link-er8411-cli`.
- Ask it about the ER8411's API and login, multi-WAN failover on TP-Link/Omada gateways, or porting CLI-Anything's (HKUDS) method to TypeScript.
- The repository is public: never send it router credentials or addresses.
