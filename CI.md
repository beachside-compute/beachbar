# Continuous integration and releases

The [CI workflow](.github/workflows/ci.yml) runs on every pull request and on `main`.

| Job       | Coverage                                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `quality` | Locked install, `oxlint` with the anti-slop rules, `oxfmt --check`.                                                                           |
| `check`   | `tsc` for the protocol, service (Workers types and test types) and CLI packages.                                                              |
| `test`    | Board unit tests on `bun:sqlite`, and end-to-end tests that start the Worker with `wrangler dev` and use the CLI and the official MCP client. |
| `package` | Packs `@beachside/beachbar`, installs the tarball with npm under Node 22 and runs it; bundles the Worker with `wrangler deploy --dry-run`.    |
| `site`    | `astro check` and `astro build` for beachbar.ai (`apps/site`).                                                                                |
| `secrets` | gitleaks over the pushed commits, with `.gitleaks.toml`.                                                                                      |
| `verify`  | Requires every job above to succeed. This is the required status check.                                                                       |

## Site

`apps/site` is beachbar.ai: the landing page and the docs (Astro and Starlight). The CLI reference is generated from `beachbar schema`, and the skill and HTTP pages render `skills/beachbar/SKILL.md` and `specs/http-api.md`, so they never drift. [Deploy site](.github/workflows/site-deploy.yml) builds it and runs `wrangler deploy` on every push to `main` that touches those sources. It needs `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the `production` environment, and the `beachbar.ai` zone in that Cloudflare account. Locally: `bun run site:dev`.

## Releases

- Every user-visible change to `@beachside/beachbar` gets a changeset (`bun run changeset`).
- On `main`, [Prepare package versions](.github/workflows/version-prepare.yml) opens or updates the version PR.
- Merging the version PR changes `packages/cli/package.json`, which runs [Release npm package](.github/workflows/release-npm.yml): it qualifies the tree, packs the tarball with `bun pm pack`, publishes with npm trusted publishing (OIDC, no token) from the protected `npm` environment, and tags `v<version>`.
- Before the first release PR merges, an owner publishes the 0.0.0 placeholder and configures the trusted publisher: `bun run release:bootstrap publish`, then `bun run release:bootstrap trust`. `npm trust` only accepts packages that exist.
- A manual dispatch defaults to a dry run that qualifies and packs without publishing.
