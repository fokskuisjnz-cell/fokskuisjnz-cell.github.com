local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Players = game:GetService("Players")
local Settings = require(ReplicatedStorage.DevToolkit.Settings)

local Movement = {}
local state = {}    -- [player] = { walkSpeed, jumpPower }
local original = {} -- [humanoid] = ค่าเดิมของเกม

local function humanoidOf(player)
	return player.Character and player.Character:FindFirstChildOfClass("Humanoid")
end

local function apply(player)
	local s, h = state[player], humanoidOf(player)
	if not (s and h) then
		return
	end
	original[h] = original[h] or { h.WalkSpeed, h.JumpPower, h.UseJumpPower }
	h.UseJumpPower = true
	h.WalkSpeed = s.walkSpeed
	h.JumpPower = s.jumpPower
end

function Movement.reset(player)
	state[player] = nil
	local h = humanoidOf(player)
	local o = h and original[h]
	if o then
		h.WalkSpeed, h.JumpPower, h.UseJumpPower = o[1], o[2], o[3]
		original[h] = nil
	end
end

local function watch(player)
	player.CharacterAdded:Connect(function(character)
		local h = character:WaitForChild("Humanoid", 10)
		if h then
			h.AncestryChanged:Connect(function()
				if not h:IsDescendantOf(game) then
					original[h] = nil
				end
			end)
			task.defer(apply, player)
		end
	end)
end
Players.PlayerAdded:Connect(watch)
for _, p in ipairs(Players:GetPlayers()) do
	watch(p)
end

Movement.forget = function(player)
	state[player] = nil
end

Movement.actions = {
	["Movement.apply"] = function(player, payload)
		state[player] = {
			walkSpeed = Settings.number("walkSpeed", payload.walkSpeed),
			jumpPower = Settings.number("jumpPower", payload.jumpPower),
		}
		apply(player)
	end,
}

return Movement
