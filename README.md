# github-bot

The `liblaf-settings` GitHub App initializes new `liblaf` repositories from [liblaf/.github](https://github.com/liblaf/.github). The [Worker](src/worker.ts) handles GitHub webhooks and a weekly Cron Trigger. It starts a [Cloudflare Workflow](src/index.ts) per repository. Both Cloudflare resources are named `github-bot`. Sync uses the GitHub API directly and works with GitHub Actions disabled.

Manual and weekly syncs also apply [labels.yaml](https://github.com/liblaf/.github/blob/main/.github/labels.yaml) to `liblaf/.github` itself. All other settings on the source repository stay untouched.

## Weekly sync

Every Sunday at 00:00 UTC (08:00 Singapore time), the [Cron Trigger](wrangler.toml) applies the same changes as `reconcile-all` with `dry_run=false`. The Worker looks up the App installation on the `liblaf` account. Eligible repositories start 10 seconds apart to spread out GitHub API requests. See the [sync policy](docs/settings.md) for repository exclusions and secret handling.

The weekly parent Workflow uses `bulk-weekly-YYYY-MM-DD` with the scheduled UTC date. Each repository, including `liblaf/github-bot`, gets its own `weekly-YYYY-MM-DD-<repository-id>` instance. To sync before the next run, use a manual dispatch.

## Manual sync

Send `repository_dispatch` as the account owner. Replace `REPO` with the target name. The caller needs Contents write access on the receiving repository.

```sh
# Preview a single repository.
gh api --method POST repos/liblaf/REPO/dispatches -f event_type=reconcile

# Apply the changes.
gh api --method POST repos/liblaf/REPO/dispatches -f event_type=reconcile -F 'client_payload[dry_run]=false'

# Preview all eligible repositories in the installation.
gh api --method POST repos/liblaf/github-bot/dispatches -f event_type=reconcile-all
```

Both events default to preview. Only a boolean `dry_run=false` enables writes. A preview lists proposed changes without testing write access or private keys. Only `liblaf/github-bot` accepts `reconcile-all`.

GitHub's HTTP 204 confirms receipt. Check the Workflow for the result.

```sh
bunx wrangler workflows instances describe github-bot latest
```

New repository instance IDs are `init-<repository-id>`. Manual sync uses `<delivery-id>-<repository-id>` for each repository. The `reconcile-all` parent uses `bulk-<delivery-id>` and returns the number of targets submitted. Each child reports its own result.

If submission fails, redeliver the webhook from the App settings. Cloudflare deduplicates retained instance IDs. The Worker skips creation events older than 24 hours. After a failed sync, correct the cause and dispatch a new preview. Successful steps stay applied.

## Deployment

1. Install the private GitHub App on **All repositories** under `liblaf`. Grant **read** access to Metadata, Contents and Actions, and **read and write** access to Administration, Environments, Issues and Pages. Subscribe to **Repository** and **Repository dispatch**.
2. Manage `APP_CLIENT_ID` and required secret names in [wrangler.toml](wrangler.toml). Set the three secret values below in **github-bot → Settings → Variables and Secrets**. Cloudflare Workers Builds deploys on a push to the production branch. Wrangler [checks that each required secret exists](https://developers.cloudflare.com/workers/configuration/secrets/#validate-secrets-before-deploy) during deployment.
3. Configure JSON webhooks at the Worker URL under `/api/github/webhooks`. Use the same webhook secret in both services. The Worker reads the installation ID from the signed event.

| Secret                | Value                                                     |
| --------------------- | --------------------------------------------------------- |
| `APP_PRIVATE_KEY`     | Signing key of `liblaf-settings`                          |
| `WEBHOOK_SECRET`      | GitHub webhook secret                                     |
| `BOT_APP_PRIVATE_KEY` | Key of the separate bot identified by `bot/APP_CLIENT_ID` |

## Development

```sh
bun install --frozen-lockfile
bun run check
```

The check runs formatting, lint, type checking, tests, package build and a Wrangler deployment dry run. For local development, copy [.dev.vars.example](.dev.vars.example) to `.dev.vars` and run `bun run dev`. With live credentials the local Worker can change GitHub repositories.
