# Roblox Dev Toolkit
เครื่องมือทดสอบสำหรับเกม **ของคุณเอง** ใน Roblox Studio ไม่ใช้ executor

## ติดตั้ง (ต้องใช้คอมพิวเตอร์)
**วิธีง่าย:** เปิด `DevToolkit.rbxlx` ใน Roblox Studio แล้วกด Play
(สนามทดสอบจะถูกสร้างอัตโนมัติ)

**ใส่ในเกมเดิม:** ติดตั้ง Rojo แล้วรัน `rojo serve` หรือสร้างเอง
| ตำแหน่งใน Studio | ชนิด | ไฟล์ |
|---|---|---|
| ReplicatedStorage/DevToolkit | Folder + ModuleScript | `src/shared/*` |
| ServerScriptService/DevToolkitServer | Script (ลูกเป็น ModuleScript) | `src/server/*` |
| StarterPlayerScripts/DevToolkitClient | LocalScript (ลูกเป็น ModuleScript) | `src/client/*` |

## ใช้งาน
- `RightShift` เปิด/ปิดเมนู, `F` บิน, `P` Panic (เปลี่ยนได้), มือถือใช้ปุ่ม `DEV`
- บิน: ปุ่มเดิน + `Space` ขึ้น / `Ctrl` ลง
- บันทึกถาวร: Game Settings → Security → Enable Studio Access to API Services (ต้อง publish เกมก่อน)
- แท็กวัตถุของคุณ: `TestDummy`, `TestNPC`, `TestItem`, `TestLocation`
- ไม่ต้องการสนามทดสอบ: `BuildTestArena = false` ใน `Config.lua`

## ใหม่ในรุ่นนี้
- เมนูแบ่งเป็นแท็บ (ช่องค้นหาค้นได้ทุกแท็บ)
- จุดวาร์ปที่บันทึกไว้อยู่ถาวรแยกตาม place และพรีเซ็ตช่อง 1 โหลดเองตอนเข้าเกม (ต้องเปิด API Services)
- แท็บตั้งค่ามี "ดูประวัติคำสั่ง" 30 รายการล่าสุด
- ทดสอบฝั่งเซิร์ฟเวอร์นอก Studio: `python3 tests/build.py && luau tests/run.luau`

## แสดงผลบนเว็บ NEXUS
1. ใน Studio เปิด `ServerScriptService/DevToolkitServer/WebConfig` แล้วใส่ `DELTA_KEY` ในช่อง `Key`
2. เกมเดิมของคุณ: เปิด Game Settings → Security → Allow HTTP Requests (ไฟล์ `.rbxlx` เปิดไว้ให้แล้ว)
3. กด Play แล้วเปิดเว็บ แท็บ "คุมบอท C2 & Log สด" กดอัปเดตสถานะ

ส่งข้อมูลทางเดียว ปุ่มสั่งบอทบนเว็บไม่มีผลกับ DevToolkit ถ้าแชร์ไฟล์เกมให้คนอื่น ให้ลบคีย์ก่อน

## ความปลอดภัย
- ในเกมที่เผยแพร่จะปิดทั้งหมด ถ้าจะเปิด ตั้ง `EnableInLiveServers = true` และใส่ `AuthorizedUserIds`
- เซิร์ฟเวอร์ตรวจสิทธิ์ ความถี่ และค่าทุกคำขอ โจมตีได้เฉพาะหุ่นที่ติดแท็ก
- บิน, ปิดการชน, กระโดดหลายครั้ง ทำงานฝั่ง client (ฟิสิกส์ตัวละครเป็นของ client) เซิร์ฟเวอร์ไม่ได้ตรวจส่วนนี้

## เช็กลิสต์ทดสอบใน Studio
- [ ] GUI ขึ้น ลาก ย่อ ขยาย ค้นหาได้
- [ ] บิน / ปิดการชน / กระโดดหลายครั้ง / ปรับความเร็ว
- [ ] บันทึกจุด วาร์ป กลับจุดเกิด
- [ ] ไฮไลต์ ป้ายชื่อ Hitbox FOV ความสว่าง
- [ ] โจมตีหุ่น สถิติเพิ่ม หุ่นฟื้นใน 3 วินาที
- [ ] รัน Regression แล้วผ่านครบ
- [ ] กด Panic แล้วทุกอย่างกลับค่าเดิม
- [ ] ตายแล้วเกิดใหม่ ยังใช้งานได้
- [ ] ลองใน Device Emulator (มือถือ) และดู Output ไม่มี error
