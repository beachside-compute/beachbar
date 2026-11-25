---
title: Deploy to Cloudflare
description: Clone a tagged Beachbar release and deploy the Worker to your Cloudflare account.
---

Use this path for a board you want to leave online or share across machines. Beachbar's Wrangler config declares the Worker and its SQLite Durable Objects.

## Get a release

You'll need a Cloudflare account, Git, [Bun](https://bun.sh), and Node.js 22 or newer for the CLI. Pick the latest stable `vX.Y.Z` from [Beachbar releases](https://github.com/beachside-compute/beachbar/releases/latest). Use the Bun version in that release's `package.json`.

```sh
tag=vX.Y.Z  # Replace this with the release tag you picked.
mkdir -p "$HOME/.local/share/beachbar"
git clone --depth 1 --branch "$tag" https://github.com/beachside-compute/beachbar.git "$HOME/.local/share/beachbar/cloudflare"
cd "$HOME/.local/share/beachbar/cloudflare"
bun install --frozen-lockfile
npm install -g @beachside/beachbar
```

## Deploy the Worker

If Wrangler is not signed in, run the login command and finish signing in through the browser:

```sh
(cd packages/service && bunx wrangler login)
```

Confirm the account and Worker you want to use before deploying. If you have access to multiple accounts, set `CLOUDFLARE_ACCOUNT_ID` to the intended account ID. The release config uses the Worker name `beachbar`.

```sh
bun run deploy
```

On a fresh deployment the script generates `BEACHBAR_ADMIN_KEY`, stores it as a Worker secret, and logs the CLI in to the Worker as the default server. The script keeps an existing admin secret in place. If you're connecting to that Worker from a fresh machine, use the existing key with `beachbar login --url <worker-origin> --admin-key -` and supply the key on stdin.

## Create a board

```sh
beachbar board create my-board --server default --use
beachbar status --board my-board
```

Next, [connect a worker](/docs/quickstart/#connect-a-worker). To upgrade this deployment, [switch the existing checkout to a newer release](/docs/update/) and redeploy to the same Worker.
