local DataStoreService = game:GetService("DataStoreService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Config = require(ReplicatedStorage.DevToolkit.Config)
local Settings = require(ReplicatedStorage.DevToolkit.Settings)

local Persistence = {}
local memory = {} -- สำรองเมื่อ DataStore ใช้ไม่ได้
local ok, store = pcall(DataStoreService.GetDataStore, DataStoreService, Config.DataStoreName)

local function key(player, slot)
	assert(slot == 1 or slot == 2 or slot == 3, "ช่องบันทึกต้องเป็น 1-3")
	return player.UserId .. ":" .. slot
end

Persistence.actions = {
	["Settings.save"] = function(player, p)
		local k, value = key(player, p.slot), Settings.sanitize(p.settings)
		memory[k] = value
		local saved = ok and pcall(store.SetAsync, store, k, value)
		return saved and "บันทึกถาวรแล้ว" or "บันทึกชั่วคราว (ยังไม่เปิด DataStore)"
	end,
	["Settings.load"] = function(player, p)
		local k = key(player, p.slot)
		local value = memory[k]
		if not value and ok then
			local got, data = pcall(store.GetAsync, store, k)
			assert(got, "โหลดจาก DataStore ไม่ได้")
			value = data
		end
		assert(value, "ช่องนี้ยังว่าง")
		return Settings.sanitize(value)
	end,
}

return Persistence
