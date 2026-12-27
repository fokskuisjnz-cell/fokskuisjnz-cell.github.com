local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local UserInputService = game:GetService("UserInputService")

local player = Players.LocalPlayer

local Movement = {}
Movement.__index = Movement

local function parts()
	local c = player.Character
	if not c then
		return
	end
	return c, c:FindFirstChildOfClass("Humanoid"), c:FindFirstChild("HumanoidRootPart")
end

function Movement.new(settings)
	local self = setmetatable({
		settings = settings, flying = false, noclip = false,
		multiJump = false, airControl = false, jumps = 0, vertical = 0,
		collisions = {}, flyObjects = {},
	}, Movement)

	UserInputService.JumpRequest:Connect(function()
		local _, h = parts()
		if not (h and self.multiJump) or self.flying then
			return
		end
		local now = os.clock()
		if h.FloorMaterial == Enum.Material.Air and self.jumps < settings.maxJumps and now - (self.lastJump or 0) > 0.2 then
			self.jumps += 1
			self.lastJump = now
			h:ChangeState(Enum.HumanoidStateType.Jumping)
		end
	end)

	RunService.Stepped:Connect(function()
		local c, h, root = parts()
		if not (c and h and root) then
			return
		end
		if h.FloorMaterial ~= Enum.Material.Air then
			self.jumps = 1
		end
		if self.noclip then
			for _, p in ipairs(c:GetDescendants()) do
				if p:IsA("BasePart") and p.CanCollide then
					self.collisions[p] = true
					p.CanCollide = false
				end
			end
		end
		if self.flying then
			self:flyStep(h)
		elseif self.airControl and h.FloorMaterial == Enum.Material.Air and h.MoveDirection.Magnitude > 0 then
			local v = h.MoveDirection * settings.airSpeed
			root.AssemblyLinearVelocity = Vector3.new(v.X, root.AssemblyLinearVelocity.Y, v.Z)
		end
	end)

	player.CharacterAdded:Connect(function(c)
		table.clear(self.collisions)
		table.clear(self.flyObjects) -- ของเดิมถูกลบไปพร้อมตัวละคร
		c:WaitForChild("HumanoidRootPart", 10)
		if self.flying then
			self:setFly(true)
		end
	end)
	return self
end

function Movement:destroyFly()
	for _, o in ipairs(self.flyObjects) do
		o:Destroy()
	end
	table.clear(self.flyObjects)
end

function Movement:setFly(on)
	self:destroyFly()
	self.flying = on
	local _, _, root = parts()
	if not (on and root) then
		return
	end
	local attachment = Instance.new("Attachment")
	attachment.Parent = root
	local velocity = Instance.new("LinearVelocity")
	velocity.Attachment0 = attachment
	velocity.RelativeTo = Enum.ActuatorRelativeTo.World
	velocity.MaxForce = 1e6
	velocity.VectorVelocity = Vector3.zero
	velocity.Parent = root
	self.flyObjects = { velocity, attachment }
end

function Movement:flyStep(h)
	local velocity = self.flyObjects[1]
	if not velocity then
		return
	end
	local y = self.vertical
	if not UserInputService:GetFocusedTextBox() then
		if UserInputService:IsKeyDown(Enum.KeyCode.Space) then
			y = 1
		elseif UserInputService:IsKeyDown(Enum.KeyCode.LeftControl) then
			y = -1
		end
	end
	-- มือถือ: MoveDirection มาจากจอยสติ๊ก และกดปุ่มกระโดดค้างเพื่อลอยขึ้น
	if h.Jump then
		y = 1
	end
	velocity.VectorVelocity = (h.MoveDirection + Vector3.new(0, y, 0)) * self.settings.flySpeed
end

function Movement:setNoclip(on)
	self.noclip = on
	if not on then
		for p in pairs(self.collisions) do
			if p.Parent then
				p.CanCollide = true
			end
		end
		table.clear(self.collisions)
	end
end

function Movement:reset()
	self:setFly(false)
	self:setNoclip(false)
	self.multiJump, self.airControl, self.vertical = false, false, 0
end

return Movement
