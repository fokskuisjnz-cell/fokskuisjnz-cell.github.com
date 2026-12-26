--!optimize 2
--[[
    NEXUS V7 — Mobile Mini Hub Starter (Delta Optimized)
    วางโค้ดนี้ในหน้าเว็บ NEXUS -> ช่อง ID ใส่ "hub" -> กดบันทึก
    จากนั้นรันจาก Delta ด้วย loadstring(game:HttpGet(...))()
]]

local Players      = game:GetService("Players")
local VirtualUser  = game:GetService("VirtualUser")
local RunService   = game:GetService("RunService")
local LP           = Players.LocalPlayer

-- Prevent duplicate UI
local old = game:GetService("CoreGui"):FindFirstChild("NexusMiniHub") or LP.PlayerGui:FindFirstChild("NexusMiniHub")
if old then old:Destroy() end

local state = {
    AntiAFK = true,
    SpeedBoost = false,
    Noclip = false,
    FpsCap30 = false,
}

-- Anti-AFK Connection
LP.Idled:Connect(function()
    if state.AntiAFK then
        VirtualUser:CaptureController()
        VirtualUser:ClickButton2(Vector2.new())
    end
end)

-- Noclip & Speed Loop
RunService.Stepped:Connect(function()
    local char = LP.Character
    if not char then return end
    if state.Noclip then
        for _, part in ipairs(char:GetDescendants()) do
            if part:IsA("BasePart") then
                part.CanCollide = false
            end
        end
    end
    local hum = char:FindFirstChildOfClass("Humanoid")
    if hum and state.SpeedBoost then
        hum.WalkSpeed = 36
    end
end)

-- Lightweight Native Mobile UI (Zero External Dependencies)
local gui = Instance.new("ScreenGui")
gui.Name = "NexusMiniHub"
gui.ResetOnSpawn = false
pcall(function() gui.Parent = game:GetService("CoreGui") end)
if not gui.Parent then gui.Parent = LP:WaitForChild("PlayerGui") end

local frame = Instance.new("Frame")
frame.Size = UDim2.new(0, 210, 0, 225)
frame.Position = UDim2.new(0.03, 0, 0.25, 0)
frame.BackgroundColor3 = Color3.fromRGB(15, 22, 36)
frame.BorderSizePixel = 0
frame.Active = true
frame.Draggable = true
frame.Parent = gui

local corner = Instance.new("UICorner")
corner.CornerRadius = UDim.new(0, 10)
corner.Parent = frame

local title = Instance.new("TextLabel")
title.Size = UDim2.new(1, 0, 0, 34)
title.BackgroundColor3 = Color3.fromRGB(0, 180, 216)
title.Text = "NEXUS V7 • DELTA HUB"
title.TextColor3 = Color3.fromRGB(9, 13, 22)
title.Font = Enum.Font.GothamBold
title.TextSize = 13
title.Parent = frame

local tCorner = Instance.new("UICorner")
tCorner.CornerRadius = UDim.new(0, 10)
tCorner.Parent = title

local layout = Instance.new("UIListLayout")
layout.Padding = UDim.new(0, 8)
layout.HorizontalAlignment = Enum.HorizontalAlignment.Center
layout.Parent = frame

local function addToggle(labelText, key, onChange)
    local btn = Instance.new("TextButton")
    btn.Size = UDim2.new(0.9, 0, 0, 34)
    btn.BackgroundColor3 = state[key] and Color3.fromRGB(16, 185, 129) or Color3.fromRGB(30, 41, 59)
    btn.TextColor3 = Color3.fromRGB(241, 245, 249)
    btn.Font = Enum.Font.GothamSemibold
    btn.TextSize = 12
    btn.Text = labelText .. ": " .. (state[key] and "ON" or "OFF")
    btn.Parent = frame

    local c = Instance.new("UICorner")
    c.CornerRadius = UDim.new(0, 6)
    c.Parent = btn

    btn.MouseButton1Click:Connect(function()
        state[key] = not state[key]
        btn.BackgroundColor3 = state[key] and Color3.fromRGB(16, 185, 129) or Color3.fromRGB(30, 41, 59)
        btn.Text = labelText .. ": " .. (state[key] and "ON" or "OFF")
        if onChange then pcall(onChange, state[key]) end
    end)
end

addToggle("Anti-AFK", "AntiAFK")
addToggle("Speed Boost (36)", "SpeedBoost", function(on)
    if not on and LP.Character then
        local h = LP.Character:FindFirstChildOfClass("Humanoid")
        if h then h.WalkSpeed = 16 end
    end
end)
addToggle("Noclip", "Noclip")
addToggle("Lock 30 FPS (AFK)", "FpsCap30", function(on)
    if setfpscap then setfpscap(on and 30 or 60) end
end)

print("[NEXUS V7] Mobile Mini Hub Loaded Successfully!")
