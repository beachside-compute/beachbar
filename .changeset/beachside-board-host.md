---
"@beachside/beachbar": minor
---

Prepare the CLI to run as `beachside board`. `watch` is now `tui` (and `watch navigate` is `tui navigate`). OpenTUI is an optional dependency, loaded only by the interactive tui, so `--omit=optional` installs, headless sandboxes and CI run every other command and `tui --once`. `run()` takes options: `commandPrefix` spells help, hints and errors for a host CLI, `config` replaces the config file, and `watchScopeKey` lets a host that mints a token per run find its running tui. `relaunchForFfi()` passes the host's environment to the child and is exported, so a host can relaunch before minting a token. `mcp <agent>` mints that agent a token and prints a ready `.mcp.json`. The Rex pack runs the CLI it was installed by.
