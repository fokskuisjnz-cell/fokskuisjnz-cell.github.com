local CollectionService = game:GetService("CollectionService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Config = require(ReplicatedStorage.DevToolkit.Config)

local Arena = {}

local function part(props, parent)
	local p = Instance.new("Part")
	p.Anchored = true
	for k, v in pairs(props) do
		p[k] = v
	end
	p.Parent = parent
	return p
end

local function rig(name, position, tag, color, folder)
	local model = Instance.new("Model")
	model.Name = name
	local root = part({ Name = "HumanoidRootPart", Size = Vector3.new(2, 2, 1), Position = position, Color = color }, model)
	part({ Name = "Head", Size = Vector3.new(1.2, 1.2, 1.2), Position = position + Vector3.new(0, 1.6, 0), Color = color }, model)
	local humanoid = Instance.new("Humanoid")
	humanoid.RequiresNeck = false
	humanoid.BreakJointsOnDeath = false
	humanoid.Parent = model
	model.PrimaryPart = root
	CollectionService:AddTag(model, tag)
	model.Parent = folder
	return model
end

function Arena.build()
	if workspace:FindFirstChild("DevToolkitArena") then
		return
	end
	local folder = Instance.new("Folder")
	folder.Name = "DevToolkitArena"
	folder.Parent = workspace
	part({ Name = "Floor", Size = Vector3.new(160, 1, 160), Position = Vector3.new(0, 0, 200) }, folder)
	for i = 1, 3 do
		rig("Dummy" .. i, Vector3.new(-20 + i * 10, 3, 220), Config.Tags.Dummy, Color3.fromRGB(200, 70, 70), folder)
	end
	rig("QuestGiver", Vector3.new(-30, 3, 190), Config.Tags.NPC, Color3.fromRGB(70, 130, 220), folder)
	for i = 1, 5 do
		local item = part({
			Name = "Resource" .. i, Size = Vector3.new(2, 2, 2), CanCollide = false,
			Position = Vector3.new(-30 + i * 10, 2, 170), Color = Color3.fromRGB(240, 200, 60),
		}, folder)
		CollectionService:AddTag(item, Config.Tags.Item)
	end
	for name, pos in pairs({ ArenaCenter = Vector3.new(0, 1, 200), DummyRange = Vector3.new(0, 1, 205), ItemField = Vector3.new(0, 1, 165) }) do
		local pad = part({ Name = name, Size = Vector3.new(4, 0.2, 4), Position = pos, CanCollide = false, Transparency = 0.5 }, folder)
		CollectionService:AddTag(pad, Config.Tags.Location)
	end
end

return Arena
