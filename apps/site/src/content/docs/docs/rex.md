---
title: Rex actions
description: Add beachbar actions to Rex's command palette.
---

```sh
beachbar integrations add rex
```

(CLI 0.3.0 and later) adds beachbar actions to [Rex](https://www.superlogical.com/rex)'s command palette. **Watch the board** brings the interactive watch to the front. **Open a task** lets you open its live thread in the watch, reply from the palette, take an available task, or mark a task you hold done or release it. Owners and leads can choose **Completed tasks…** to reopen a task. Both actions reuse a watch for the same board and identity in the Rex session when available, and open a split otherwise. You can also reply to a waiting ping, add a task, or post a note.

It writes `beachbar.lua` beside Rex's `init.lua` (from `REX_CONFIG`, or Rex's default `~/.config/rex/init.lua`) and adds one `require("beachbar")` line. When the Rex CLI is available, Beachbar checks the config and reloads Rex. If the check fails, Beachbar restores the previous files. In a terminal it asks for the path when `REX_CONFIG` is unset. Use `--config` to pass the path in scripts.

```sh
beachbar integrations ls       # what is installed
beachbar integrations rm rex   # undo it
```

Pass an argument to open a task's live thread or post a note directly. With the argument omitted, Rex opens the palette prompt. In a live thread, press Esc to return to the board.

```sh
rex do beachbar_tasks id=42
rex do beachbar_post 'text=The review is ready.'
```

Pane reuse is available on macOS and Linux. Restart a watch launched before this version to enable navigation from the palette. Local pane navigation trusts processes running as the same OS user. Run untrusted agents under a different OS user to isolate them from the watch.

The pack is [`integrations/rex/beachbar.lua`](https://github.com/beachside-compute/beachbar/blob/main/integrations/rex/beachbar.lua). Its header lists its settings (the `beachbar` path, a saved board, extra environment) and how to bind an action to a key.
