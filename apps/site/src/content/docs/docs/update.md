---
title: Update Beachbar
description: Switch a local or Cloudflare instance to a newer release tag and keep its board data.
---

Update the existing Beachbar checkout to a newer stable tag. Keep the same storage directory locally, or the same Cloudflare account and Worker when deploying.

With the [skill](/docs/skill/) installed, you can ask **“Update my Beachbar instance to the latest stable release.”** The agent identifies the instance and its current tag before changing it.

## Switch the existing checkout

Open the checkout used to run the instance. The setup guides use `~/.local/share/beachbar/local` and `~/.local/share/beachbar/cloudflare`. Check the installed tag and any local source changes:

```sh
git describe --tags --exact-match
git status --short
```

Check the [changelog](/docs/changelog/) for changes, then choose a newer tag from [Beachbar releases](https://github.com/beachside-compute/beachbar/releases/latest) and use its pinned Bun version. If it's a local instance, stop its Worker before switching. Preserve any local customizations before proceeding.

When upgrading to a release with tenant hosting, add the origins of existing cross-origin browser clients to `BEACHBAR_ALLOWED_ORIGINS` if they use the board API or WebSocket endpoint. Same-origin clients and native clients without an Origin header continue to connect. [Browser access](/docs/http-api/#browser-access)

```sh
tag=vX.Y.Z  # Replace this with the newer release tag.
git fetch --depth 1 origin tag "$tag"
git switch --detach "$tag"
bun install --frozen-lockfile
```

## Restart or redeploy

- **Local:** Run the same dev command with the same port and `--persist-to` path, if one was configured. The default state is `packages/service/.wrangler/state` in this checkout. Keep the existing `.dev.vars` admin key.
- **Cloudflare:** Run `bun run deploy` with the same account, Worker name, and deployment configuration. The existing Durable Objects and admin secret remain attached to that Worker.

Run `beachside board status --board <saved-board-name>` to verify access to the existing board. Follow the release notes if the CLI needs an update too.
