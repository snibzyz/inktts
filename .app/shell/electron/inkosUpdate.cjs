/**
 * Purpose : อัปเดตโปรแกรม INK ผ่าน INKOS — ถามรุ่นใหม่จาก os.inkrealm.co แล้ว (Mac) เปิด Terminal รันคำสั่งติดตั้งชุดเดียวกับหน้าคู่มือ
 *           Pete 16 ธ.ค. 2569 “ทุกโปรแกรมจะต้อง sync inkos” “แบบมีอัปเดต sync inkos ให้ กดปุ่มแล้วจะเปิด terminal update ให้เอง”
 * Usage   : const { checkInkosUpdate, openMacUpdateTerminal } = require('./inkosUpdate.cjs')
 *           await checkInkosUpdate('inkidea', app.getVersion())  → { available, latest, notes } หรือ null (ถามไม่ได้)
 *           openMacUpdateTerminal('inkidea')                      → เปิด Terminal รันคำสั่ง แล้วปิดโปรแกรม (สคริปต์รอให้ปิดเอง)
 * Uses    : electron (app, net, shell) · node:fs · node:path · node:child_process
 * Output  : ไม่มีไฟล์ถาวร (สร้าง .command ชั่วคราวใน temp ของโปรแกรม)
 *
 * id ของโปรแกรม = id ใน INKOS (`/api/v1/program_releases?program=` และ `/install/<id>.sh`):
 *   inkidea · atlas · inkcraw · inkcopy · inktts · inkstudio · inkcompress · inkmynovel
 * ทำไมใช้ไฟล์ .command แทนสั่ง Terminal ด้วย AppleScript: เปิดไฟล์ .command ไม่ต้องขอสิทธิ์ “ควบคุม Terminal” (Automation)
 * สคริปต์ติดตั้งของ INKOS: รอโปรแกรมปิด → ติดตั้งทับ → ล้างธง quarantine → เซ็น ad-hoc → ล้างสิทธิ์เก่า → เปิดหน้าสิทธิ์ (โปรแกรมที่ใช้ปุ่มลัด)
 */
const { app, net, shell } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const INKOS_ORIGIN = 'https://os.inkrealm.co'

/** ถามรุ่นใหม่จาก INKOS · null = ถามไม่ได้ (ออฟไลน์ หรือ INKOS ล่ม) ให้ผู้เรียกใช้ทางเดิมต่อ */
async function checkInkosUpdate(programId, currentVersion) {
  try {
    const url = `${INKOS_ORIGIN}/api/v1/program_releases?program=${encodeURIComponent(programId)}&since=${encodeURIComponent(currentVersion)}`
    const res = await net.fetch(url, { headers: { accept: 'application/json' } })
    if (!res.ok) return null
    const body = await res.json()
    if (!body || typeof body.latest_version !== 'string') return null
    const newest = Array.isArray(body.data) ? body.data[0] : null
    return {
      available: body.update_available === true,
      latest: body.latest_version,
      releaseDate: newest ? newest.released_at : null,
      notes: newest ? newest.notes : null,
    }
  } catch {
    return null
  }
}

function macInstallCommand(programId) {
  return `curl -fsSL ${INKOS_ORIGIN}/install/${programId}.sh | bash`
}

/** Mac: เปิด Terminal รันคำสั่งอัปเดต แล้วปิดโปรแกรมนี้ (คำสั่งรอให้ปิดก่อนติดตั้งทับ) */
function openMacUpdateTerminal(programId) {
  if (process.platform !== 'darwin') throw new Error('openMacUpdateTerminal: macOS only')
  if (!/^[a-z0-9-]+$/.test(programId)) throw new Error(`bad program id: ${programId}`)
  const file = path.join(app.getPath('temp'), `${programId}-update.command`)
  const script = [
    '#!/bin/bash',
    macInstallCommand(programId),
    'echo ""',
    'read -r -p "เสร็จแล้ว กด Enter เพื่อปิดหน้าต่างนี้ " _ || true',
    'rm -f -- "$0"',
    '',
  ].join('\n')
  fs.writeFileSync(file, script, { encoding: 'utf8', mode: 0o755 })
  spawn('/usr/bin/open', ['-a', 'Terminal', file], { detached: true, stdio: 'ignore' }).unref()
  setTimeout(() => app.quit(), 800)
}

/** เครื่องที่ไม่ใช่ Mac หรือเปิด Terminal ไม่ได้ = เปิดหน้าคู่มือของโปรแกรมนี้แทน */
function openInstallGuide(programId) {
  const kind = process.platform === 'darwin' ? 'mac' : 'win'
  return shell.openExternal(`${INKOS_ORIGIN}/programs/inkidea/install?p=${encodeURIComponent(programId)}&k=${kind}`)
}

module.exports = { INKOS_ORIGIN, checkInkosUpdate, macInstallCommand, openMacUpdateTerminal, openInstallGuide }
