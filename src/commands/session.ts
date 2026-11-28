// `session`: the cached login (ER8411.md, "State").
import type { Command } from "commander";
import { describeSettings } from "../core/config.ts";
import type { Runtime } from "../core/runtime.ts";

export function registerSession(program: Command, rt: Runtime): void {
  const session = program.command("session").description("Log in, log out, and show the cached login token");

  session
    .command("login")
    .description("Log in (one attempt, never retried) and cache the token")
    .action(
      rt.action(async (ctx) => {
        const client = ctx.client();
        const s = await client.login();
        const data = { logged_in: true, url: client.settings.url, username: client.settings.username, logged_in_at: s.loggedInAt };
        ctx.out.result(data, () => ctx.out.success(`Logged in to ${data.url} as ${data.username}`));
      }),
    );

  session
    .command("logout")
    .description("Log out and delete the cached token")
    .action(
      rt.action(async (ctx) => {
        const client = ctx.client();
        const had = await client.logout();
        ctx.out.result({ logged_out: had }, () => (had ? ctx.out.success("Logged out") : ctx.out.info("No cached login; nothing to log out")));
      }),
    );

  session
    .command("status")
    .description("Show the settings in use and whether a login token is cached (does not contact the router)")
    .action(
      rt.action(async (ctx) => {
        const client = ctx.client();
        const s = client.currentSession();
        const data = {
          settings: describeSettings(client.settings),
          cached_login: Boolean(s),
          logged_in_at: s?.loggedInAt ?? null,
          cache_file: client.store?.file ?? null,
        };
        ctx.out.result(data, () => {
          const st = data.settings;
          ctx.out.skin.statusBlock(
            {
              Router: `${String(st.url)} (from ${client.settings.sources.url})`,
              Username: `${String(st.username)} (from ${client.settings.sources.username})`,
              Password: `${String(st.password)}${client.settings.password ? ` (from ${client.settings.sources.password})` : ""}`,
              "Verify TLS": `${String(st.verify_tls)} (from ${client.settings.sources.verifyTls})`,
              "Cached login": s ? `yes, since ${s.loggedInAt}` : "no",
              "Cache file": data.cache_file ?? "",
            },
            "Session",
          );
        });
      }),
    );
}
