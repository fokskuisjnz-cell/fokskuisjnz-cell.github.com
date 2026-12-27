local Players = game:GetService("Players")
local UserInputService = game:GetService("UserInputService")

local UI = {}
UI.__index = UI

local BG, PANEL, ACCENT, TEXT = Color3.fromRGB(18, 20, 28), Color3.fromRGB(32, 36, 48), Color3.fromRGB(0, 170, 210), Color3.fromRGB(235, 238, 245)

local function make(class, props, parent)
	local o = Instance.new(class)
	for k, v in pairs(props) do
		o[k] = v
	end
	if o:IsA("GuiObject") then
		o.BorderSizePixel = 0
	end
	o.Parent = parent
	return o
end

local function textProps(extra)
	local p = { Font = Enum.Font.GothamMedium, TextSize = 14, TextColor3 = TEXT, BackgroundColor3 = PANEL, TextWrapped = true }
	for k, v in pairs(extra) do
		p[k] = v
	end
	return p
end

local function isPress(input)
	return input.UserInputType == Enum.UserInputType.MouseButton1 or input.UserInputType == Enum.UserInputType.Touch
end

function UI.new(title)
	local self = setmetatable({ rows = {}, order = 0, capturing = false, tabs = {}, panels = {} }, UI)
	local gui = make("ScreenGui", { Name = title, ResetOnSpawn = false }, Players.LocalPlayer:WaitForChild("PlayerGui"))
	self.gui = gui

	local window = make("Frame", { BackgroundColor3 = BG, Position = UDim2.fromOffset(20, 60), ClipsDescendants = true }, gui)
	self.window = window
	local bar = make("TextLabel", textProps({ Text = "  " .. title, Size = UDim2.new(1, 0, 0, 38), TextXAlignment = Enum.TextXAlignment.Left, Active = true }), window)
	local function barButton(text, offset, color)
		return make("TextButton", textProps({ Text = text, Size = UDim2.fromOffset(34, 30), Position = UDim2.new(1, offset, 0, 4), BackgroundColor3 = color or BG }), bar)
	end
	local minimize, maximize = barButton("_", -110), barButton("□", -74)
	self.panicBtn = barButton("!", -38, Color3.fromRGB(200, 50, 60))

	self.search = make("TextBox", textProps({ PlaceholderText = "ค้นหาฟีเจอร์...", Text = "", ClearTextOnFocus = false, Position = UDim2.fromOffset(6, 44), Size = UDim2.new(1, -12, 0, 30) }), window)
	self.tabBar = make("ScrollingFrame", { Position = UDim2.fromOffset(6, 80), Size = UDim2.new(1, -12, 0, 36), BackgroundTransparency = 1, ScrollBarThickness = 2, ScrollingDirection = Enum.ScrollingDirection.X, CanvasSize = UDim2.new(), AutomaticCanvasSize = Enum.AutomaticSize.X }, window)
	make("UIListLayout", { FillDirection = Enum.FillDirection.Horizontal, Padding = UDim.new(0, 4), SortOrder = Enum.SortOrder.LayoutOrder }, self.tabBar)
	self.list = make("ScrollingFrame", { Position = UDim2.fromOffset(6, 120), Size = UDim2.new(1, -12, 1, -126), BackgroundTransparency = 1, ScrollBarThickness = 4, CanvasSize = UDim2.new(), AutomaticCanvasSize = Enum.AutomaticSize.Y }, window)
	make("UIListLayout", { Padding = UDim.new(0, 4), SortOrder = Enum.SortOrder.LayoutOrder }, self.list)

	self.toasts = make("Frame", { AnchorPoint = Vector2.new(1, 1), Position = UDim2.new(1, -10, 1, -10), Size = UDim2.fromOffset(260, 300), BackgroundTransparency = 1 }, gui)
	make("UIListLayout", { VerticalAlignment = Enum.VerticalAlignment.Bottom, Padding = UDim.new(0, 4) }, self.toasts)

	local minimized, maximized = false, false
	local function layout()
		local view = workspace.CurrentCamera.ViewportSize
		local w = math.min(maximized and 620 or 340, view.X - 20)
		local h = math.min(maximized and 640 or 420, view.Y - 80)
		window.Size = UDim2.fromOffset(w, minimized and 38 or h)
	end
	layout()
	workspace.CurrentCamera:GetPropertyChangedSignal("ViewportSize"):Connect(layout)
	minimize.Activated:Connect(function()
		minimized = not minimized
		layout()
	end)
	maximize.Activated:Connect(function()
		maximized, minimized = not maximized, false
		layout()
	end)

	-- ปุ่มเปิด/ปิดสำหรับมือถือ
	local open = make("TextButton", textProps({ Text = "DEV", Size = UDim2.fromOffset(46, 30), Position = UDim2.new(0.5, -23, 0, 4), BackgroundColor3 = ACCENT }), gui)
	open.Activated:Connect(function()
		self:toggleVisible()
	end)

	local dragStart, startPos, dragInput
	bar.InputBegan:Connect(function(input)
		if isPress(input) then
			dragStart, startPos, dragInput = input.Position, window.Position, input
		end
	end)
	UserInputService.InputChanged:Connect(function(input)
		if dragStart and (input.UserInputType == Enum.UserInputType.MouseMovement or input == dragInput) then
			local d = input.Position - dragStart
			window.Position = UDim2.new(startPos.X.Scale, startPos.X.Offset + d.X, startPos.Y.Scale, startPos.Y.Offset + d.Y)
		elseif self.sliding and (input.UserInputType == Enum.UserInputType.MouseMovement or input.UserInputType == Enum.UserInputType.Touch) then
			self.sliding(input.Position.X)
		end
	end)
	UserInputService.InputEnded:Connect(function(input)
		if isPress(input) then
			dragStart, self.sliding = nil, nil
			self.list.ScrollingEnabled = true
		end
	end)

	self.search:GetPropertyChangedSignal("Text"):Connect(function()
		self:filter()
	end)
	return self
end

-- มีคำค้น: ค้นทุกแท็บ / ไม่มี: แสดงเฉพาะแท็บที่เลือก (แถวที่ไม่มีแท็บแสดงตลอด)
function UI:filter()
	local q = self.search.Text:lower()
	for _, row in ipairs(self.rows) do
		if q == "" then
			row.frame.Visible = row.tab == nil or row.tab == self.active
		else
			row.frame.Visible = row.text:lower():find(q, 1, true) ~= nil
		end
	end
	for _, panel in ipairs(self.panels) do
		panel.Visible = false
	end
end

function UI:select(name)
	self.active = name
	for tabName, button in pairs(self.tabs) do
		button.BackgroundColor3 = tabName == name and ACCENT or PANEL
	end
	self.search.Text = ""
	self:filter()
	self.list.CanvasPosition = Vector2.zero
end

function UI:add(class, text, props)
	self.order += 1
	local base = textProps({ Text = text, Size = UDim2.new(1, -6, 0, 32), LayoutOrder = self.order })
	for k, v in pairs(props or {}) do
		base[k] = v
	end
	local frame = make(class, base, self.list)
	table.insert(self.rows, { frame = frame, text = text, tab = self.current })
	frame.Visible = self.current == nil or self.current == self.active
	return frame
end

function UI:section(text)
	self.current = text
	local count = 0
	for _ in pairs(self.tabs) do
		count += 1
	end
	local b = make("TextButton", textProps({ Text = text, Size = UDim2.fromOffset(92, 30), LayoutOrder = count }), self.tabBar)
	self.tabs[text] = b
	b.Activated:Connect(function()
		self:select(text)
	end)
	if count == 0 then
		self:select(text)
	end
end

function UI:label(text)
	local l = self:add("TextLabel", text, { AutomaticSize = Enum.AutomaticSize.Y })
	return { set = function(_, v) l.Text = v end }
end

function UI:button(text, fn)
	self:add("TextButton", text).Activated:Connect(fn)
end

function UI:panicButton(fn)
	self.panicBtn.Activated:Connect(fn)
	self.current = nil
	self:button("PANIC: ปิดทุกฟีเจอร์", fn)
end

function UI:toggle(text, initial, fn)
	local b = self:add("TextButton", text)
	local control = { value = initial }
	local function paint()
		b.Text = text .. (control.value and "  [เปิด]" or "  [ปิด]")
		b.BackgroundColor3 = control.value and Color3.fromRGB(20, 140, 100) or PANEL
	end
	function control:set(v, silent)
		self.value = v
		paint()
		if not silent then
			fn(v)
		end
	end
	b.Activated:Connect(function()
		control:set(not control.value)
	end)
	paint()
	return control
end

function UI:slider(text, min, max, step, initial, fn)
	local row = self:add("TextLabel", text, { Size = UDim2.new(1, -6, 0, 46), TextYAlignment = Enum.TextYAlignment.Top })
	local track = make("TextButton", { Text = "", AutoButtonColor = false, Position = UDim2.new(0, 10, 1, -18), Size = UDim2.new(1, -20, 0, 12), BackgroundColor3 = BG }, row)
	local fill = make("Frame", { BackgroundColor3 = ACCENT }, track)
	local control = {}
	function control:set(v)
		self.value = v
		fill.Size = UDim2.fromScale((v - min) / (max - min), 1)
		row.Text = ("%s: %g"):format(text, v)
	end
	local function fromX(x)
		local alpha = math.clamp((x - track.AbsolutePosition.X) / math.max(1, track.AbsoluteSize.X), 0, 1)
		local v = min + math.floor((max - min) * alpha / step + 0.5) * step
		v = math.clamp(math.floor(v * 100 + 0.5) / 100, min, max)
		if v ~= control.value then
			control:set(v)
			fn(v)
		end
	end
	track.InputBegan:Connect(function(input)
		if isPress(input) then
			self.sliding = fromX
			self.list.ScrollingEnabled = false -- กันรายการเลื่อนตามนิ้ว
			fromX(input.Position.X)
		end
	end)
	control:set(initial)
	return control
end

function UI:dropdown(text, options, fn)
	local head = self:add("TextButton", text .. ": -")
	self.order += 1
	local panel = make("Frame", { Visible = false, BackgroundTransparency = 1, Size = UDim2.new(1, -6, 0, 0), AutomaticSize = Enum.AutomaticSize.Y, LayoutOrder = self.order }, self.list)
	make("UIListLayout", { Padding = UDim.new(0, 2) }, panel)
	table.insert(self.panels, panel)
	local control = {}
	function control:clear()
		head.Text = text .. ": -"
	end
	function control:setOptions(list)
		for _, child in ipairs(panel:GetChildren()) do
			if child:IsA("TextButton") then
				child:Destroy()
			end
		end
		for _, option in ipairs(list) do
			local b = make("TextButton", textProps({ Text = option, Size = UDim2.new(1, 0, 0, 28), BackgroundColor3 = BG }), panel)
			b.Activated:Connect(function()
				head.Text = text .. ": " .. option
				panel.Visible = false
				fn(option)
			end)
		end
	end
	head.Activated:Connect(function()
		panel.Visible = not panel.Visible
	end)
	control:setOptions(options)
	return control
end

function UI:textbox(placeholder)
	local box = self:add("TextBox", placeholder, { Text = "", PlaceholderText = placeholder, ClearTextOnFocus = false, ClipsDescendants = true })
	return {
		get = function() return box.Text end,
		set = function(_, v) box.Text = v end,
	}
end

function UI:keybind(text, settings, name, controls)
	local ui = self
	local b = self:add("TextButton", text)
	local control = {}
	function control:set(v)
		b.Text = text .. ": " .. v
	end
	b.Activated:Connect(function()
		if ui.capturing or not UserInputService.KeyboardEnabled then
			return
		end
		ui.capturing = true
		b.Text = text .. ": กดปุ่มที่ต้องการ..."
		local connection
		connection = UserInputService.InputBegan:Connect(function(input)
			if input.UserInputType == Enum.UserInputType.Keyboard then
				connection:Disconnect()
				settings[name] = input.KeyCode.Name
				control:set(settings[name])
				task.defer(function()
					ui.capturing = false
				end)
			end
		end)
	end)
	control:set(settings[name])
	controls[name] = control
end

function UI:toggleVisible()
	self.window.Visible = not self.window.Visible
end

function UI:notify(message)
	local t = make("TextLabel", textProps({ Text = tostring(message), Size = UDim2.new(1, 0, 0, 40), BackgroundColor3 = ACCENT }), self.toasts)
	task.delay(3, function()
		t:Destroy()
	end)
end

return UI
