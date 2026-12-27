local CollectionService = game:GetService("CollectionService")
local DataStoreService = game:GetService("DataStoreService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Config = require(ReplicatedStorage.DevToolkit.Config)

local Teleport = {}
local saved = {}  -- [player] = { [name] = CFrame }
local spawns = {} -- [player] = CFrame
local writable = {} -- [player] = true เมื่อโหลดข้อมูลเดิมสำเร็จ (กันเขียนทับด้วยค่าว่าง)
local ok, store = pcall(DataStoreService.GetDataStore, DataStoreService, Config.DataStoreName)

-- พิกัดของแต่ละ place แยกกัน
local function storeKey(player)
	return "loc:" .. game.PlaceId .. ":" .. player.UserId
end

local function locations(player)
	if saved[player] then
		return saved[player]
	end
	local got, data = false, nil
	if ok then
		got, data = pcall(store.GetAsync, store, storeKey(player))
	end
	if not saved[player] then -- อีกคำขออาจโหลดเสร็จก่อนระหว่างรอ
		local list = {}
		if got and type(data) == "table" then
			for name, c in pairs(data) do
				list[name] = CFrame.new(table.unpack(c))
			end
		end
		saved[player], writable[player] = list, got
	end
	return saved[player]
end

local function persist(player)
	if not writable[player] then
		return
	end
	local data = {}
	for name, cf in pairs(saved[player]) do
		data[name] = { cf:GetComponents() }
	end
	local done, err = pcall(store.SetAsync, store, storeKey(player), data)
	if not done then
		warn("[DevToolkit] บันทึกจุดวาร์ปไม่สำเร็จ: " .. tostring(err))
	end
end

local function character(player)
	local c = player.Character
	assert(c and c:FindFirstChild("HumanoidRootPart"), "ตัวละครยังไม่พร้อม")
	return c
end

local function cleanName(name)
	assert(type(name) == "string" and #name > 0 and #name <= 30, "ชื่อจุดต้องยาว 1-30 ตัว")
	return name
end

local function authored()
	local out = {}
	for _, p in ipairs(CollectionService:GetTagged(Config.Tags.Location)) do
		if p:IsA("BasePart") then
			out[p.Name] = p.CFrame + Vector3.new(0, 4, 0)
		end
	end
	return out
end

local function names(player)
	local set = authored()
	for name, cf in pairs(locations(player)) do
		set[name] = cf
	end
	local list = {}
	for name in pairs(set) do
		table.insert(list, name)
	end
	table.sort(list)
	return list
end

Teleport.forget = function(player)
	saved[player], spawns[player], writable[player] = nil, nil, nil
end

Teleport.actions = {
	["Teleport.list"] = names,
	-- client ส่งแค่ชื่อจุด พิกัดมาจากฝั่ง server เท่านั้น
	["Teleport.go"] = function(player, payload)
		local name = cleanName(payload.name)
		local cf = locations(player)[name] or authored()[name]
		assert(cf, "ไม่พบจุดนี้")
		character(player):PivotTo(cf)
	end,
	["Teleport.save"] = function(player, payload)
		local name = cleanName(payload.name)
		local mine = locations(player)
		local count = 0
		for _ in pairs(mine) do
			count += 1
		end
		assert(mine[name] or count < Config.MaxLocations, "บันทึกจุดครบจำนวนแล้ว")
		mine[name] = character(player):GetPivot()
		persist(player)
		return names(player)
	end,
	["Teleport.delete"] = function(player, payload)
		locations(player)[cleanName(payload.name)] = nil
		persist(player)
		return names(player)
	end,
	["Teleport.setSpawn"] = function(player)
		spawns[player] = character(player):GetPivot()
	end,
	["Teleport.returnSpawn"] = function(player)
		local cf = spawns[player]
		if not cf then
			local spawn = workspace:FindFirstChildWhichIsA("SpawnLocation", true)
			cf = spawn and spawn.CFrame + Vector3.new(0, 5, 0) or CFrame.new(0, 10, 0)
		end
		character(player):PivotTo(cf)
	end,
}

return Teleport
