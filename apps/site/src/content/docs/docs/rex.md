---
title: Rex actions
description: Add beachbar actions to Rex's command palette.
---

```sh
beachbar integrations add rex
```

(CLI 0.3.0 and later) adds beachbar actions to [Rex](https://www.superlogical.com/rex)'s command palette: watch the board in a split, reply to a waiting ping, open a task's thread, add a task, and post a note.

It writes `beachbar.lua` beside Rex's `init.lua` (from `REX_CONFIG`, or Rex's default `~/.config/rex/init.lua`), adds one `require("beachbar")` line, checks the config and reloads Rex. In a terminal it asks for the path when `REX_CONFIG` is unset; `--config` answers for scripts.

```sh
beachbar integrations ls       # what is installed
beachbar integrations rm rex   # undo it
```

The pack is [`integrations/rex/beachbar.lua`](https://github.com/beachside-compute/beachbar/blob/main/integrations/rex/beachbar.lua). Its header lists its settings (the `beachbar` path, a saved board, extra environment) and how to bind an action to a key.
