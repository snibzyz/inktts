# INKTTS — Project Memory

INKTTS เป็น **เครื่องมือ batch TTS ภาษาไทย** ในตระกูลเดียวกับ INKIDEA / INKCRAW
สร้างบน Electron + React + TypeScript + Vite + Tailwind
แปลงไฟล์ `.txt` เป็นเสียง `.m4a` ผ่านบริการฟรี 4 ตัว (Edge / Google / ResponsiveVoice / Bing)
ไม่ต้องใช้ API key, ไม่ต้องลง Python หรือ ffmpeg แยก (ฝัง ffmpeg-static เข้ามา)

> เคยเป็น Python + CustomTkinter (อยู่ใน `.old/`) — port มาเป็น Electron แล้วใน 2026-05

---

## 1. Product Goal

- กล่อง batch TTS ที่กดทีเดียวแล้วได้ไฟล์เสียง `.m4a` หลายไฟล์
- ผู้ใช้วาง `.txt` ใน `input/` → เลือกบริการ + พรีเซต → กดเริ่ม → ได้ `.m4a` ใน `output/<service>/`
- UI ภาษาไทย เน้น operator-friendly (preset น้อย ๆ + ปุ่มน้อย เห็นสถานะชัด)
- คุณภาพเทียบเท่า app.py เดิม 1:1 (sidebar เลือกบริการ, 3 ปุ่มหลัก, log panel, progress per file)
- รองรับ auto-update ผ่าน GitHub Releases (portable .exe มี custom helper-cmd swap)

## 2. Repository Structure

```
INKTTS/
├── .app/
│   └── shell/                    ← Electron + React (1 เดียว — เหมือน INKCRAW)
│       ├── electron/             ← main process
│       │   ├── main.cjs
│       │   ├── preload.cjs
│       │   ├── autoUpdate.cjs
│       │   ├── portableUpdate.cjs ← custom helper-cmd swap (จาก INKCRAW)
│       │   ├── ipc/              ← window.cjs, fs.cjs, tts.cjs
│       │   ├── tts/              ← engine + runner (Node)
│       │   │   ├── runner.cjs    ← orchestrator (port ของ run_batch จาก _lib.py)
│       │   │   ├── splitter.cjs  ← splitLines / splitChars
│       │   │   ├── adaptive.cjs  ← AdaptiveLimiter + Semaphore
│       │   │   ├── ffmpeg.cjs    ← concat ผ่าน ffmpeg-static
│       │   │   ├── edge.cjs      ← Edge TTS (msedge-tts)
│       │   │   ├── google.cjs    ← Google Translate TTS (HTTP)
│       │   │   ├── responsivevoice.cjs ← RV TTS (HTTP + key scrape)
│       │   │   ├── bing.cjs      ← Bing engine (retry ในตัว + atomic write)
│       │   │   ├── bingTts.cjs   ← Bing Translator client (session/token + tfettts)
│       │   │   └── merge.cjs     ← merge_groups port
│       │   ├── helpers/
│       │   │   ├── logger.cjs    ← file + console logger
│       │   │   └── paths.cjs     ← appRoot/input/output/cache/ffmpeg
│       │   └── __tests__/        ← smoke-*.cjs (node) + *.test.mjs (vitest: `pnpm test`)
│       └── src/                  ← renderer (React)
│           ├── App.tsx
│           ├── main.tsx
│           ├── index.css
│           ├── components/       ← Sidebar, ServicePanel, MergePanel, SettingsPanel, FileRow, FieldRenderer, StatusBar, UpdateBanner
│           ├── ui/               ← AppButton, AppCard, MacPanel, MacFieldLabel, MacHint, Codicon, Input, Select, cn  (copy จาก INKIDEA hub)
│           ├── lib/services.ts   ← service def + presets
│           ├── state/store.ts    ← zustand
│           └── types/inktts.d.ts ← preload bridge types
├── .old/                         ← Python app เดิม (read-only reference)
├── .claude/                      ← CLAUDE.md (ไฟล์นี้)
├── input/                        ← .txt ที่จะแปลง (gitignored)
├── output/                       ← .m4a ผลลัพธ์ (gitignored)
├── _cache/                       ← chunk ระหว่าง process (gitignored)
├── inktts.ico / inktts.png
├── package.json (workspace)
├── pnpm-workspace.yaml
├── start.bat / install.bat
└── README.md
```

## 3. UI Design System — ตามตระกูล INKIDEA

- **Tailwind tokens** — copy ทั้งชุดจาก INKIDEA `tailwind.config.js` (`vscode.*`) — ห้าม hardcode hex
- **UI primitives** — copy จาก INKIDEA `shared/ui/`:
  - `AppButton` (tone: primary/zinc/.. + variant: solid/flat/chrome/icon)
  - `AppCard` (title + description + action + body)
  - `Codicon` (wrapper รอบ `@vscode/codicons`)
  - `MacPanel`, `MacFieldLabel`, `MacHint`
- **Icons** — ใช้ `Codicon` เท่านั้น (codicon-* names) — ห้าม emoji ใน source
- **ฟอนต์** — Tahoma + Segoe UI + system-ui
- **ขนาด** — input/select/button height 36px (`h-9`), text-[12px]/[13px], rounded-sm
- **Sidebar** — 200px fixed, bg-vscode-sidebar
- **Status bar** — 24px ล่างสุด, สีตาม kind (ok=green, fail=red, run=statusbar blue)

## 4. TTS Engine Architecture

4 engines ในโฟลเดอร์ `electron/tts/` (ลงทะเบียนใน `ENGINES` ของ `runner.cjs`) — แต่ละตัว export:
```js
{
  fetchChunk: async ({ text, outPath, ...opts }) => void,
  DEFAULT_BATCH_SIZE: number,
  DEFAULT_CONNECTIONS_PER_FILE: number,
  API_MAX_CONNECTIONS: number,
  splitMode: 'lines' | 'chars',
}
```

**Edge** — ใช้ `msedge-tts` (WebSocket) — voice/rate options. ไม่ต้อง split โดย char limit (รับยาวได้)
**Google** — HTTP GET `translate.google.com/translate_tts?...` ผ่าน Electron `net.request` — UA rotation + jitter
**ResponsiveVoice** — HTTP GET พร้อม scrape live key จาก homepage (fallback keys: b08U7IYJ, FQ9r4hgY, HY7lTyiS) — char limit 100/chunk
**Bing** (เพิ่ม 30-09-2026) — เสียง Premwadee/Niwat ผ่าน Bing Translator (`bing.com/tfettts`) — ใช้ตอน Edge ช้าฝั่ง Microsoft
- `bingTts.cjs`: GET `bing.com/translator` → แกะ `IG` / `data-iid` / `params_AbusePreventionHelper=[key,"token",ttl]` + cookie → POST `tfettts` (ssml/token/key) · 401/403/429 → ทิ้ง session ขอใหม่ · global fetch (ไม่มี proxy)
- `bing.cjs`: ลองใหม่ในตัวสูงสุด 8 ครั้ง เว้น 200ms (HTTP 5xx / timeout / too-small / เส้นหลุด) · session error พัก 1.5 วิ · HTTP 400 โยนทันที · งบรวม 50 วิ (< runner attempt timeout 60 วิ) · byte floor 60 bytes/ตัวอักษร (ไม่มี WordBoundary)
- splitter แบบบรรทัดเหมือน Edge · คุณภาพ mp3 16 kHz 32 kbps · จาก IP เดียว ~10 พร้อมกันไม่เจอ error, ~40 เจอ HTTP 500 ~11% → พรีเซตเริ่มต้น index 1 = 10 · "เร็ว" = 24
- ไม่ใช่ API ทางการ — ถ้าหน้า translator เปลี่ยน `parseSessionPage` จะคืน null → error "เปิด session ไม่ได้"

**ค่าช่องเสียงจาก INKOS** (`helpers/voiceRemoteConfig.cjs` ไฟล์เดียวกับ INKIDEA แก้ที่ INKIDEA ก่อน) — `GET os.inkrealm.co/api/v1/voice_config`: เปิดปิดช่อง ที่อยู่ User-Agent จำนวนตัวอักษร อ่านครั้งเดียวตอนเริ่มงาน ช่องที่ปิดไปช่องที่ใช้เสียงเดิมก่อน ล้มติดกัน 3 ท่อนถามใหม่ทันที ดึงไม่ได้ = ค่าในตัว
**ค่าเริ่มต้น = Bing** (Pete 19 ธ.ค. 69 "default ทุกโปรแกรมก็กลายเป็น bing") เพราะ Edge Premwadee ตอบไฟล์ว่าง 60 ถึง 80% คนที่เคยเปิดโปรแกรมแล้วอยู่ช่องเดิม

**Common** — chunks เป็น .mp3 → ffmpeg concat → .m4a (AAC 128k)

**Runner** (`runner.cjs`):
- `TTSJob` class — รับ files + service + options
- prepare แต่ละไฟล์ → split → spawn parallel chunk fetch
- batchSize × connectionsPerFile = total concurrency cap
- AdaptiveLimiter หด/คืน cap ตาม fail rate
- ffmpeg concat สุดท้าย → emit `prog` events ผ่าน IPC

## 5. IPC Surface (preload → renderer ผ่าน `window.inktts`)

| Namespace | Methods |
|---|---|
| `app` | version, checkUpdate, applyUpdate, onUpdateAvailable, onUpdateProgress |
| `window` | minimize, maximize, close, toggleDevTools, reload |
| `fs` | getAppRoot, listInputFiles, listGlob, chooseFolder, chooseFiles, revealFolder, openExternal, exists |
| `tts` | start, cancel, onEvent (prog/limit/log/done/error) |
| `merge` | start, detect, onLog, onDone |

## 6. Auto-Update — Win (Setup + Portable) + Mac

Release ทุกตัว ship **ทั้ง NSIS Setup + Portable** (เหมือน INKCRAW/INKIDEA) ใน `portableUpdate.cjs`
ตรวจจับโหมดด้วย `getWinMode()`: `portable` (มี `PORTABLE_EXECUTABLE_FILE`) / `installed` (NSIS, `app.isPackaged` แต่ไม่ใช่ portable)

1. ทุก 30 นาที (และ 5 วิหลังเปิดแอพ) ถาม INKOS `/api/v1/program_releases?program=inktts` (`helpers/signedUpdate.cjs`) รับเฉพาะรุ่นที่ Pete เซ็นรับรองไฟล์แล้ว ปล่อยรุ่นแล้วต้องเซ็นทันทีด้วย `INKOS/scripts/sign-program-release.mjs --program inktts --version X.Y.Z --upload`
2. ถ้ามีรุ่นใหม่ที่เซ็นแล้ว → emit `app:updateAvailable` + silent stage ไฟล์ตามโหมด:
   - portable → `INKTTS-Portable-<v>.exe`
   - installed → `INKTTS-Setup-<v>.exe`
3. stage เสร็จ → emit `app:updateDownloaded` → UI แสดงปุ่ม "รีสตาร์ทเดี๋ยวนี้" (mode='portable' = auto ทั้งคู่)
4. apply (กดปุ่ม หรือ `applyStagedOnQuit` ตอนปิดแอพ) → spawn helper.cmd hidden ผ่าน VBS:
   - portable → `move /Y` swap .exe → `start` ใหม่
   - installed → `Setup.exe --updated /S --force-run` (NSIS silent + relaunch)
5. แอพปัจจุบัน `app.quit()`

> Mac (ad-hoc signed) → `macUpdate.cjs` manual zip swap (Squirrel.Mac ต้องการ Developer ID)
> `canAutoApply()` = portable หรือ installed · ไฟล์ stage ต้องตรงกับใบรับรอง (ขนาด + SHA-256) ตรวจหลังโหลดและก่อนติดตั้ง

โน้ตรุ่น = `docs/release-notes-vX.Y.Z.md` (workflow ใช้ไฟล์นี้เป็นเนื้อหน้า Release)

## 7. Workflow

- **Dev**: `pnpm dev` — concurrently รัน Vite (port 5473) + Electron
- **Build**: `pnpm build` — Vite production build → `dist/`
- **Package**: `pnpm package:win` → `release/INKTTS-Portable-<v>.exe`
- **Smoke test**:
  - `pnpm test` — vitest (`electron/__tests__/*.test.mjs`)
  - `pnpm smoke:tts edge|google|rv|bing` — รัน engine ตรง ๆ บน 200-char sample → ตรวจว่าได้ `.m4a` > 1KB
  - `pnpm smoke:merge` — รัน merge บน `output/edge/*.m4a` ที่มีอยู่แล้ว
  - `pnpm smoke:queue [edge,google,rv]` — full queue test: รันคิวจริงผ่านทุก engine เรียงกัน → ตรวจ sequential + `.m4a` faststart + timing + persistence (default ครบ 3 engine)

## 8. Verification Rules — ห้ามรายงานเสร็จก่อนเทส

ตามกฎเดียวกับ INKCRAW (10.2/10.3):
- ทุก engine ต้องผ่าน `pnpm smoke:tts <name>` และ verify ไฟล์ `.m4a` > 1KB
- merge tool ต้องผ่าน `pnpm smoke:merge` และเห็นไฟล์รวม > 1KB
- ห้าม mark "เสร็จ" จนกว่าจะมี output file จริง
- ถ้าเปลี่ยน engine code → re-run smoke ก่อน commit

## 9. Port Numbers (unique ต่อแอป)

| App | Vite port |
|---|---|
| INKIDEA | 5173 |
| INKCRAW | 5273 |
| INKWRIGHT | 5373 |
| **INKTTS** | **5473** |

ห้ามเปลี่ยน port ของ INKTTS โดยไม่อัพเดต `vite.config.ts` + `dev:electron` พร้อมกัน

## 10. รักษา UX สม่ำเสมอข้ามแอป

- ใช้ token `vscode-*` ของ INKIDEA hub เป็นหลัก — copy ทั้งชุด ห้ามเปลี่ยนค่า
- ใช้ AppButton + Codicon + AppCard ของ INKIDEA — ห้ามสร้างปุ่ม/การ์ดสีหรือ shape ใหม่
- Spinbox / FieldRow / Sidebar pattern เลียนแบบ INKIDEA (ขนาด h-9, text-[12px]/[13px])
- ห้าม emoji ใน UI source — ใช้ codicon เท่านั้น
- copy จาก INKIDEA ก่อนเสมอ ก่อนสร้างใหม่

<!-- ink-vault-pointer -->
## INK family — cross-project knowledge

แอปนี้เป็นส่วนหนึ่งของตระกูล INK. **ภาพรวม + ความเชื่อมโยงข้ามแอป** อยู่ใน Obsidian vault กลาง (path เต็มใช้ได้จากทุก worktree บนเครื่องนี้):
- `E:/Mega Project/INK Vault/Home.md` — แผนผังครอบครัว INK (pipeline: INKCRAW→INKMAGIC/INKIDEA→INKTTS→INKREALM)
- `E:/Mega Project/INK Vault/Apps/INKTTS.md` — ภาพรวมแอปนี้ · `INK Vault/Topics/` — Shared System / Design / Electron / Infra
- docs structure มาตรฐาน (.claude (ซ่อน) + docs + implement) → `E:/Mega Project/.shared/docs-structure.md`

เมื่อต้องเข้าใจภาพใหญ่ หรือทำงานคร่อมหลายแอป → อ่าน vault ก่อนลงมือ.
