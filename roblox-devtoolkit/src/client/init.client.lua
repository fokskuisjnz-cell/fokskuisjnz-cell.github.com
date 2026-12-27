local CollectionService = game:GetService("CollectionService")
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")
local UserInputService = game:GetService("UserInputService")

local player = Players.LocalPlayer
if not player:GetAttribute("DevToolkit") then
	-- รอสั้น ๆ ให้ server ตั้งค่าสิทธิ์ ถ้าไม่ได้สิทธิ์จะไม่สร้าง GUI
	local deadline = os.clock() + 10
	repeat
		task.wait(0.2)
	until player:GetAttribute("DevToolkit") or os.clock() > deadline
	if not player:GetAttribute("DevToolkit") then
		return
	end
end

local shared = ReplicatedStorage:WaitForChild("DevToolkit")
local Config = require(shared.Config)
local Settings = require(shared.Settings)
local remote = shared:WaitForChild("Request")

local UI = require(script.UI)
local Movement = require(script.Movement)
local Visuals = require(script.Visuals)

local settings = Settings.sanitize(nil)
local ui = UI.new("DevToolkit")
local movement = Movement.new(settings)
local visuals = Visuals.new(settings, Config)

local function request(action, payload, quiet)
	local ok, res = pcall(remote.InvokeServer, remote, action, payload)
	if not ok then
		res = { ok = false, error = "ติดต่อเซิร์ฟเวอร์ไม่ได้" }
	end
	if not res.ok and not quiet then
		ui:notify(res.error)
	end
	return res.ok, res.data
end

local controls = {} -- [ชื่อค่า] = control สำหรับรีเฟรชหลังโหลด

local function applyServer()
	request("Movement.apply", { walkSpeed = settings.walkSpeed, jumpPower = settings.jumpPower })
end

local function slider(name, label, onChange)
	local spec = Settings.Numbers[name]
	controls[name] = ui:slider(label, spec[2], spec[3], spec[4], settings[name], function(v)
		settings[name] = v
		if onChange then
			onChange()
		end
	end)
end

local function visualToggle(name, label)
	controls[name] = ui:toggle(label, settings[name], function(v)
		settings[name] = v
	end)
end

-- การเคลื่อนที่
ui:section("เคลื่อนที่")
local fly = ui:toggle("โหมดบิน (Fly)", false, function(v)
	movement:setFly(v)
end)
local noclip = ui:toggle("ปิดการชน (Collision test)", false, function(v)
	movement:setNoclip(v)
end)
local multi = ui:toggle("กระโดดหลายครั้ง", false, function(v)
	movement.multiJump = v
end)
local air = ui:toggle("ควบคุมกลางอากาศ", false, function(v)
	movement.airControl = v
end)
local flyDown = ui:toggle("บินลง (มือถือ)", false, function(v)
	movement.vertical = v and -1 or 0
end)
slider("walkSpeed", "ความเร็วเดิน", applyServer)
slider("jumpPower", "แรงกระโดด", applyServer)
slider("flySpeed", "ความเร็วบิน")
slider("airSpeed", "ความเร็วกลางอากาศ")
slider("maxJumps", "จำนวนครั้งกระโดด")

-- เทเลพอร์ต
ui:section("เทเลพอร์ต")
local coords = ui:label("พิกัด: -")
local chosen
local dropdown = ui:dropdown("จุดทดสอบ", {}, function(v)
	chosen = v
end)
local function refreshLocations(list)
	if list then
		dropdown:setOptions(list)
		if not table.find(list, chosen) then
			chosen = nil
			dropdown:clear()
		end
	end
end
ui:button("วาร์ปไปจุดที่เลือก", function()
	if chosen then
		request("Teleport.go", { name = chosen })
	end
end)
local locationName = ui:textbox("ชื่อจุดใหม่")
ui:button("บันทึกจุดปัจจุบัน", function()
	local ok, list = request("Teleport.save", { name = locationName:get() })
	if ok then
		refreshLocations(list)
	end
end)
ui:button("ลบจุดที่เลือก", function()
	if chosen then
		local ok, list = request("Teleport.delete", { name = chosen })
		if ok then
			refreshLocations(list)
		end
	end
end)
ui:button("ตั้งจุดเกิดที่นี่", function()
	request("Teleport.setSpawn")
end)
ui:button("กลับจุดเกิด", function()
	request("Teleport.returnSpawn")
end)

-- ภาพ
ui:section("ภาพ")
visualToggle("highlightPlayers", "ไฮไลต์ผู้เล่น")
visualToggle("highlightNPCs", "ไฮไลต์ NPC/หุ่น")
visualToggle("highlightItems", "ไฮไลต์ไอเทม")
visualToggle("nameTags", "ป้ายชื่อ")
visualToggle("distance", "แสดงระยะ")
visualToggle("health", "แสดงเลือด")
visualToggle("boxes", "กรอบ Bounding box")
visualToggle("hitboxes", "แสดง Hitbox หุ่น")
slider("fov", "มุมกล้อง (FOV)", function()
	visuals:camera()
end)
slider("maxZoom", "ซูมออกสูงสุด", function()
	visuals:camera()
end)
local bright = ui:toggle("สว่างเต็มที่", false, function(v)
	visuals:setBright(v)
end)
slider("clockTime", "เวลาในแมพ", function()
	visuals:setClock(settings.clockTime)
end)

-- ต่อสู้
ui:section("ต่อสู้")
local target
local targetLabel = ui:label("เป้าหมาย: -")
local statsLabel = ui:label("สถิติ: -")
local function showStats(s)
	if s then
		statsLabel:set(("ตี %d | ดาเมจ %d | ฆ่า %d | ถูกปฏิเสธ %d"):format(s.hits, s.damage, s.kills, s.rejected))
	end
end
local function pickTarget()
	local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
	local best, bestDistance = nil, math.huge
	for _, m in ipairs(CollectionService:GetTagged(Config.Tags.Dummy)) do
		local h = m:FindFirstChildOfClass("Humanoid")
		if root and m:IsA("Model") and h and h.Health > 0 and m:IsDescendantOf(workspace) then
			local d = (m:GetPivot().Position - root.Position).Magnitude
			if d < bestDistance then
				best, bestDistance = m, d
			end
		end
	end
	target = best
	targetLabel:set("เป้าหมาย: " .. (best and best.Name or "-"))
end
local function attack(quiet)
	if not target then
		pickTarget()
	end
	if target then
		local _, s = request("Combat.attack", { target = target, damage = settings.damage, cooldown = settings.cooldown }, quiet)
		showStats(s)
	end
end
ui:button("เลือกหุ่นใกล้สุด", pickTarget)
ui:button("โจมตี 1 ครั้ง", function()
	attack(false)
end)
local autoAttack = ui:toggle("โจมตีอัตโนมัติ", false, function() end)
local aim = ui:toggle("ช่วยเล็งไปที่หุ่น", false, function() end)
slider("damage", "ดาเมจจำลอง")
slider("cooldown", "คูลดาวน์ (วินาที)")
ui:button("รีเซ็ตสถิติและหุ่น", function()
	local _, s = request("Combat.reset")
	showStats(s)
end)

-- อัตโนมัติ
ui:section("อัตโนมัติ")
local report
for _, name in ipairs({ "Quest", "Resources", "NPC", "Inventory", "Reward", "Regression" }) do
	ui:button("รัน " .. name, function()
		report:set("กำลังรัน " .. name .. " ...")
		local ok, lines = request("Auto.run", { name = name })
		report:set(ok and table.concat(lines, "\n") or "-")
	end)
end
ui:button("หยุดการทดสอบ", function()
	request("Auto.stop")
end)
report = ui:label("ผล: -")

-- การตั้งค่า
ui:section("ตั้งค่า")
local function refresh()
	for name, control in pairs(controls) do
		control:set(settings[name])
	end
	visuals:camera()
	applyServer()
end
local function replace(new)
	-- แก้ตารางเดิม เพราะโมดูลอื่นถือ reference อยู่
	for k, v in pairs(Settings.sanitize(new)) do
		settings[k] = v
	end
	refresh()
end
local slot = 1
ui:dropdown("ช่องพรีเซ็ต (เริ่มที่ 1)", { "1", "2", "3" }, function(v)
	slot = tonumber(v)
end)
ui:button("บันทึกพรีเซ็ต", function()
	local ok, msg = request("Settings.save", { slot = slot, settings = settings })
	if ok then
		ui:notify(msg)
	end
end)
ui:button("โหลดพรีเซ็ต", function()
	local ok, data = request("Settings.load", { slot = slot })
	if ok then
		replace(data)
	end
end)
ui:button("รีเซ็ตเป็นค่าเริ่มต้น", function()
	replace(nil)
end)
local json = ui:textbox("JSON สำหรับนำเข้า/ส่งออก")
ui:button("ส่งออก JSON", function()
	json:set(HttpService:JSONEncode(settings))
end)
ui:button("นำเข้า JSON", function()
	local ok, data = pcall(HttpService.JSONDecode, HttpService, json:get())
	if ok and type(data) == "table" then
		replace(data)
	else
		ui:notify("JSON ไม่ถูกต้อง")
	end
end)
ui:keybind("ปุ่มเปิด/ปิดเมนู", settings, "keyMenu", controls)
ui:keybind("ปุ่ม Panic", settings, "keyPanic", controls)
ui:keybind("ปุ่มบิน", settings, "keyFly", controls)

local function panic()
	for _, t in ipairs({ fly, flyDown, noclip, multi, air, bright, autoAttack, aim }) do
		t:set(false, true)
	end
	for _, name in ipairs(Settings.Booleans) do
		settings[name] = false
		controls[name]:set(false, true)
	end
	movement:reset()
	visuals:reset()
	target = nil
	settings.walkSpeed, settings.jumpPower, settings.fov, settings.maxZoom = 16, 50, 70, 128
	for _, name in ipairs({ "walkSpeed", "jumpPower", "fov", "maxZoom" }) do
		controls[name]:set(settings[name])
	end
	request("Panic")
	ui:notify("ปิดฟีเจอร์ทดสอบทั้งหมดแล้ว")
end
local history
ui:button("ดูประวัติคำสั่ง", function()
	local ok, lines = request("History.get")
	if ok then
		history:set(#lines > 0 and table.concat(lines, "\n") or "ยังไม่มีประวัติ")
	end
end)
history = ui:label("ประวัติ: -")
ui:panicButton(panic)

UserInputService.InputBegan:Connect(function(input, processed)
	if processed or ui.capturing or input.UserInputType ~= Enum.UserInputType.Keyboard then
		return
	end
	local name = input.KeyCode.Name
	if name == settings.keyPanic then
		panic()
	elseif name == settings.keyMenu then
		ui:toggleVisible()
	elseif name == settings.keyFly then
		fly:set(not fly.value)
	end
end)

player.CharacterAdded:Connect(function()
	task.wait(0.5)
	if visuals.defaults then
		visuals:camera()
	end
end)

-- ต้องรันหลังสคริปต์กล้องของ Roblox
RunService:BindToRenderStep("DevToolkitAim", Enum.RenderPriority.Camera.Value + 1, function()
	if aim.value and target and target.Parent then
		local camera = workspace.CurrentCamera
		local goal = CFrame.lookAt(camera.CFrame.Position, target:GetPivot().Position)
		camera.CFrame = camera.CFrame:Lerp(goal, 0.15)
	end
end)

task.spawn(function()
	while true do
		task.wait(settings.cooldown)
		if autoAttack.value then
			local h = target and target:FindFirstChildOfClass("Humanoid")
			if not h or h.Health <= 0 then
				pickTarget()
			end
			attack(true)
		end
	end
end)

task.spawn(function()
	while true do
		local root = player.Character and player.Character:FindFirstChild("HumanoidRootPart")
		if root then
			local p = root.Position
			coords:set(("พิกัด: %.0f, %.0f, %.0f"):format(p.X, p.Y, p.Z))
		end
		visuals:update()
		task.wait(0.25)
	end
end)

-- โหลดพรีเซ็ตช่อง 1 อัตโนมัติ (เงียบถ้ายังไม่เคยบันทึก)
local loaded, preset = request("Settings.load", { slot = 1 }, true)
if loaded then
	replace(preset)
end

local ok, list = request("Teleport.list")
if ok then
	refreshLocations(list)
end
