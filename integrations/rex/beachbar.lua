-- beachbar actions for Rex (https://www.superlogical.com/rex).
--
-- Install: `beachside board integrations add rex` does the steps below and reloads Rex. By hand: copy
-- this file next to your Rex config (~/.config/rex/beachbar.lua), add
--   require("beachbar")
-- to ~/.config/rex/init.lua, and run `rex config reload`. Delete the file and the line to remove it.
--
-- Settings, after the require line if you need them:
--   local beachbar = require("beachbar")
--   beachbar.command = { "/opt/homebrew/bin/beachside", "board" }   -- when Rex's PATH lacks it
--   beachbar.board = "api-backend"                -- a saved board; default: the current one
--   beachbar.env = { BEACHSIDE_CONFIG = "..." }    -- extra environment for the CLI
--
-- The actions appear in the command palette under "Beachbar". Optional bindings:
--   rex.bind("alt+cmd+b", "beachbar_watch")
--   rex.bind("alt+cmd+i", "beachbar_inbox")
--   rex.bind("alt+cmd+p", "beachbar_watch", { view = "pings" })
--   rex.bind("ctrl+b>b", "beachbar_watch")

-- `command` is the CLI and the words before each command; `boards` lists the saved boards.
local M = { command = { "beachside", "board" }, boards = { "ls" }, board = nil, env = nil }

-- The CLI's words, then `args`. An older config's `M.bin` still names the binary.
local function cli(args)
  local words = {}

  if M.bin ~= nil then
    table.insert(words, M.bin)
  else
    for _, word in ipairs(M.command) do table.insert(words, word) end
  end

  for _, arg in ipairs(args) do table.insert(words, arg) end

  return words
end

local CATEGORY = "Beachbar"
local TERMINAL = "com.superlogical.terminal"

-- Runs the CLI with --json and returns its `data`, or raises its error message.
local function call(args, stdin)
  local argv = cli({ "--json" })

  if M.board ~= nil then
    table.insert(argv, "--board")
    table.insert(argv, M.board)
  end

  for _, arg in ipairs(args) do table.insert(argv, arg) end

  -- A Rex action has 30 seconds, and the task picker can run three commands.
  local result, err = rex.exec(argv, { env = M.env, stdin = stdin, timeout = 8 })

  if result == nil then error("cannot run " .. argv[1] .. ": " .. tostring(err), 0) end
  if result.timed_out then error("beachbar " .. args[1] .. " timed out", 0) end

  local answer = rex.json.decode(result.stdout)

  if answer == nil then
    local reason = result.stderr ~= "" and result.stderr or ("exit " .. result.code)

    error("beachbar failed: " .. reason, 0)
  end

  if not answer.ok then error(answer.error.message, 0) end

  return answer.data
end

-- The shell command that runs the CLI with the configured board.
local function command(args)
  local words = cli({})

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
      and block.creator_name == TERMINAL then
      local candidates = block.window_id == window and nearby or other

      table.insert(candidates, block.block_id)
    end
  end

  for _, block_id in ipairs(other) do table.insert(nearby, block_id) end

  return nearby
end

-- Navigate a running tui for this board or open it beside the invoking pane.
local function watch(ctx, target)
  local args = { "tui" }
  local navigation = { "tui", "navigate" }
  local flag
  local value

  if target.id ~= nil then
    if target.id < 1 then error("Thread ID must be positive", 0) end
    flag, value = "--thread", string.format("#%.0f", target.id)
  end

  if target.view ~= nil then
    if flag ~= nil then error("Choose one of id, view or channel", 0) end
    if target.view ~= "pings" and target.view ~= "tasks" then error("View is pings or tasks", 0) end
    flag, value = "--view", target.view
  end

  if target.channel ~= nil then
    if flag ~= nil then error("Choose one of id, view or channel", 0) end
    flag, value = "--channel", target.channel
  end

  if flag ~= nil then
    table.insert(args, flag)
    table.insert(args, value)
    table.insert(navigation, flag)
    table.insert(navigation, value)
  end

  if ctx.block_id == nil then
    error("Choose a Rex pane to open Beachbar Watch beside", 0)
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

local function info(title)
  prompt(rex.ui.pick{ title = title, items = { { id = "ok", title = "OK" } } })
end

local function confirm(title, action, subtitle)
  return prompt(rex.ui.pick{
    title = title,
    items = {
      { id = "cancel", title = "Cancel" },
      { id = "confirm", title = action, subtitle = subtitle },
    },
  }) == "confirm"
end

local function choice(answer)
  if type(answer) == "table" then return answer.text end
  return answer
end

local function channel_name(value)
  local name = value:match("^#?([a-z0-9][a-z0-9-]*)$")

  if name == nil or #name > 48 then error("Choose a regular channel name", 0) end

  return name
end

local function pick_channel(title, allow_other)
  local items = {}
  local channels = call({ "channel", "ls" })

  for _, channel in ipairs(channels) do
    if not channel.name:match("^dm:") then
      table.insert(items, { id = channel.name, title = "#" .. channel.name, subtitle = channel.visibility })
    end
  end

  return choice(prompt(rex.ui.pick{
    title = title,
    placeholder = "Filter channels",
    items = items,
    allow_other = allow_other,
  })), channels
end

local function pick_agent(title, excluded)
  local items = {}

  for _, agent in ipairs(call({ "agents" })) do
    if agent.name ~= excluded and not agent.name:find("/", 1, true) then
      table.insert(items, { id = agent.name, title = agent.name, subtitle = agent.role, icon = "person" })
    end
  end

  return choice(prompt(rex.ui.pick{
    title = title,
    placeholder = "Filter agents",
    items = items,
    allow_other = true,
  }))
end

local function pick_assignee(title, destination, requested, channels)
  if requested == "@anyone" then return requested end

  local members

  for _, channel in ipairs(channels or call({ "channel", "ls" })) do
    if channel.name == destination and channel.visibility == "private" then
      members = {}

      for _, member in ipairs(channel.members) do members[member] = true end
      break
    end
  end

  local items = { { id = "@anyone", title = "Anyone", icon = "person" } }

  for _, agent in ipairs(call({ "agents" })) do
    local base = agent.name:gsub("/.*$", "")

    if agent.role ~= "observer" and (members == nil or agent.role == "owner" or members[base]) then
      if requested == agent.name then return requested end

      table.insert(items, { id = agent.name, title = agent.name, subtitle = agent.role, icon = "person" })
    end
  end

  if requested ~= nil then error("Choose an agent who can take tasks in this channel", 0) end

  return prompt(rex.ui.pick{ title = title, placeholder = "Filter agents", items = items })
end

local function reply(id)
  local text = prompt(rex.ui.input{ title = "Reply to #" .. id, placeholder = "Your reply", confirm = "Send reply" })

  if text == nil or text:match("^%s*$") then return end

  local result = call({ "reply", "#" .. id, "-" }, text)

  return { message = result.message.id }
end

-- One line of a message or task, for a picker row.
local function line(text, width)
  local flat = (text or "")
    :gsub("\27[PX%]^_][^\7\27]*\7", "")
    :gsub("\27[PX%]^_][^\7\27]*\27\\", "")
    :gsub("\27%[[0-?]*[ -/]*[@-~]", "")
    :gsub("\27[ -/]*[0-~]", "")
    :gsub("\194[\128-\159]", "")
    :gsub("%s+", " ")
    :gsub("%c", "")

  local count, cutoff = 0, 1

  -- Rex's Lua has no utf8.offset. Count UTF-8 leading bytes and cut on a character boundary.
  for start in flat:gmatch("()[^\128-\191]") do
    count = count + 1
    if count > width then return flat:sub(1, cutoff - 1) .. "…" end
    cutoff = start
  end

  return flat
end

local function thread_of(event)
  if event.message ~= nil then return event.message.root or event.message.id end

  if event.task ~= nil then return event.task.id end

  return nil
end

rex.action{
  name = "beachbar_watch",
  title = "Beachbar: Watch board",
  description = "Focus the interactive Beachbar watch, or open it in a split.",
  category = CATEGORY,
  keywords = "board agents pings",
  args = { id = "integer?", view = "string?", channel = "string?" },
  run = function(ctx, args)
    return watch(ctx, args)
  end,
}

rex.action{
  name = "beachbar_inbox",
  title = "Beachbar: Reply to ping",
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

        local body = event.message and event.message.body or (event.task and event.task.brief)

        if body == nil or body == "" then body = event.type end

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
  assign = { id = "assign", title = "Reassign task", icon = "person" },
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
  title = "Beachbar: Open task",
  description = "Pick a task to view, reply, take, finish, release, reopen, or reassign.",
  category = CATEGORY,
  keywords = "task thread",
  args = { id = "integer?" },
  run = function(ctx, args)
    if args.id ~= nil then
      return watch(ctx, args)
    end

    local dashboard = call({ "task", "actions", "--manage" })
    local task = pick_task(dashboard, false)

    if task == "completed" then
      task = pick_task(call({ "task", "actions", "--manage", "--completed" }), true)
    end
    if task == nil then return end

    local actions = {
      { id = "watch", title = "Open live thread", subtitle = line(task.brief, 70), icon = "terminal" },
    }

    for _, id in ipairs(task.actions) do
      if TASK_ACTIONS[id] ~= nil then table.insert(actions, TASK_ACTIONS[id]) end
    end

    local id = tostring(task.id)
    local action = prompt(rex.ui.pick{ title = "Task #" .. id, items = actions })

    if action == nil then return end
    if action == "watch" then return watch(ctx, { id = task.id }) end
    if action == "reply" then return reply(id) end

    local command = { "task", action, "#" .. id }
    local label = TASK_ACTIONS[action].title
    local note

    if action == "assign" then
      local assignee = pick_assignee("Reassign #" .. id, task.channel)

      if assignee == nil then return end
      if not confirm("Reassign #" .. id .. "?", label, assignee == "@anyone" and "Anyone" or assignee) then return end

      table.insert(command, assignee == "@anyone" and "--anyone" or assignee)
    elseif action == "done" or action == "release" then
      local field = action == "done" and "Result" or "Handoff note"

      note = prompt(rex.ui.input{ title = field .. " for #" .. id, confirm = label })
      if note == nil or note:match("^%s*$") then return end

      table.insert(command, "-")
    else
      if not confirm(label .. " #" .. id .. "?", label, line(task.brief, 70)) then return end
    end

    local result = call(command, note)

    return { task = result.id }
  end,
}

rex.action{
  name = "beachbar_task_add",
  title = "Beachbar: Add task",
  description = "Add a task to the board for an agent to take.",
  category = CATEGORY,
  keywords = "task new",
  args = { brief = "string?", channel = "string?", assignee = "string?" },
  run = function(_, args)
    local brief = args.brief or prompt(rex.ui.input{
      title = "New task",
      placeholder = "What should be done, and how we know it is done",
    })

    if brief == nil or brief:match("^%s*$") then return end

    local channel, channels = args.channel

    if channel == nil then channel, channels = pick_channel("Channel for new task", true) end

    if channel == nil then return end
    channel = channel_name(channel)

    local assignee = pick_assignee("Assignee for new task", channel, args.assignee, channels)

    if assignee == nil then return end

    local command = { "task", "add", channel, "-" }

    if assignee ~= "@anyone" then
      table.insert(command, "--for")
      table.insert(command, assignee)
    end

    local result = call(command, brief)

    return { task = result.task and result.task.id or nil }
  end,
}

rex.action{
  name = "beachbar_post",
  title = "Beachbar: Post message",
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

local DEFAULT_OUTPUT_LINES = 20
local OUTPUT_LIMIT_BYTES = 64 * 1024

local function terminal(ctx, method, args)
  if ctx.block_id == nil then error("Choose a terminal pane first", 0) end

  local result, err = rex.block.call(TERMINAL, method, args)

  if result == nil then error("Could not read the focused terminal: " .. tostring(err), 0) end

  return result
end

local function last_lines(ctx, count)
  if count < 1 or count > 100 then error("Choose between 1 and 100 lines", 0) end

  local formatted = terminal(ctx, "format", { format = "text", trim = true, unwrap = true, max_bytes = 4096 })
  local text = formatted.content
  local from_middle = false

  if formatted.id ~= nil then
    if formatted.total == nil then error("This Rex server cannot read the end of a long pane", 0) end

    local offset = math.max(0, formatted.total - OUTPUT_LIMIT_BYTES)
    local part = terminal(ctx, "blob_read", { id = formatted.id, offset = offset, max_bytes = OUTPUT_LIMIT_BYTES })

    if not part.eof then error("Choose a smaller copied excerpt from the focused pane", 0) end

    text = part.data

    -- A tail read may start mid-line, so show only complete lines.
    if offset > 0 then
      local newline = text:find("\n", 1, true)
      from_middle = true
      text = newline == nil and "" or text:sub(newline + 1)
    end
  end

  local lines = {}

  for entry in (text .. "\n"):gmatch("([^\n]*)\n") do table.insert(lines, entry) end
  while #lines > 0 and lines[#lines]:match("^%s*$") do table.remove(lines) end

  if from_middle and #lines < count then error("Choose fewer lines or copy a smaller excerpt", 0) end

  return table.concat(lines, "\n", math.max(1, #lines - count + 1))
end

-- Rex does not expose an active client selection to a palette action. Use an explicitly copied
-- selection from the Rex server's desktop clipboard when available, and always preview it.
local function copied_selection()
  local commands = {
    { "/usr/bin/pbpaste" },
    { "wl-paste", "--no-newline" },
    { "xclip", "-selection", "clipboard", "-o" },
  }

  for _, argv in ipairs(commands) do
    local result = rex.exec(argv, { timeout = 2, stderr = false })

    if result ~= nil and result.ok then return result.stdout end
  end

  error("No clipboard is available on the Rex server. Choose recent lines instead.", 0)
end

local function output_source(ctx, args)
  if args.selection ~= nil then
    if args.lines ~= nil then error("Choose a selection or a line count", 0) end

    return args.selection
  end

  if args.lines ~= nil then return last_lines(ctx, args.lines) end

  local selected = prompt(rex.ui.pick{
    title = "Terminal excerpt",
    items = {
      { id = "recent", title = "Last " .. DEFAULT_OUTPUT_LINES .. " lines", icon = "terminal" },
      { id = "copied", title = "Use copied selection", subtitle = "Copy selected pane text before opening the action", icon = "document" },
    },
  })

  if selected == "recent" then return last_lines(ctx, DEFAULT_OUTPUT_LINES) end
  if selected == "copied" then return copied_selection() end

  return nil
end

local function review_excerpt(lines, destination)
  local items = {
    { id = "cancel", title = "Cancel" },
    { id = "continue", title = "Continue to confirmation" },
  }

  for index, row in ipairs(lines) do
    table.insert(items, { id = "line:" .. index, title = row == "" and " " or row, icon = "code" })
  end

  -- Rex pick items do not support disabling selection. Enter on a preview row leaves the
  -- review open. Continuing opens a separate confirmation with no excerpt rows to activate.
  while true do
    local decision = prompt(rex.ui.pick{
      title = "Review excerpt for " .. destination,
      placeholder = "Read the excerpt, then choose Continue",
      items = items,
    })

    if decision == "continue" then return true end
    if decision == nil or decision == "cancel" then return false end
  end
end

rex.action{
  name = "beachbar_send_output",
  title = "Beachbar: Send terminal output",
  description = "Preview selected terminal text or the focused pane’s latest lines, and send a message or task.",
  category = CATEGORY,
  keywords = "output selection logs excerpt task post",
  args = { lines = "integer?", selection = "string?", kind = "string?", channel = "string?" },
  run = function(ctx, args)
    local raw = output_source(ctx, args)

    if raw == nil then return end

    local excerpt = call({ "integrations", "preview-output", "-" }, raw)
    local kind = args.kind or prompt(rex.ui.pick{
      title = "Send terminal excerpt as",
      items = {
        { id = "message", title = "Message", icon = "document" },
        { id = "task", title = "Task", icon = "star" },
      },
    })

    if kind == nil then return end
    if kind ~= "message" and kind ~= "task" then error("Kind is message or task", 0) end

    local channel = args.channel or pick_channel("Destination for terminal excerpt", false)

    if channel == nil then return end
    channel = channel_name(channel)

    local status = call({ "status" })
    local destination = "#" .. channel .. " on " .. status.board.name

    if not review_excerpt(excerpt.lines, destination) then return end
    if not confirm("Send " .. kind .. " to " .. destination .. "?", "Send " .. kind) then return end

    local posted = call({
      "integrations", "send-output", "-", "--kind", kind, "--channel", channel,
      "--expected-board", status.board.id, "--expected-identity", status.me.name,
    }, excerpt.body)

    return kind == "task" and { task = posted.task.id } or { message = posted.message.id }
  end,
}

rex.action{
  name = "beachbar_dm",
  title = "Beachbar: Send direct message",
  description = "Pick an agent and send a direct message.",
  category = CATEGORY,
  keywords = "dm private agent",
  args = { to = "string?", text = "string?" },
  run = function(_, args)
    local status = call({ "status" })
    local me = status.me.name:gsub("/.*$", "")
    local recipient = args.to or pick_agent("Send a direct message", me)

    if recipient == nil then return end

    local text = args.text or prompt(rex.ui.input{ title = "Direct message to " .. recipient, confirm = "Send DM" })

    if text == nil or text:match("^%s*$") then return end

    local posted = call({ "dm", recipient, "-" }, text)

    return { message = posted.message.id }
  end,
}

rex.action{
  name = "beachbar_switch_board",
  title = "Beachbar: Switch board",
  description = "Choose a saved board to use in Beachbar’s palette actions.",
  category = CATEGORY,
  keywords = "board switch saved",
  run = function()
    local items = {}

    for _, saved in ipairs(call(M.boards).boards) do
      local current = M.board == saved.name or (M.board == nil and saved.current)

      table.insert(items, { id = saved.name, title = saved.name, subtitle = saved.agent or saved.source, detail = current and "Current" or nil })
    end

    if #items == 0 then
      info("No saved Beachbar boards")
      return
    end

    local selected = prompt(rex.ui.pick{ title = "Switch Beachbar board", placeholder = "Filter saved boards", items = items })

    if selected == nil then return end

    M.board = selected

    return { currentBoard = selected }
  end,
}

rex.action{
  name = "beachbar_dismiss_pings",
  title = "Beachbar: Dismiss pings",
  description = "Mark all pending inbox events as read on the current board.",
  category = CATEGORY,
  keywords = "inbox pings clear read",
  run = function()
    local status = call({ "status" })

    if not confirm("Dismiss all pings on " .. status.board.name .. "?", "Mark inbox events as read") then return end

    return call({ "inbox", "dismiss", "--expected-board", status.board.id, "--expected-identity", status.me.name })
  end,
}

return M
