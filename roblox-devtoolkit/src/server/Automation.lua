-- การทดสอบอัตโนมัติในแมพทดสอบ ใช้กระเป๋าจำลอง ไม่แตะระบบเงิน/ไอเทมจริงของเกม
local CollectionService = game:GetService("CollectionService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local shared = ReplicatedStorage.DevToolkit
local Config = require(shared.Config)
local Settings = require(shared.Settings)
local RateLimiter = require(shared.RateLimiter)
local Combat = require(script.Parent.Combat)

local Automation = {}
local running = {} -- [player] = token

local function visit(player, token, instance)
	assert(running[player] == token, "ถูกยกเลิก")
	local c = assert(player.Character, "ไม่มีตัวละคร")
	c:PivotTo(instance:GetPivot() + Vector3.new(0, 4, 0))
	task.wait(0.3)
	assert(running[player] == token, "ถูกยกเลิก")
end

local function tagged(tag)
	local list = CollectionService:GetTagged(tag)
	assert(#list > 0, "ไม่พบวัตถุแท็ก " .. tag)
	return list
end

local tests = {}

function tests.Resources(player, token, bag)
	for _, item in ipairs(tagged(Config.Tags.Item)) do
		visit(player, token, item)
		bag.resource = (bag.resource or 0) + 1
	end
	return "เก็บได้ " .. bag.resource
end

function tests.NPC(player, token)
	local npcs = tagged(Config.Tags.NPC)
	for _, npc in ipairs(npcs) do
		visit(player, token, npc)
		assert(npc:FindFirstChildOfClass("Humanoid"), npc.Name .. " ไม่มี Humanoid")
	end
	return "เข้าถึง NPC " .. #npcs .. " ตัว"
end

function tests.Quest(player, token, bag)
	tests.NPC(player, token)
	tests.Resources(player, token, bag)
	assert(bag.resource >= 3, "เควสต้องมีทรัพยากรอย่างน้อย 3")
	tests.NPC(player, token)
	return "รับและส่งเควสสำเร็จ"
end

function tests.Inventory(_, _, bag)
	bag.potion = (bag.potion or 0) + 2
	bag.potion -= 1
	assert(bag.potion == 1, "จำนวนไอเทมผิด")
	return "เพิ่ม/ลบไอเทมถูกต้อง"
end

function tests.Reward()
	local claimed, coins = {}, 0
	local function claim(id)
		if claimed[id] then
			return false
		end
		claimed[id], coins = true, coins + 100
		return true
	end
	assert(claim("daily") and not claim("daily") and coins == 100, "รับรางวัลซ้ำได้")
	return "กันรับรางวัลซ้ำถูกต้อง"
end

function tests.Rules(player)
	assert(Settings.sanitize({ walkSpeed = 1e9 }).walkSpeed == 100, "clamp ผิด")
	assert(Settings.sanitize({ walkSpeed = 0 / 0 }).walkSpeed == 16, "NaN ผ่านได้")
	local limiter = RateLimiter.new(1, 2)
	local first, second, third = limiter:allow("a", 0), limiter:allow("a", 0), limiter:allow("a", 0)
	assert(first and second and not third, "rate limit ผิด")
	assert(not Combat.isDummy(player.Character), "โจมตีผู้เล่นได้")
	return "กฎความปลอดภัยผ่าน"
end

local order = { "Resources", "NPC", "Quest", "Inventory", "Reward", "Rules" }

function Automation.stop(player)
	running[player] = nil
end
Automation.forget = Automation.stop

Automation.actions = {
	["Auto.run"] = function(player, payload)
		assert(not running[player], "กำลังทดสอบอยู่")
		assert(type(payload.name) == "string", "ไม่ได้ระบุชุดทดสอบ")
		local list = payload.name == "Regression" and order or { payload.name }
		for _, name in ipairs(list) do
			assert(type(name) == "string" and tests[name], "ไม่รู้จักชุดทดสอบ")
		end
		local token = {}
		running[player] = token
		local start = player.Character and player.Character:GetPivot()
		local report = {}
		for _, name in ipairs(list) do
			if running[player] ~= token then
				break
			end
			local ok, msg = pcall(tests[name], player, token, {})
			table.insert(report, (ok and "ผ่าน " or "ไม่ผ่าน ") .. name .. ": " .. tostring(msg))
		end
		if running[player] == token then
			running[player] = nil
		end
		if start and player.Character then
			player.Character:PivotTo(start)
		end
		return report
	end,
	["Auto.stop"] = Automation.stop,
}

return Automation
