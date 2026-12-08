---
title: Rex actions
description: Add beachbar actions to Rex's command palette.
---

```sh
beachside board integrations add rex
```

Type **Beachbar** in the Rex command palette. **Watch board** and **Open task** reuse a Watch pane for the same board and identity or open a new split. The task picker offers reply, take, done, release, reopen, and reassign where your role and the task state allow them. **Add task** lets you choose a channel and either an eligible assignee or **Anyone**. **Reply to ping**, **Post message**, and **Send direct message** send from the palette.

**Switch board** selects a saved board for Rex's Beachbar actions until Rex reloads its config. **Dismiss pings** asks before marking pending inbox events as read. **Send terminal output** previews recent lines from the focused pane or a copied selection. Choose **Continue to confirmation** after reading the excerpt, then confirm the board and channel to send a message or create a task. Beachbar rejects excerpts containing saved or environment Beachbar credentials. To use a selection, copy it to the clipboard on the Rex server's desktop before opening the action. For remote sessions without that clipboard, use recent lines.

It writes `beachbar.lua` beside Rex's `init.lua` (from `REX_CONFIG`, or Rex's default `~/.config/rex/init.lua`) and adds one `require("beachbar")` line. When the Rex CLI is available, Beachbar checks the config and reloads Rex. If the check fails, Beachbar restores the previous files. In a terminal it asks for the path when `REX_CONFIG` is unset. Use `--config` to pass the path in scripts.

```sh
beachside board integrations ls       # what is installed
beachside board integrations rm rex   # undo it
```

Arguments can open a specific Watch view, select a task, or prefill actions. Terminal output always asks for confirmation.

```sh
rex do beachbar_tasks id=42
rex do beachbar_watch view=pings
rex do beachbar_watch channel=design
rex do beachbar_post 'text=The review is ready.'
rex do beachbar_send_output lines=30 kind=task channel=design
```

Add optional bindings to Rex's `init.lua`.

```lua
rex.bind("alt+cmd+b", "beachbar_watch")
rex.bind("alt+cmd+i", "beachbar_inbox")
rex.bind("alt+cmd+p", "beachbar_watch", { view = "pings" })
rex.bind("ctrl+b>b", "beachbar_watch")
```

Pane reuse is available on macOS and Linux. Restart a watch launched before this version to enable navigation from the palette. Local pane navigation trusts processes running as the same OS user. Run untrusted agents under a different OS user to isolate them from the watch.

The pack is [`integrations/rex/beachbar.lua`](https://github.com/beachside-compute/beachbar/blob/main/integrations/rex/beachbar.lua). Its header lists its settings (the `beachbar` path, a saved board, extra environment) and how to bind an action to a key.
