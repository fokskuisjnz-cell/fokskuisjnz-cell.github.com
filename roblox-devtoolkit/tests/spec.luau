local data, failGet, writes = {}, false, 0
local store = {
	GetAsync = function(_, k) if failGet then error("down") end return data[k] end,
	SetAsync = function(_, k, v) writes += 1 data[k] = v end,
}
local tagged = {}
local services = {
	DataStoreService = { GetDataStore = function() return store end },
	CollectionService = {
		GetTagged = function() return {} end,
		HasTag = function(_, m, t) return tagged[m] == t end,
		GetInstanceAddedSignal = function() return { Connect = function() end } end,
	},
	Players = { GetPlayerFromCharacter = function(_, m) return m.owner end },
}
local game = { PlaceId = 1, GetService = function(_, n) return services[n] end }
local V = {}
V.__sub = function(a, b) return { Magnitude = math.abs(a.x - b.x) } end
V.__add = function(a) return a end
local function vec(x) return setmetatable({ x = x }, V) end
local C = {}
C.__index = { GetComponents = function(s) return s.x end }
C.__add = function(a) return a end
local CFrame = { new = function(x) return setmetatable({ x = x or 0 }, C) end }
local workspace = { FindFirstChildWhichIsA = function() return nil end }
local Enum = { HumanoidStateType = { Dead = 1, Running = 2 } }
local task = { delay = function() end }
local Config = load_Config()
local Settings = load_Settings()
local modules = { Config = Config, Settings = Settings }
local ref = { DevToolkit = { Config = "Config", Settings = "Settings" } }
game.GetService = function(_, n) return n == "ReplicatedStorage" and ref or services[n] end
local function require(n) return modules[n] end
local function typeofMock(v) return v.isModel and "Instance" or type(v) end
local function env(loader) return loader(game, {}, require, workspace, typeofMock, CFrame, nil, Enum, task) end

local function character(x)
	local root = { Position = vec(x) }
	local c = { at = x }
	function c:FindFirstChild() return root end
	function c:GetPivot() return CFrame.new(self.at) end
	function c:PivotTo(cf) self.at = cf.x end
	return c
end
local function throws(fn) return not pcall(fn) end

-- Teleport: บันทึก โหลดใหม่ และไม่เขียนทับเมื่อโหลดล้มเหลว
local alice = { UserId = 7, Character = character(42) }
local T = env(load_Teleport)
T.actions["Teleport.save"](alice, { name = "base" })
T.forget(alice)
alice.Character.at = 0
T.actions["Teleport.go"](alice, { name = "base" })
assert(alice.Character.at == 42, "จุดที่บันทึกหายหลังเข้าใหม่")
for i = 2, Config.MaxLocations do
	T.actions["Teleport.save"](alice, { name = "p" .. i })
end
assert(throws(function() T.actions["Teleport.save"](alice, { name = "over" }) end), "เกินจำนวนได้")
assert(throws(function() T.actions["Teleport.save"](alice, { name = "" }) end), "ชื่อว่างผ่าน")
T.forget(alice)
failGet = true
local before = writes
T.actions["Teleport.save"](alice, { name = "temp" })
assert(writes == before, "เขียนทับข้อมูลเดิมตอนโหลดล้มเหลว")
failGet = false
print("teleport ผ่าน")

-- Combat: เป้าหมาย ระยะ คูลดาวน์ สถิติ
local Combat = env(load_Combat)
local function model(x, hp, owner)
	local h = { Health = hp, MaxHealth = hp, Parent = true, ChangeState = function() end }
	local m = { isModel = true, owner = owner }
	function m:IsA() return true end
	function m:IsDescendantOf() return true end
	function m:FindFirstChildOfClass() return h end
	function m:GetPivot() return { Position = vec(x) } end
	return m, h
end
local bob = { Character = character(0) }
local dummy, dh = model(10, 30)
local far = model(500, 30)
local victim = model(5, 100, {})
tagged[dummy], tagged[far], tagged[victim] = "TestDummy", "TestDummy", "TestDummy"
assert(throws(function() Combat.attack(bob, victim, 20, 0.5) end), "ตีผู้เล่นได้")
assert(throws(function() Combat.attack(bob, model(5, 10), 20, 0.5) end), "ตีของไม่ติดแท็กได้")
assert(throws(function() Combat.attack(bob, far, 20, 0.5) end), "ตีนอกระยะได้")
local s = Combat.attack(bob, dummy, 20, 0.5)
assert(s.hits == 1 and dh.Health == 10, "ดาเมจผิด")
assert(throws(function() Combat.attack(bob, dummy, 20, 0.5) end), "คูลดาวน์ไม่ทำงาน")
local t0 = os.clock()
while os.clock() - t0 < 0.5 do end
s = Combat.attack(bob, dummy, 1e9, 0.5)
assert(s.kills == 1 and s.damage == 30 and s.rejected == 4, "สถิติผิด")
print("combat ผ่าน")
