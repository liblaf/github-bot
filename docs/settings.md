# Sync policy

[Repository selection](../src/jobs.ts) excludes forks, archived repositories and disabled repositories. The Worker checks the owner and repository IDs before applying changes. A manual single-repository sync targets the repository that received the event. `liblaf/github-bot` accepts `reconcile-all` and follows the same sync policy as other targets.

The source `liblaf/.github` skips initialization. Single-repository, bulk and weekly syncs run only the labels step for it. The installation token for this step is scoped to the source repository with Contents read and Issues write permissions.

## General

[General settings](../src/sync/repository.ts) follow the live values in `liblaf/.github`. Use this checklist to review the source.

- General > Features > ❌ Wikis
- General > Features > ✅ Sponsorships
- General > Features > ❌ Discussions
- General > Pull Requests > ❌ Allow merge commits
- General > Pull Requests > ✅ Allow squash merging
- General > Pull Requests > ❌ Allow rebase merging
- General > Pull Requests > ✅ Always suggest updating pull request branches
- General > Pull Requests > ✅ Allow auto-merge
- General > Pull Requests > ✅ Automatically delete head branches

## Rulesets and labels

- [Rulesets](../src/sync/rulesets.ts) match by target and name. Copy repository rules and bypass actors. New repository initialization only adds missing rulesets. Weekly sync and manual applies also update matching rulesets that differ. Active branch creation restrictions wait for the first push.
- [Labels](../src/sync/labels.ts) follow [labels.yaml](https://github.com/liblaf/.github/blob/main/.github/labels.yaml). Use a six-digit hex color. An exact name takes priority over aliases. A single matching alias is renamed in place. Multiple matching aliases without an exact name fail the step.
- Each sync deletes extra labels only when no issue or pull request uses them. Closed issues and closed or merged pull requests count as usage. A preview lists proposed deletions without applying them.

## Actions and Pages

[Actions and Pages](../src/sync/actions.ts) depend on repository visibility.

- Public repositories copy **Allow GitHub Actions to create and approve pull requests** from the source and keep their default token permissions.
- Private repositories disable GitHub Actions.
- Both use **GitHub Actions** as the Pages build source. Setting the source does not deploy a site or enable Actions. Private Pages availability depends on the GitHub plan. [A site from a private repository can be public](https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site).

## Environments

[Environment sync](../src/sync/environments.ts) skips empty environments and creates missing ones only when there is data to write. It updates variables, adds missing secrets and preserves existing secrets, extra data and deployment rules. New environments do not inherit reviewer or branch restrictions.

Every eligible repository except the source receives the mapped secrets. Anyone able to run a workflow in an unprotected environment may be able to use its credentials. GitHub only exposes secret names, so existing secrets require separate rotation.

The [Workflow](../src/index.ts) maps `BOT_APP_PRIVATE_KEY` to `bot/APP_PRIVATE_KEY`. It verifies the bot against the source environment's `APP_CLIENT_ID` and encrypts the value with the target environment's public key. The settings App's own signing key stays in the Worker.

For a new secret, map its exact environment and secret name in the Workflow. Add the binding name to `secrets.required` in [wrangler.toml](../wrangler.toml) and to [.dev.vars.example](../.dev.vars.example). Set the value in Cloudflare before deploying. Use uppercase `<ENV>_<SECRET>` with hyphens converted to underscores.
