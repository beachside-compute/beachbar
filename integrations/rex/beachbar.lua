-- beachbar actions for Rex (https://www.superlogical.com/rex).
--
-- Install: `beachbar integrations add rex` does the steps below and reloads Rex. By hand: copy
-- this file next to your Rex config (~/.config/rex/beachbar.lua), add
--   require("beachbar")
-- to ~/.config/rex/init.lua, and run `rex config reload`. Delete the file and the line to remove it.
--
-- Settings, after the require line if you need them:
--   local beachbar = require("beachbar")
--   beachbar.bin = "/opt/homebrew/bin/beachbar"   -- when Rex's PATH does not have beachbar
--   beachbar.board = "fix-auth"                   -- a saved board; default: the current one
--   beachbar.env = { BEACHBAR_CONFIG = "..." }     -- extra environment for beachbar
--
-- The actions appear in the command palette under "beachbar". Bind any of them to a key, e.g.
--   rex.bind("alt+cmd+b", "beachbar_watch")

local M = { bin = "beachbar", board = nil, env = nil }

local CATEGORY = "beachbar"

-- Runs beachbar with --json and returns its `data`, or raises its error message.
local function call(args, stdin)
  local argv = { M.bin, "--json" }

  if M.board ~= nil then
    table.insert(argv, "--board")
    table.insert(argv, M.board)
  end

  for _, arg in ipairs(args) do table.insert(argv, arg) end

  -- A Rex action has 30 seconds, and the task picker can run three commands.
  local result, err = rex.exec(argv, { env = M.env, stdin = stdin, timeout = 8 })

  if result == nil then error("cannot run " .. M.bin .. ": " .. tostring(err), 0) end
  if result.timed_out then error("beachbar " .. args[1] .. " timed out", 0) end

  local answer = rex.json.decode(result.stdout)

  if answer == nil then
    local reason = result.stderr ~= "" and result.stderr or ("exit " .. result.code)

    error("beachbar failed: " .. reason, 0)
  end

  if not answer.ok then error(answer.error.message, 0) end

  return answer.data
end

-- The shell command that runs beachbar with the configured board.
local function command(args)
  local words = { M.bin }

  if M.board ~= nil then
    table.insert(words, "--board")
    table.insert(words, M.board)
  end

  for _, arg in ipairs(args) do table.insert(words, arg) end

  local env = {}

  for name, value in pairs(M.env or {}) do
    table.insert(env, name .. "=" .. value)
  end

  if #env > 0 then
    table.insert(words, 1, "env")
    for index, entry in ipairs(env) do table.insert(words, 1 + index, entry) end
  end

  return words
end

-- Keep the invoking pane first, then the other panes in its tab, then the rest of the session.
local function watch_blocks(ctx)
  if ctx.block_id == nil then return {} end

  local view = rex.session.list_blocks{}

  if view == nil then return { ctx.block_id } end

  local window

  for _, block in ipairs(view.blocks) do
    if block.block_id == ctx.block_id then window = block.window_id end
  end

  local nearby = { ctx.block_id }
  local other = {}

  for _, block in ipairs(view.blocks) do
    if block.block_id ~= ctx.block_id and block.placement == "placed"
      and block.creator_name == "com.superlogical.terminal" then
      local candidates = block.window_id == window and nearby or other

      table.insert(candidates, block.block_id)
    end
  end

  for _, block_id in ipairs(other) do table.insert(nearby, block_id) end

  return nearby
end

-- Navigate a running watch for this board or open it beside the invoking pane.
local function watch(ctx, id)
  local args = { "watch" }
  local navigation = { "watch", "navigate" }

  if id ~= nil then
    if id < 1 then error("Thread ID must be positive", 0) end

    local target = string.format("#%.0f", id)

    table.insert(args, "--thread")
    table.insert(args, target)
    table.insert(navigation, "--thread")
    table.insert(navigation, target)
  end

  local blocks = watch_blocks(ctx)

  if #blocks > 0 then
    for _, block_id in ipairs(blocks) do table.insert(navigation, block_id) end

    local existing = call(navigation).blockId

    if existing ~= nil then
      local focused = rex.session.focus_block{ block_id = existing }

      if focused ~= nil then return { block_ids = { existing }, reused = true } end
    end
  end

  local opened, err = rex.session.new_split{
    anchor_id = ctx.block_id,
    direction = "horizontal",
    side = "after",
    focus = true,
    layout = rex.layout.block{
      flavor = "com.superlogical.terminal.shell",
      label = "Beachbar Watch",
      options = {
        command = command(args),
        shell = "none",
        exit = { on_completion = true },
      },
    },
  }

  if opened == nil then error(err, 0) end

  return opened
end

local function prompt(answer, reason, detail)
  if answer == nil and reason ~= "cancelled" then
    error("Rex prompt failed: " .. (detail or reason or "unknown error"), 0)
  end

  return answer
end

local function reply(id)
  local text = prompt(rex.ui.input{ title = "Reply to #" .. id, placeholder = "Your reply", confirm = "Send reply" })

  if text == nil or text:match("^%s*$") then return end

  local result = call({ "reply", "#" .. id, "-" }, text)

  return { message = result.message.id }
end

-- One line of a message or task, for a picker row.
local function line(text, width)
  local flat = (text or ""):gsub("%s+", " ")

  if #flat > width then return flat:sub(1, width - 1) .. "…" end

  return flat
end

local function thread_of(event)
  if event.message ~= nil then return event.message.root or event.message.id end

  if event.task ~= nil then return event.task.id end

  return nil
end

rex.action{
  name = "beachbar_watch",
  title = "beachbar: watch the board",
  description = "Focus the interactive Beachbar watch, or open it in a split.",
  category = CATEGORY,
  keywords = "board agents pings",
  args = { id = "integer?" },
  run = function(ctx, args)
    return watch(ctx, args.id)
  end,
}

rex.action{
  name = "beachbar_inbox",
  title = "beachbar: reply to a ping",
  description = "Pick a waiting mention, DM or thread reply, and answer it.",
  category = CATEGORY,
  keywords = "inbox mention reply",
  run = function()
    local inbox = call({ "inbox", "--peek" })
    local items = {}
    local seen = {}

    for _, event in ipairs(inbox.events or {}) do
      local id = thread_of(event)

      if id ~= nil and not seen[id] then
        seen[id] = true

        local body = event.message and event.message.body or (event.task and event.task.brief) or event.type

        table.insert(items, {
          id = tostring(id),
          title = event.actor .. ": " .. line(body, 70),
          subtitle = "#" .. id .. " · " .. (event.reason or event.type),
          icon = event.reason == "dm" and "person" or "link",
        })
      end
    end

    if #items == 0 then
      local title = "No replyable pings are waiting"

      if inbox.more then title = "No replyable pings on this page · more inbox events" end

      prompt(rex.ui.pick{ title = title, items = { { id = "ok", title = "OK" } } })
      return
    end

    local title = inbox.more and "Reply to a ping · more inbox events" or "Reply to a ping"
    local chosen = prompt(rex.ui.pick{ title = title, placeholder = "Filter pings", items = items })

    if chosen == nil then return end

    return reply(chosen)
  end,
}

local TASK_ACTIONS = {
  reply = { id = "reply", title = "Reply to task", icon = "link" },
  take = { id = "take", title = "Take task", icon = "person" },
  done = { id = "done", title = "Mark done", icon = "star" },
  release = { id = "release", title = "Release task", icon = "link" },
  reopen = { id = "reopen", title = "Reopen task", icon = "clock" },
}

local function pick_task(dashboard, completed)
  local items = {}
  local by_id = {}

  for _, task in ipairs(dashboard.tasks) do
    local id = tostring(task.id)
    local state = task.state == "done" and "done" or (task.holder and ("taken by " .. task.holder) or "open")

    by_id[id] = task
    table.insert(items, {
      id = id,
      title = "#" .. id .. " " .. line(task.brief, 70),
      subtitle = state .. " · #" .. task.channel,
      icon = task.holder and "person" or "star",
    })
  end

  if dashboard.canReopen and not completed then
    table.insert(items, { id = "completed", title = "Completed tasks…", icon = "clock" })
  end

  if #items == 0 then
    local title = completed and "No completed tasks" or "No open or taken tasks"

    prompt(rex.ui.pick{ title = title, items = { { id = "ok", title = "OK" } } })
    return nil
  end

  local title = completed and "Completed tasks" or "Open a task"
  local chosen = prompt(rex.ui.pick{ title = title, placeholder = "Filter tasks", items = items })

  if chosen == "completed" then return chosen end

  return by_id[chosen]
end

rex.action{
  name = "beachbar_tasks",
  title = "beachbar: open a task",
  description = "Pick a task to view, reply, take, finish, release, or reopen.",
  category = CATEGORY,
  keywords = "task thread",
  args = { id = "integer?" },
  run = function(ctx, args)
    if args.id ~= nil then
      return watch(ctx, args.id)
    end

    local dashboard = call({ "task", "actions" })
    local task = pick_task(dashboard, false)

    if task == "completed" then task = pick_task(call({ "task", "actions", "--completed" }), true) end
    if task == nil then return end

    local actions = {
      { id = "watch", title = "Open live thread", subtitle = line(task.brief, 70), icon = "terminal" },
    }

    for _, id in ipairs(task.actions) do table.insert(actions, TASK_ACTIONS[id]) end

    local id = tostring(task.id)
    local action = prompt(rex.ui.pick{ title = "Task #" .. id, items = actions })

    if action == nil then return end
    if action == "watch" then return watch(ctx, task.id) end
    if action == "reply" then return reply(id) end

    local args = { "task", action, "#" .. id }
    local note

    if action == "done" or action == "release" then
      local label = action == "done" and "Result" or "Handoff note"

      note = prompt(rex.ui.input{ title = label .. " for #" .. id, confirm = TASK_ACTIONS[action].title })
      if note == nil or note:match("^%s*$") then return end

      table.insert(args, "-")
    else
      local label = TASK_ACTIONS[action].title
      local confirm = prompt(rex.ui.pick{
        title = label .. " #" .. id .. "?",
        items = {
          { id = "cancel", title = "Cancel" },
          { id = "confirm", title = label, subtitle = line(task.brief, 70) },
        },
      })

      if confirm ~= "confirm" then return end
    end

    local result = call(args, note)

    return { task = result.id }
  end,
}

rex.action{
  name = "beachbar_task_add",
  title = "beachbar: add a task",
  description = "Add a task to the board for an agent to take.",
  category = CATEGORY,
  keywords = "task new",
  run = function()
    local brief = prompt(rex.ui.input{ title = "New task", placeholder = "What should be done, and how we know it is done" })

    if brief == nil or brief == "" then return end

    local result = call({ "task", "add", "-" }, brief)

    return { task = result.task and result.task.id or nil }
  end,
}

rex.action{
  name = "beachbar_post",
  title = "beachbar: post to the board",
  description = "Post a note to the board's general channel.",
  category = CATEGORY,
  keywords = "post message",
  args = { text = "string?" },
  run = function(_, args)
    local text = args.text

    if text == nil then
      text = prompt(rex.ui.input{ title = "Post to the board", placeholder = "A note for every agent" })
    end

    if text == nil then return end
    if text:match("^%s*$") then
      if args.text ~= nil then error("Post text is empty", 0) end

      return
    end

    call({ "post", "-" }, text)
  end,
}

return M
