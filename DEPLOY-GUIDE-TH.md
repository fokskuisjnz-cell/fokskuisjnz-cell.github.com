# คู่มือเปิดเว็บ NEXUS V7 บน Cloudflare Pages (สำหรับ Delta Executor)

## โครงสร้างไฟล์ในชุดนี้
- `public/index.html` + `public/manifest.json` — หน้าเว็บควบคุม (รองรับมือถือ & PWA)
- `functions/_middleware.js` — ระบบด่านตรวจ PIN (หน้าเว็บ) และ DELTA_KEY (ตัวรัน Delta)
- `functions/raw/[id].js` — ตัวเสิร์ฟสคริปต์ Luau พร้อม Anti-Leak กันคนเปิดดูบนเบราว์เซอร์
- `functions/api/*` — API หลังบ้านครบชุด (`scripts`, `cmd/[botId]`, `telemetry`, `config/[userId]`, `ai`, `proxy`, `search`)
- `delta-scripts/nexus-loader.lua` — ตัวโหลด C2 เต็มระบบสำหรับรันบน Delta
- `delta-scripts/starter-farm-hub.lua` — ตัวอย่างสคริปต์ Mobile Mini Hub
- `schema.sql` — คำสั่งสร้างตารางฐานข้อมูล Cloudflare D1

---

## ⚠️ ข้อควรรู้สำคัญก่อนอัปโหลด
ห้ามใช้วิธีลากโฟลเดอร์ลง "Direct Upload" ในหน้าเว็บ Cloudflare Dashboard เพราะ Direct Upload จะอัปโหลดเฉพาะไฟล์หน้าเว็บ (`public/`) แต่จะ **ไม่เปิดใช้งานโฟลเดอร์ `functions/`**
ให้เลือกวิธีใดวิธีหนึ่งด้านล่าง (ฟรี 100% ทั้งคู่):

### วิธีที่ 1: เชื่อม GitHub (ง่ายสุด ทำบนมือถือได้)
1. แตกไฟล์ `.zip` แล้วอัปโหลดไฟล์ทั้งหมดขึ้น GitHub Repository (ตั้งเป็น Private ได้)
2. เข้า Cloudflare Dashboard -> **Workers & Pages** -> **Create** -> **Pages** -> **Connect to Git**
3. เลือก Repo ของคุณ -> ตั้ง **Build output directory** เป็น `public` (ช่อง Build command เว้นว่าง) -> กด **Save and Deploy**

### วิธีที่ 2: Deploy ด้วย Wrangler (บนคอม)
```bash
npm install -g wrangler
wrangler login
wrangler pages deploy public --project-name nexus-v7-studio
```

---

## การผูกฐานข้อมูลและรหัสผ่าน (ทำครั้งเดียวใน Cloudflare Dashboard)
เข้าไปที่โปรเจกต์ Pages ของคุณ -> **Settings**:

1. **ผูก KV Namespace (จำเป็น):**
   - เมนู **Workers & Pages -> KV** -> สร้าง Namespace ชื่อ `NEXUS_KV`
   - กลับมาที่โปรเจกต์ Pages -> **Settings -> Functions -> KV namespace bindings**
   - Variable name: `NEXUS_KV` -> เลือก Namespace ที่สร้างไว้
2. **ผูก D1 Database (แนะนำสำหรับ C2 & Log ไม่ติดโควต้า):**
   - เมนู **Storage & Databases -> D1** -> สร้างฐานข้อมูล `nexus-v7-db`
   - เข้าแท็บ **Console** ของ D1 แล้วก๊อปโค้ดทั้งหมดในไฟล์ `schema.sql` ไปกด **Execute**
   - กลับมาที่โปรเจกต์ Pages -> **Settings -> Functions -> D1 database bindings**
   - Variable name: `NEXUS_DB` -> เลือก `nexus-v7-db`
3. **ตั้งค่ารหัสลับ (Environment variables -> Production):**
   - `NEXUS_PIN` = รหัสผ่านเข้าหน้าเว็บของคุณ (เช่น `123456`)
   - `DELTA_KEY` = คีย์ลับสำหรับ Delta ดึงสคริปต์ (เช่น `mysecret99`)
   - `RAW_KEY` = (แนะนำ) คีย์แยกสำหรับอ่านสคริปต์ `/raw/*` ถ้าไม่ตั้งจะใช้ `DELTA_KEY` แทน
   - `DELTA_CONFIG_KEY_<ROBLOX_USER_ID>` = (แนะนำเมื่อให้ Delta บันทึก Cloud Config) คีย์แยกต่อผู้ใช้ เช่น `DELTA_CONFIG_KEY_12345678`; อนุญาตเฉพาะ `POST /api/config/12345678` และห้ามใช้ค่าเดียวกับ `DELTA_KEY`
   - `GEMINI_API_KEY_1` ถึง `GEMINI_API_KEY_5` = Gemini Key Pool สูงสุด 5 คีย์ (ตั้งเฉพาะช่องที่มีคีย์จริง)
   - `OPENAI_API_KEY` = (ไม่บังคับ) ใช้เป็น Provider สำรอง
   - `GEMINI_API_KEY` = รองรับแบบเดิมเมื่อไม่ได้ตั้ง numbered keys
4. **กด Retry Deployment 1 ครั้ง** ที่แท็บ Deployments เพื่อให้ค่าทั้งหมดมีผล!

---

## หมายเหตุความปลอดภัย
- **ต้องตั้ง `NEXUS_PIN`** ไม่เช่นนั้น `/api/*` จะตอบ 503 ทั้งหมด
- **แยก `RAW_KEY` กับ `DELTA_KEY`:** `RAW_KEY` อยู่ในคำสั่ง `loadstring` ใช้อ่านสคริปต์ ส่วน `DELTA_KEY` ใช้กับบอท ถ้าแยกแล้ว ให้ใส่ `RAW_KEY` ในช่องบนหน้าเว็บและใน `nexus-loader.lua` ด้วย
- `DELTA_KEY` ใช้ได้เฉพาะ `GET /api/cmd/*`, `POST /api/telemetry`, `GET /api/config/*`; ไม่สามารถเขียน Cloud Config ได้
- `DELTA_CONFIG_KEY_<ROBLOX_USER_ID>` เป็นคีย์แยกต่อผู้ใช้ที่ใช้ได้เฉพาะ `POST /api/config/*`; ตั้งค่า Secret ใน Cloudflare และส่งคีย์ของผู้ใช้นั้นให้ Loader ผ่าน `getgenv().NEXUS_CONFIG_KEY` ขณะรัน ห้าม commit หรือเผยแพร่ค่านี้
- Loader ใช้ `request()` ส่งคีย์ผ่าน Header เท่านั้น ไม่มี fallback ที่ใส่คีย์ใน URL; หากไม่มี `request()` จะปฏิเสธการเชื่อมต่อ
- คำสั่ง `exec` ถูกปิดที่ API แล้ว ไม่มีการรองรับ Remote Code Execution
- AI Key Pool แสดงเฉพาะสถานะคีย์ ไม่แสดงค่าคีย์; การตั้งค่า/เปลี่ยน Secrets ต้องทำใน Cloudflare Dashboard โดยเจ้าของบัญชี

---

## การทดสอบรันบน Delta Executor
1. เปิดเว็บ `https://ชื่อโปรเจกต์ของคุณ.pages.dev`
2. ใส่ `NEXUS_PIN` และ `DELTA_KEY` ด้านบนแล้วกด **เชื่อมต่อ** (แถบสถานะต้องขึ้น `ONLINE • KV:✓`)
3. กด **ใส่เทมเพลต Delta Hub** -> กด **บันทึก & สร้างลิงก์ Delta**
4. กด **คัดลอกคำสั่ง Delta** แล้วนำไปวางรันในแอป Delta บนมือถือได้ทันที!
