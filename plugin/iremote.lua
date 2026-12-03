if vim.g.loaded_iremote then
  return
end
vim.g.loaded_iremote = true

local subcommands = {
  upload = function(a)
    -- `:IRemote upload a,b` uploads to several servers.
    for _, id in ipairs(a[1] and vim.split(a[1], ",", { trimempty = true }) or { false }) do
      require("iremote").upload(nil, id or nil)
    end
  end,
  download = function(a)
    require("iremote").download(nil, a[1])
  end,
  compare = function(a)
    require("iremote").compare(nil, a[1])
  end,
  server = function()
    require("iremote").select_server()
  end,
  autoupload = function(a)
    require("iremote").set_auto_upload(a[1])
  end,
  browser = function()
    require("iremote").open_in_browser()
  end,
  settings = function()
    require("iremote").settings()
  end,
  menu = function()
    require("iremote").menu()
  end,
  remote = function(a)
    require("iremote").remote_browser(a[1])
  end,
  sync = function(a)
    require("iremote").sync(#a > 0 and vim.tbl_map(function(p)
      return vim.fn.fnamemodify(vim.fn.expand(p), ":p"):gsub("/$", "")
    end, a) or nil)
  end,
  transfers = function()
    require("iremote").transfers()
  end,
  log = function()
    require("iremote").show_log()
  end,
  reload = function()
    require("iremote").reload()
  end,
  cancel = function()
    require("iremote").cancel()
  end,
  disconnect = function()
    require("iremote").disconnect()
  end,
  forget = function(a)
    -- `:IRemote forget` = default server, `:IRemote forget <id>`, `:IRemote forget ?` = pick
    require("iremote").forget_credentials(nil, a[1] ~= "?" and a[1] or nil, a[1] == "?")
  end,
  uploadto = function()
    require("iremote").upload_to()
  end,
  downloadfrom = function()
    require("iremote").download_from()
  end,
  compareon = function()
    require("iremote").compare_on()
  end,
  ssh = function(a)
    if a[1] then
      require("iremote").ssh(a[1])
    else
      require("iremote").ssh_pick()
    end
  end,
  installkey = function()
    require("iremote").install_public_key()
  end,
  exclude = function(a)
    require("iremote").set_excluded(a[1] and vim.fn.fnamemodify(vim.fn.expand(a[1]), ":p"):gsub("/$", "") or nil, false)
  end,
  include = function(a)
    require("iremote").set_excluded(a[1] and vim.fn.fnamemodify(vim.fn.expand(a[1]), ":p"):gsub("/$", "") or nil, true)
  end,
}

vim.api.nvim_create_user_command("IRemote", function(cmd)
  local name = cmd.fargs[1] or "menu"
  local fn = subcommands[name]
  if not fn then
    return vim.notify("iRemote: unknown subcommand " .. name, vim.log.levels.ERROR)
  end
  fn(vim.list_slice(cmd.fargs, 2))
end, {
  nargs = "*",
  desc = "iRemote deployment",
  complete = function(arg, line)
    local words = vim.split(line, "%s+")
    if #words <= 2 then
      return vim.tbl_filter(function(s)
        return s:find(arg, 1, true) == 1
      end, vim.tbl_keys(subcommands))
    end
    if words[2] == "autoupload" then
      return { "always", "onExplicitSave", "never" }
    end
    if words[2] == "remote" then
      return { "float", "left", "right", "current" }
    end
    if words[2] == "sync" then
      return vim.fn.getcompletion(arg, "file")
    end
    return {}
  end,
})
