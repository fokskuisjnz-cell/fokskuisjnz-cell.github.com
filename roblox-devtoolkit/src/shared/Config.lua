return {
	-- Studio อนุญาตเสมอ; เซิร์ฟเวอร์จริงปิดไว้เป็นค่าเริ่มต้น
	EnableInLiveServers = false,
	AuthorizedUserIds = {}, -- เช่น { 12345678 }
	BuildTestArena = true,  -- สร้างหุ่น/ไอเทม/NPC/จุดทดสอบให้อัตโนมัติ
	DataStoreName = "DevToolkit_v1",
	Tags = { Dummy = "TestDummy", NPC = "TestNPC", Item = "TestItem", Location = "TestLocation" },
	AttackRange = 60,
	MaxLocations = 20,
}
