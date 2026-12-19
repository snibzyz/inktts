'use strict'
/**
 * Purpose : รุ่นใหม่ที่ติดตั้งได้ = รุ่นที่ INKOS มี และ Pete เซ็นรับรองไฟล์แล้วเท่านั้น (Pete 19 ธ.ค. 2569 "งั้นเตรียม version")
 *           ใบรับรองบอกชื่อ ขนาด และ SHA-256 ของทุกไฟล์ เซ็นด้วย Ed25519 บนเครื่อง Pete (INKOS/scripts/sign-program-release.mjs)
 *           ไฟล์ถูกแก้บน GitHub หรือ INKOS ถูกเจาะ = ไม่ติดตั้ง กติกาเดียวกับ inkos CLI และ INKATLAS
 * Usage   : const updates = createSignedUpdates({ program: 'inktts', currentVersion: () => app.getVersion(), fetchImpl: net.fetch })
 *           await updates.check() → { status: 'ready', version, files, ... } | { status: 'waiting', version } | { status: 'latest' } | { status: 'offline' }
 *           verifyFile(path, file) → true เมื่อไฟล์ในเครื่องตรงกับใบรับรอง (ทำทันที ไม่ใช่ async ใช้ตอนปิดแอปได้)
 *           ต้นแบบ INKIDEA electron/helpers/signedUpdate.cjs แก้ที่นั่นก่อนแล้วตามมาที่นี่
 * Uses    : node:crypto, node:fs, INKOS /api/v1/program_releases
 * Output  : ไม่มีไฟล์
 */

const crypto = require('node:crypto')
const fs = require('node:fs')

const INKOS_RELEASES = 'https://os.inkrealm.co/api/v1/program_releases'
const TIMEOUT_MS = 15_000

/** กุญแจสาธารณะของ Pete (ตัวหลักและตัวสำรองออฟไลน์) ชุดเดียวกับ inkos CLI และ INKATLAS กุญแจลับอยู่บนเครื่อง Pete เท่านั้น */
const RELEASE_KEYS = ['fKWOnX6D50p7aJkVFNlyNzSACYiUMNIoj+Q+YFkUyaU=', 'aZJT2NB7VB9foJo5JiwbJQPziEjy/PX5KX4uFrLrUo8=']

/** หัว SPKI ของ Ed25519 ตามด้วยกุญแจดิบ 32 ไบต์ */
const SPKI = Buffer.from('302a300506032b6570032100', 'hex')
const publicKey = (b64) => crypto.createPublicKey({ key: Buffer.concat([SPKI, Buffer.from(b64, 'base64')]), format: 'der', type: 'spki' })

function cmpVersion(a, b) {
  const pa = String(a || '').replace(/^v/, '').split(/[.-]/).map((n) => Number(n) || 0)
  const pb = String(b || '').replace(/^v/, '').split(/[.-]/).map((n) => Number(n) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

/** ไฟล์ที่เซ็นไว้ของรุ่นนี้ · ไม่ได้เซ็น เซ็นด้วยกุญแจอื่น ถูกแก้ หรือเป็นของโปรแกรมหรือรุ่นอื่น = null */
function signedFiles(release, program, keys = RELEASE_KEYS) {
  try {
    const { manifest, signature } = release.signature
    const sig = Buffer.from(signature, 'base64')
    // ลายเซ็นครอบข้อความตามตัวอักษร ตรวจก่อนแล้วค่อยอ่าน
    if (sig.length !== 64 || !keys.some((k) => crypto.verify(null, Buffer.from(manifest, 'utf8'), publicKey(k), sig))) return null
    const m = JSON.parse(manifest)
    if (m.type !== 'ink-program-release' || m.schema !== 1 || m.program !== program || m.version !== release.version) return null
    const urls = new Map((release.files || []).map((f) => [f.name, f.url]))
    return m.files
      .filter((f) => Number.isSafeInteger(f.size) && /^[0-9a-f]{64}$/.test(f.sha256) && /^https:\/\//.test(urls.get(f.name) || ''))
      .map((f) => ({ name: f.name, url: urls.get(f.name), size: f.size, sha256: f.sha256 }))
  } catch {
    return null
  }
}

function verifyFile(filePath, file) {
  let fd = null
  try {
    if (!file || !file.sha256) return false
    fd = fs.openSync(filePath, 'r')
    if (fs.fstatSync(fd).size !== file.size) return false
    const hash = crypto.createHash('sha256')
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024)
    for (let n = fs.readSync(fd, buf); n > 0; n = fs.readSync(fd, buf)) hash.update(buf.subarray(0, n))
    return hash.digest('hex') === file.sha256
  } catch {
    return false
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

function createSignedUpdates(opts) {
  async function check() {
    const current = opts.currentVersion()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    let body
    try {
      const url = `${INKOS_RELEASES}?program=${encodeURIComponent(opts.program)}&since=${encodeURIComponent(current)}`
      const res = await opts.fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': opts.userAgent || 'INK desktop app' }, signal: controller.signal })
      if (!res.ok) return { status: 'offline', current }
      body = await res.json()
    } catch {
      return { status: 'offline', current }
    } finally {
      clearTimeout(timer)
    }
    if (!body || !Array.isArray(body.data)) return { status: 'offline', current }
    const newer = body.data.filter((r) => r && typeof r.version === 'string' && cmpVersion(r.version, current) > 0).sort((a, b) => cmpVersion(b.version, a.version))
    for (const r of newer) {
      const files = signedFiles(r, opts.program, opts.keys)
      if (files) return { status: 'ready', version: r.version, current, releaseDate: r.released_at || null, releaseUrl: r.url || null, notes: r.notes || '', files }
    }
    // ออกรุ่นแล้วแต่ Pete ยังไม่เซ็น = รอ ยังไม่เสนอให้ติดตั้ง
    return newer.length ? { status: 'waiting', version: newer[0].version, current } : { status: 'latest', current }
  }
  return { check }
}

/** ไฟล์ของเครื่องนี้ในรุ่นนั้น: setup = ตัวติดตั้ง Windows, portable = Windows พกพา, mac = .zip ของชิปนั้น */
function pickFile(files, kind) {
  const want = {
    setup: (n) => /setup.*\.exe$/i.test(n),
    portable: (n) => /portable.*\.exe$/i.test(n),
    mac: (n) => /arm64.*\.zip$/i.test(n),
  }[kind]
  return (files || []).find((f) => want(f.name)) || null
}

module.exports = { createSignedUpdates, signedFiles, verifyFile, pickFile, RELEASE_KEYS }
