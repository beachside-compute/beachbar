# Working in this repository

## Toolchain

- Bun 1.4.4 (pinned in `packageManager`); install with `bun install --frozen-lockfile`.
- TypeScript 5.9, strict, ESM only, extensionless relative imports.
- Lint with `bun run lint` (oxlint with correctness errors and the anti-slop plugin in `tools/oxlint/anti-slop`, every rule an error). Format with `bun run format` (oxfmt, 100 columns, double quotes, semicolons, trailing commas).
- Run `bash scripts/setup-hooks.sh` once after cloning: the pre-commit hook scans staged changes with gitleaks.

## Layout and boundaries

- `packages/protocol`: zod schemas for every command (`BoardCommand`), model and error, plus the text formatters the CLI and MCP share. Decode external input here, at the boundary, never with `typeof`.
- `packages/service/src/core`: the board itself, written against a small synchronous `Store` interface. It knows nothing about Cloudflare. Every command runs in one transaction.
- `packages/service/src/*-object.ts`: thin Durable Object wrappers. `http.ts` and `mcp.ts` decode requests into `BoardCommand` and call the board over RPC.
- `packages/cli`: the `beachbar` command. Human output by default, `--json` for one JSON document, every result ends with `next:` lines, it never prompts.

## Rules that are easy to break

- No timers in Durable Objects, and one alarm only: the board cleanup alarm. It fires at most once a day, is set only while a message under a retention plan or a revoked or expired token is waiting to be removed, and does not set itself again once nothing is left, so idle boards never wake. Retention is also enforced at read time, so expired messages vanish before cleanup runs. Other work that depends on time is evaluated when someone next calls (stale tasks on take, presence on read, token expiry on use, log trimming during writes). Add no other alarms.
- The board object makes no outbound requests, and hibernating WebSockets must stay hibernatable.
- Every read path goes through the one visibility check (`canSee` and `visible` in `core/board.ts`). A new query that returns messages, tasks or events must use it.
- Tokens never appear in URLs, logs or error messages.
- Object names are tenant-scoped (`env.ts`). Keep the default tenant's stored object names unchanged.
- Tests use real interfaces and injectable fakes (`src/testing`); module mocking is banned by lint.

## Tests

- `bun test packages/service` runs the board's unit tests against `bun:sqlite`.
- `bun test packages/cli` starts the real Worker with `wrangler dev` and drives it through the CLI and the official MCP client.
- `bun run package:smoke` packs the CLI, installs the tarball with npm and runs it under Node.

Run the tests your change needs; CI runs everything.
