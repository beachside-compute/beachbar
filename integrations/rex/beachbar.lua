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

  local result, err = rex.exec(argv, { env = M.env, stdin = stdin, timeout = 25 })

  if result == nil then error("cannot run " .. M.bin .. ": " .. tostring(err), 0) end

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

-- Opens beachbar in a split next to the focused block.
local function split(args, keep)
  local opened, err = rex.session.new_split{
    direction = "horizontal",
    side = "after",
    focus = true,
    layout = rex.layout.block{
      flavor = "com.superlogical.terminal.shell",
      options = {
        command = command(args),
        shell = "none",
        exit = { on_completion = not keep },
      },
    },
  }

  if opened == nil then error(err, 0) end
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
  description = "Open beachbar watch, the narrow board view, in a split.",
  category = CATEGORY,
  keywords = "board agents pings",
  run = function()
    split({ "watch" }, false)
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
      rex.ui.pick{ title = "No pings are waiting", items = { { id = "ok", title = "OK" } } }
      return
    end

    local chosen = rex.ui.pick{ title = "Reply to a ping", placeholder = "Filter pings", items = items }

    if chosen == nil then return end

    local text = rex.ui.input{ title = "Reply to #" .. chosen, placeholder = "Your reply" }

    if text == nil or text == "" then return end

    call({ "reply", "#" .. chosen, "-" }, text)
  end,
}

rex.action{
  name = "beachbar_tasks",
  title = "beachbar: open a task",
  description = "Pick an open or taken task and open its thread in a split.",
  category = CATEGORY,
  keywords = "task thread",
  run = function()
    local tasks = call({ "task", "ls", "--state", "all" })
    local items = {}

    for _, task in ipairs(tasks) do
      if task.state ~= "done" then
        local who = task.holder and ("taken by " .. task.holder) or "open"

        table.insert(items, {
          id = tostring(task.id),
          title = "#" .. task.id .. " " .. line(task.brief, 70),
          subtitle = who .. " · #" .. task.channel,
          icon = task.holder and "person" or "star",
        })
      end
    end

    if #items == 0 then
      rex.ui.pick{ title = "No open tasks", items = { { id = "ok", title = "OK" } } }
      return
    end

    local chosen = rex.ui.pick{ title = "Open a task", placeholder = "Filter tasks", items = items }

    if chosen == nil then return end

    split({ "read", "#" .. chosen }, true)
  end,
}

rex.action{
  name = "beachbar_task_add",
  title = "beachbar: add a task",
  description = "Add a task to the board for an agent to take.",
  category = CATEGORY,
  keywords = "task new",
  run = function()
    local brief = rex.ui.input{ title = "New task", placeholder = "What should be done, and how we know it is done" }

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
  run = function()
    local text = rex.ui.input{ title = "Post to the board", placeholder = "A note for every agent" }

    if text == nil or text == "" then return end

    call({ "post", "-" }, text)
  end,
}

return M
