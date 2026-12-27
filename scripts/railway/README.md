# Railway GitHub deployment

`.railway/railway.ts` creates every code service and connects it to `NarukeAlpha/ProjectTrishula` on `master`. It is the canonical source for roots, Dockerfile builders, watch paths, health checks, and restart policies. `connect-github.sh` configures safe variable references only after it confirms that the live IaC has zero drift.

Run it after the repository has been pushed:

```sh
railway config plan
railway config apply
bash scripts/railway/connect-github.sh
```

Review the plan before applying it. The checked-in IaC preserves existing Railway variables without putting their values in Git. The variable script generates missing credentials through standard input so they do not appear in process arguments, then starts fresh source deployments. Railway then builds only the services whose watch paths match each later GitHub push.

Install and authenticate the Railway CLI first. The pinned `railway` npm dependency is the typed IaC SDK, not the CLI executable.

The script leaves `DISCORD_BOT_TOKEN` unset. Add that value in the Railway Discord service. It preserves Pi's broker mode and keeps live trading disabled.

For Robinhood reads, set `BROKER_MODE=robinhood` on Pi and use `http://127.0.0.1:8787/callback` for `ROBINHOOD_OAUTH_REDIRECT_URI`. Preserve the existing `PI_CREDENTIAL_ENCRYPTION_KEY` and key version. The user signs in with Robinhood and pastes the full redirect URL into the signed-in app.

Keep `BOUND_ACTOR_ID` for the single-owner deployment. When sharing Pi across multiple allowed WorkOS users, set `MULTI_ACTOR_ENABLED=true` on Pi and pass the private `EXECUTION_BASE_URL` from the backend to `convex-functions`. The deployer syncs this variable to Convex when set. To restore per-owner DNS routing, remove the override from both the deployer and the Convex function environment.

The `convex-functions` service derives a short-lived admin key from Railway's existing Convex instance secret during each deploy. It syncs the allowlisted WorkOS and service variables, the execution DNS suffix, the newspaper owner binding and the private Discord address. It then pushes the function package, clears the key from its process environment and exposes `/health`. Railway can put this service to sleep after deployment. Avoid continuous health probes that would wake the deployer.

Before deploying the new function package, set the `convex-functions` references `DISCORD_GATEWAY_HOST` to `discord.RAILWAY_PRIVATE_DOMAIN` and `DISCORD_GATEWAY_PORT` to `discord.PORT`. Keep `MARKET_RESEARCH_OWNER_ID` bound to `pi.BOUND_ACTOR_ID` and `EXECUTION_PRIVATE_DOMAIN_SUFFIX` bound to the backend variable. The wake endpoint uses the existing Discord gateway secret. The checked-in plan enables sleep on the deployer and preserves the existing service limits and sleep settings.

After rollout, verify that the deployer reaches `SUCCESS` and later `SLEEPING`. Check a quiet period after the initial backoff. With default settings, expect one channel sync, one queue check and one publication check per 15 minutes. Compare Convex CPU, isolate restart counts and Postgres checkpoint distances with the same time window before rollout. The backend still runs minutely jobs and uses Postgres, so its sleep and memory savings are uncertain.

Run `node scripts/railway/readiness.mjs` to check service versions and credential connections without printing secret values. Pass `--expected-commit FULL_GIT_COMMIT` after release to verify the deployed revision on every application service.
