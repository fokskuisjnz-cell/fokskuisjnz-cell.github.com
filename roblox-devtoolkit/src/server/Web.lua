-- ส่งสถานะและผลทดสอบไปแสดงในแท็บ "คุมบอท C2 & Log สด" ของเว็บ NEXUS (ส่งอย่างเดียว ไม่รับคำสั่ง)
local HttpService = game:GetService("HttpService")
local WebConfig = require(script.Parent.WebConfig)

local Web = {}
local warned = false

function Web.enabled()
	return WebConfig.Key ~= ""
end

function Web.report(player, status, note)
	if not Web.enabled() then
		return
	end
	task.spawn(function()
		local ok, res = pcall(HttpService.RequestAsync, HttpService, {
			Url = WebConfig.Url .. "/api/telemetry",
			Method = "POST",
			Headers = { ["Content-Type"] = "application/json", ["X-Nexus-Key"] = WebConfig.Key },
			Body = HttpService:JSONEncode({
				botId = "studio_" .. player.UserId,
				player = player.Name,
				placeId = tostring(game.PlaceId),
				status = status,
				fps = math.floor(workspace:GetRealPhysicsFPS()),
				note = note,
			}),
		})
		if (not ok or not res.Success) and not warned then
			warned = true -- เตือนครั้งเดียว ไม่ให้ Output ท่วม
			warn("[DevToolkit] ส่งข้อมูลขึ้นเว็บไม่ได้: " .. tostring(ok and res.StatusCode or res))
		end
	end)
end

return Web
