local CollectionService = game:GetService("CollectionService")
local Lighting = game:GetService("Lighting")
local Players = game:GetService("Players")

local player = Players.LocalPlayer

local Visuals = {}
Visuals.__index = Visuals

function Visuals.new(settings, config)
	local folder = Instance.new("Folder")
	folder.Name = "DevToolkitVisuals"
	folder.Parent = workspace
	return setmetatable({ settings = settings, config = config, folder = folder, entries = {} }, Visuals)
end

function Visuals:collect()
	local found = {}
	for _, p in ipairs(Players:GetPlayers()) do
		if p ~= player and p.Character then
			found[p.Character] = "Player"
		end
	end
	for kind, tag in pairs({ NPC = self.config.Tags.NPC, Dummy = self.config.Tags.Dummy, Item = self.config.Tags.Item }) do
		for _, i in ipairs(CollectionService:GetTagged(tag)) do
			if i:IsDescendantOf(workspace) then
				found[i] = kind
			end
		end
	end
	return found
end

function Visuals:create(target, kind)
	local holder = Instance.new("Folder")
	holder.Parent = self.folder
	local highlight = Instance.new("Highlight")
	highlight.Adornee = target
	highlight.FillColor = kind == "Player" and Color3.fromRGB(80, 200, 255)
		or kind == "Item" and Color3.fromRGB(255, 210, 60) or Color3.fromRGB(255, 90, 90)
	highlight.Parent = holder
	local box = Instance.new("SelectionBox")
	box.Adornee = target
	box.LineThickness = 0.05
	box.Parent = holder
	local hitbox = Instance.new("BoxHandleAdornment")
	hitbox.Adornee = target:IsA("Model") and target.PrimaryPart or target
	hitbox.Size = hitbox.Adornee and hitbox.Adornee.Size or Vector3.one
	hitbox.Transparency = 0.6
	hitbox.AlwaysOnTop = true
	hitbox.ZIndex = 5
	hitbox.Color3 = Color3.fromRGB(255, 0, 200)
	hitbox.Parent = holder
	local board = Instance.new("BillboardGui")
	board.Adornee = target:IsA("Model") and (target:FindFirstChild("Head") or target.PrimaryPart) or target
	board.Size = UDim2.fromOffset(160, 40)
	board.StudsOffset = Vector3.new(0, 2.5, 0)
	board.AlwaysOnTop = true
	local label = Instance.new("TextLabel")
	label.Size = UDim2.fromScale(1, 1)
	label.BackgroundTransparency = 1
	label.TextColor3 = Color3.new(1, 1, 1)
	label.TextStrokeTransparency = 0
	label.TextSize = 14
	label.Font = Enum.Font.GothamMedium
	label.Parent = board
	board.Parent = holder
	return { holder = holder, kind = kind, highlight = highlight, box = box, hitbox = hitbox, board = board, label = label }
end

function Visuals:update()
	local s = self.settings
	local found = self:collect()
	for target, entry in pairs(self.entries) do
		if not found[target] then
			entry.holder:Destroy()
			self.entries[target] = nil
		end
	end
	local camera = workspace.CurrentCamera
	for target, kind in pairs(found) do
		local e = self.entries[target]
		if not e and not (target:IsA("Model") and not target.PrimaryPart) then
			e = self:create(target, kind)
			self.entries[target] = e
		end
		if not e then
			continue -- โมเดลยังโหลดไม่ครบ
		end
		local show = (kind == "Player" and s.highlightPlayers) or (kind == "Item" and s.highlightItems)
			or ((kind == "NPC" or kind == "Dummy") and s.highlightNPCs)
		e.highlight.Enabled = show
		e.box.Visible = s.boxes
		e.hitbox.Visible = s.hitboxes and kind == "Dummy"
		local lines = {}
		if s.nameTags then
			table.insert(lines, target.Name)
		end
		if s.distance then
			table.insert(lines, ("%.0f studs"):format((target:GetPivot().Position - camera.CFrame.Position).Magnitude))
		end
		local h = target:FindFirstChildOfClass("Humanoid")
		if s.health and h then
			table.insert(lines, ("HP %.0f/%.0f"):format(h.Health, h.MaxHealth))
		end
		e.board.Enabled = #lines > 0
		e.label.Text = table.concat(lines, " | ")
	end
end

function Visuals:camera()
	self.defaults = self.defaults or { workspace.CurrentCamera.FieldOfView, player.CameraMaxZoomDistance }
	workspace.CurrentCamera.FieldOfView = self.settings.fov
	player.CameraMaxZoomDistance = self.settings.maxZoom
end

local function remember(self)
	self.lighting = self.lighting or {
		Brightness = Lighting.Brightness, Ambient = Lighting.Ambient, ClockTime = Lighting.ClockTime,
		FogEnd = Lighting.FogEnd, GlobalShadows = Lighting.GlobalShadows,
	}
end

function Visuals:setBright(on)
	remember(self)
	if on then
		Lighting.Brightness, Lighting.Ambient = 3, Color3.fromRGB(180, 180, 180)
		Lighting.FogEnd, Lighting.GlobalShadows = 1e6, false
	else
		for _, k in ipairs({ "Brightness", "Ambient", "FogEnd", "GlobalShadows" }) do
			Lighting[k] = self.lighting[k]
		end
	end
end

function Visuals:setClock(t)
	remember(self)
	Lighting.ClockTime = t
end

function Visuals:reset()
	if self.lighting then
		for k, v in pairs(self.lighting) do
			Lighting[k] = v
		end
		self.lighting = nil
	end
	if self.defaults then
		workspace.CurrentCamera.FieldOfView, player.CameraMaxZoomDistance = self.defaults[1], self.defaults[2]
		self.defaults = nil
	end
	for _, e in pairs(self.entries) do
		e.holder:Destroy()
	end
	table.clear(self.entries)
end

return Visuals
