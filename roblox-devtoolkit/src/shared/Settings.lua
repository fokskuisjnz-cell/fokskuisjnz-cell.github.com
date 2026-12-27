-- ค่าตั้งต้นและการตรวจสอบ ใช้ร่วมกันทั้ง client และ server
local Settings = {}

Settings.Numbers = { -- { default, min, max, step }
	walkSpeed = { 16, 0, 100, 1 },
	jumpPower = { 50, 0, 200, 1 },
	flySpeed = { 50, 10, 150, 1 },
	airSpeed = { 24, 0, 100, 1 },
	maxJumps = { 2, 1, 10, 1 },
	fov = { 70, 30, 120, 1 },
	maxZoom = { 128, 10, 500, 1 },
	clockTime = { 14, 0, 24, 1 },
	damage = { 20, 1, 100, 1 },
	cooldown = { 0.5, 0.2, 5, 0.1 },
}
Settings.Booleans = {
	"highlightPlayers", "highlightNPCs", "highlightItems", "nameTags",
	"distance", "health", "boxes", "hitboxes",
}
Settings.Keys = { keyMenu = "RightShift", keyPanic = "P", keyFly = "F" }

function Settings.number(name, value)
	local spec = Settings.Numbers[name]
	if type(value) ~= "number" or value ~= value then
		return spec[1]
	end
	return math.clamp(value, spec[2], spec[3])
end

-- รับข้อมูลอะไรก็ได้ คืนตารางที่ครบและอยู่ในช่วงเสมอ (คีย์แปลกปลอมถูกทิ้ง)
function Settings.sanitize(input)
	local source = type(input) == "table" and input or {}
	local out = {}
	for name in pairs(Settings.Numbers) do
		out[name] = Settings.number(name, source[name])
	end
	for _, name in ipairs(Settings.Booleans) do
		out[name] = source[name] == true
	end
	for name, default in pairs(Settings.Keys) do
		local v = source[name]
		out[name] = (type(v) == "string" and #v > 0 and #v <= 20 and v:match("^%a+$")) and v or default
	end
	return out
end

return Settings
