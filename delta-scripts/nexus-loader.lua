--!optimize 2
--[[
    NEXUS V7 — Delta Mobile Bootstrapper & C2 Client
    - รองรับ Delta Executor (Android / iOS / PC)
    - ดึงสคริปต์หลักผ่าน Anti-Leak Header (request) พร้อม fallback เป็น game:HttpGet
    - ส่งสถานะบอทเข้า /api/telemetry และรอรับคำสั่งจากหน้าเว็บผ่าน /api/cmd/[botId]
    - ซิงก์การตั้งค่า Cloud Config อัตโนมัติผ่าน /api/config/[userId]
]]

local NEXUS = {
    BASE_URL    = "https://YOUR-SITE.pages.dev", -- แก้เป็นโดเมน Cloudflare Pages ของคุณ
    DELTA_KEY   = "YOUR_DELTA_KEY",              -- แก้ให้ตรงกับ DELTA_KEY ใน Cloudflare
    RAW_KEY     = "",                            -- ใส่เมื่อแยก RAW_KEY ใน Cloudflare (ว่าง = ใช้ DELTA_KEY)
    CONFIG_KEY  = (getgenv and getgenv().NEXUS_CONFIG_KEY) or "", -- Optional dedicated DELTA_CONFIG_KEY; do not commit its value
    SCRIPT_ID   = "hub",                         -- ชื่อ ID สคริปต์ที่เซฟไว้บนเว็บ (/raw/hub)
    POLL_SEC    = 8,                             -- ความถี่เช็กคำสั่งจากหน้าเว็บ (วินาที)
    HEARTBEAT   = 25,                            -- ความถี่ส่งสถานะบอท (วินาที)
}

local Players         = game:GetService("Players")
local HttpService     = game:GetService("HttpService")
local TeleportService = game:GetService("TeleportService")
local RunService      = game:GetService("RunService")

local LP     = Players.LocalPlayer
local BOT_ID = LP.Name .. "_" .. tostring(LP.UserId)

-- Cross-executor HTTP wrapper (Delta supports request / http_request)
local httpReq = (syn and syn.request) or (http and http.request) or http_request or request

local function nexusRequest(method, path, bodyTable, overrideKey)
    local fullUrl = NEXUS.BASE_URL .. path
    local key = overrideKey or NEXUS.DELTA_KEY
    if NEXUS.RAW_KEY ~= "" and string.sub(path, 1, 5) == "/raw/" then
        key = NEXUS.RAW_KEY
    end
    local headers = {
        ["X-Nexus-Key"] = key,
        ["X-Place-Id"]  = tostring(game.PlaceId),
        ["Content-Type"] = "application/json",
    }

    if httpReq then
        local ok, res = pcall(httpReq, {
            Url = fullUrl,
            Method = method,
            Headers = headers,
            Body = bodyTable and HttpService:JSONEncode(bodyTable) or nil,
        })
        if ok and res and (res.StatusCode == 200 or res.StatusCode == 201) then
            return true, res.Body
        end
        return false, res and res.StatusCode or "request_failed"
    end
    -- Do not fall back to HttpGet: query-string credentials leak into logs/history.
    return false, "secure_request_unavailable"
end

-- 1) Global Control Flag for your scripts
getgenv().NEXUS_STATE = getgenv().NEXUS_STATE or {
    Paused = false,
    Config = {},
    BaseUrl = NEXUS.BASE_URL,
    DeltaKey = NEXUS.DELTA_KEY,
}

-- 2) Load Cloud Config
local function loadCloudConfig()
    local ok, raw = nexusRequest("GET", "/api/config/" .. tostring(LP.UserId))
    if ok then
        local parsedOk, data = pcall(HttpService.JSONDecode, HttpService, raw)
        if parsedOk and data and data.config then
            getgenv().NEXUS_STATE.Config = data.config
            print("[NEXUS] Cloud Config synced.")
        end
    end
end

getgenv().NEXUS_SAVE_CONFIG = function(tbl)
    getgenv().NEXUS_STATE.Config = tbl
    if NEXUS.CONFIG_KEY == "" then
        warn("[NEXUS] Cloud config write disabled: set NEXUS_CONFIG_KEY at runtime and DELTA_CONFIG_KEY_<USER_ID> in Cloudflare.")
        return false, "config_key_not_set"
    end
    return nexusRequest("POST", "/api/config/" .. tostring(LP.UserId), { config = tbl }, NEXUS.CONFIG_KEY)
end

-- 3) Load & Run Main Script from /raw/[SCRIPT_ID]
local function loadMainScript(scriptId)
    local target = scriptId or NEXUS.SCRIPT_ID
    local ok, code = nexusRequest("GET", "/raw/" .. target .. "?minify=1")
    if ok and type(code) == "string" and #code > 0 then
        local fn, err = loadstring(code)
        if fn then
            task.spawn(fn)
            print("[NEXUS] Loaded /raw/" .. target)
            return true
        else
            warn("[NEXUS] Compile error:", err)
        end
    else
        warn("[NEXUS] Failed to fetch /raw/" .. target, code)
    end
    return false
end

-- 4) Server Hop helper
local function serverHop()
    local ok, raw = pcall(function()
        return game:HttpGet("https://games.roblox.com/v1/games/" .. game.PlaceId .. "/servers/Public?sortOrder=Asc&limit=50")
    end)
    if ok then
        local data = HttpService:JSONDecode(raw)
        if data and data.data then
            for _, srv in ipairs(data.data) do
                if srv.playing < srv.maxPlayers and srv.id ~= game.JobId then
                    TeleportService:TeleportToPlaceInstance(game.PlaceId, srv.id, LP)
                    return
                end
            end
        end
    end
    TeleportService:Teleport(game.PlaceId, LP)
end

-- 5) Execute incoming Web C2 Commands
local function handleCommand(cmd)
    local act = string.lower(tostring(cmd.action or ""))
    local payload = tostring(cmd.payload or "")
    print("[NEXUS C2] Executing:", act)

    if act == "pause" then
        getgenv().NEXUS_STATE.Paused = true
    elseif act == "resume" then
        getgenv().NEXUS_STATE.Paused = false
    elseif act == "hop" then
        serverHop()
    elseif act == "reload" then
        loadMainScript(payload ~= "" and payload or NEXUS.SCRIPT_ID)
    elseif act == "kill" then
        LP:Kick("[NEXUS C2] Remote Kill Switch Triggered")
    elseif act == "exec" and payload ~= "" then
        local fn, err = loadstring(payload)
        if fn then task.spawn(fn) else warn("[NEXUS Exec Err]", err) end
    end
end

-- 6) Remote Spy -> AI Auto-Generator helper
getgenv().NEXUS_SEND_REMOTE_LOG = function(logText, autoSaveId)
    local ok, res = nexusRequest("POST", "/api/ai", {
        mode = "remote_audit",
        prompt = logText,
        autoSaveId = autoSaveId or "",
    })
    print("[NEXUS AI Audit]", ok, res)
end

-- Start Boot Sequence
loadCloudConfig()
loadMainScript(NEXUS.SCRIPT_ID)

-- FPS sampler
local currentFps = 60
RunService.RenderStepped:Connect(function(dt)
    if dt > 0 then
        currentFps = math.floor(1 / dt)
    end
end)

-- Background C2 Command Poller
task.spawn(function()
    while task.wait(NEXUS.POLL_SEC) do
        local ok, raw = nexusRequest("GET", "/api/cmd/" .. BOT_ID)
        if ok then
            local decOk, data = pcall(HttpService.JSONDecode, HttpService, raw)
            if decOk and data and type(data.commands) == "table" then
                for _, cmd in ipairs(data.commands) do
                    pcall(handleCommand, cmd)
                end
            end
        end
    end
end)

-- Background Telemetry Heartbeat
task.spawn(function()
    while true do
        local status = getgenv().NEXUS_STATE.Paused and "PAUSED" or "RUNNING"
        nexusRequest("POST", "/api/telemetry", {
            botId   = BOT_ID,
            player  = LP.Name,
            placeId = tostring(game.PlaceId),
            status  = status,
            fps     = currentFps,
            level   = "Place:" .. tostring(game.PlaceId),
            note    = "Delta V7 Connected",
        })
        task.wait(NEXUS.HEARTBEAT)
    end
end)
