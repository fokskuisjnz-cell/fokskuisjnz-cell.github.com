local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")

local shared = ReplicatedStorage:WaitForChild("DevToolkit")
local Config = require(shared.Config)
local RateLimiter = require(shared.RateLimiter)

local enabled = RunService:IsStudio() or Config.EnableInLiveServers
if not enabled then
	return -- ไม่สร้าง Remote ใด ๆ ในเกมจริง
end

local function authorized(player)
	return RunService:IsStudio() or table.find(Config.AuthorizedUserIds, player.UserId) ~= nil
end

if Config.BuildTestArena then
	require(script.Arena).build()
end

local Web = require(script.Web)
local WebConfig = require(script.WebConfig)

local handlers = {}
for _, name in ipairs({ "Movement", "Teleport", "Combat", "Automation", "Persistence" }) do
	for action, fn in pairs(require(script[name]).actions) do
		handlers[action] = fn
	end
end

local remote = Instance.new("RemoteFunction")
remote.Name = "Request"
remote.Parent = shared

local limiter = RateLimiter.new(15, 30)

local history = {} -- [player] = บรรทัดล่าสุด 30 รายการ

local function record(player, action, result)
	local list = history[player] or {}
	history[player] = list
	table.insert(list, 1, ("%s %s: %s"):format(os.date("%H:%M:%S"), action, result))
	list[31] = nil
end

remote.OnServerInvoke = function(player, action, payload)
	if not authorized(player) then
		return { ok = false, error = "ไม่ได้รับอนุญาต" }
	end
	if action ~= "Panic" and not limiter:allow(player, os.clock()) then
		return { ok = false, error = "คำขอถี่เกินไป" }
	end
	if action == "Panic" then
		require(script.Automation).stop(player)
		require(script.Movement).reset(player)
		record(player, "Panic", "ok")
		return { ok = true }
	end
	if action == "History.get" then
		return { ok = true, data = history[player] or {} }
	end
	local handler = type(action) == "string" and handlers[action]
	if not handler then
		return { ok = false, error = "ไม่รู้จักคำสั่ง" }
	end
	local ok, result = pcall(handler, player, type(payload) == "table" and payload or {})
	if action ~= "Combat.attack" or not ok then
		record(player, action, ok and "ok" or tostring(result))
	end
	if not ok then
		warn(("[DevToolkit] %s by %s: %s"):format(action, player.Name, tostring(result)))
		return { ok = false, error = (tostring(result):gsub("^.-:%d+: ", "")) }
	end
	if action == "Auto.run" then
		local failed = 0
		for _, line in ipairs(result) do
			if line:find("ไม่ผ่าน", 1, true) == 1 then
				failed += 1
			end
		end
		-- เว็บตัด note ที่ 300 ไบต์ จึงส่งสรุปสั้น ๆ
		Web.report(player, failed == 0 and "TEST PASS" or "TEST FAIL",
			("%s: ผ่าน %d/%d"):format(tostring(payload.name), #result - failed, #result))
	end
	return { ok = true, data = result }
end

task.spawn(function()
	while Web.enabled() do
		for _, player in ipairs(Players:GetPlayers()) do
			if authorized(player) then
				Web.report(player, "STUDIO", "DevToolkit ออนไลน์")
			end
		end
		task.wait(WebConfig.Heartbeat)
	end
end)

local function onPlayer(player)
	if authorized(player) then
		player:SetAttribute("DevToolkit", true)
	end
end
Players.PlayerAdded:Connect(onPlayer)
for _, player in ipairs(Players:GetPlayers()) do
	onPlayer(player)
end

Players.PlayerRemoving:Connect(function(player)
	limiter:remove(player)
	history[player] = nil
	for _, name in ipairs({ "Movement", "Teleport", "Combat", "Automation", "Persistence" }) do
		local module = require(script[name])
		if module.forget then
			module.forget(player)
		end
	end
end)
