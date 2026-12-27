local CollectionService = game:GetService("CollectionService")
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Config = require(ReplicatedStorage.DevToolkit.Config)
local Settings = require(ReplicatedStorage.DevToolkit.Settings)

local Combat = {}
local stats, lastHit = {}, {}

local function statsOf(player)
	stats[player] = stats[player] or { hits = 0, damage = 0, kills = 0, rejected = 0 }
	return stats[player]
end

-- โจมตีได้เฉพาะหุ่นทดสอบ ห้ามตัวผู้เล่นเด็ดขาด
function Combat.isDummy(model)
	return typeof(model) == "Instance" and model:IsA("Model") and model:IsDescendantOf(workspace)
		and CollectionService:HasTag(model, Config.Tags.Dummy)
		and Players:GetPlayerFromCharacter(model) == nil
		and model:FindFirstChildOfClass("Humanoid") ~= nil
end

function Combat.attack(player, target, damage, cooldown)
	local s = statsOf(player)
	local function reject(reason)
		s.rejected += 1
		error(reason, 0)
	end
	if not Combat.isDummy(target) then
		reject("เป้าหมายไม่ใช่หุ่นทดสอบ")
	end
	local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
	if not root or (root.Position - target:GetPivot().Position).Magnitude > Config.AttackRange then
		reject("อยู่นอกระยะ")
	end
	local now = os.clock()
	if now - (lastHit[player] or 0) < Settings.number("cooldown", cooldown) - 0.05 then
		reject("ติดคูลดาวน์")
	end
	lastHit[player] = now
	local humanoid = target:FindFirstChildOfClass("Humanoid")
	if humanoid.Health <= 0 then
		reject("หุ่นตายแล้ว รอเกิดใหม่")
	end
	local dealt = math.min(humanoid.Health, Settings.number("damage", damage))
	humanoid.Health -= dealt
	s.hits += 1
	s.damage += dealt
	if humanoid.Health <= 0 then
		s.kills += 1
		task.delay(3, function()
			if humanoid.Parent then
				humanoid:ChangeState(Enum.HumanoidStateType.Running)
				humanoid.Health = humanoid.MaxHealth
			end
		end)
	end
	return s
end

-- ปิดสถานะ Dead เพื่อให้หุ่นฟื้นได้
local function prepare(model)
	local h = model:FindFirstChildOfClass("Humanoid")
	if h then
		h:SetStateEnabled(Enum.HumanoidStateType.Dead, false)
	end
end
CollectionService:GetInstanceAddedSignal(Config.Tags.Dummy):Connect(prepare)
for _, m in ipairs(CollectionService:GetTagged(Config.Tags.Dummy)) do
	prepare(m)
end

Combat.forget = function(player)
	stats[player], lastHit[player] = nil, nil
end

Combat.actions = {
	["Combat.attack"] = function(player, p)
		return Combat.attack(player, p.target, p.damage, p.cooldown)
	end,
	["Combat.stats"] = statsOf,
	["Combat.reset"] = function(player)
		stats[player] = nil
		for _, m in ipairs(CollectionService:GetTagged(Config.Tags.Dummy)) do
			if Combat.isDummy(m) then
				local h = m:FindFirstChildOfClass("Humanoid")
				h.Health = h.MaxHealth
			end
		end
		return statsOf(player)
	end,
}

return Combat
