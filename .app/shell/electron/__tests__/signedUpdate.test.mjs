// ติดตั้งเฉพาะรุ่นที่ Pete เซ็นรับรองไฟล์แล้ว (Pete 19 ธ.ค. 2569 "งั้นเตรียม version")
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const { createSignedUpdates, signedFiles, verifyFile, pickFile, RELEASE_KEYS } = createRequire(import.meta.url)('../helpers/signedUpdate.cjs')

const pair = generateKeyPairSync('ed25519')
const KEY = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64')
const sha = (b) => createHash('sha256').update(b).digest('hex')

/** รุ่นที่เซ็นแล้ว ไฟล์ในใบรับรอง = files */
function release(version, files, over = {}) {
  const manifest = JSON.stringify({ type: 'ink-program-release', schema: 1, program: 'inktts', version, files: Object.entries(files).map(([name, b]) => ({ name, size: b.length, sha256: sha(b) })), signed_at: '2026-12-19T00:00:00.000Z', ...over })
  return { version, released_at: '2026-12-19T00:00:00Z', notes: 'n', url: 'https://gh/r', files: Object.keys(files).map((name) => ({ name, url: `https://gh/${name}` })), signature: { manifest, signature: sign(null, Buffer.from(manifest), pair.privateKey).toString('base64'), key: 'primary' } }
}
const FILES = { 'INKTTS-Setup-2.1.6.exe': Buffer.from('setup'), 'INKTTS-Portable-2.1.6.exe': Buffer.from('portable'), 'INKTTS-2.1.6-arm64.zip': Buffer.from('mac'), 'INKTTS-Setup-2.1.6.exe.blockmap': Buffer.from('x') }
const feed = (data, ok = true) => createSignedUpdates({ program: 'inktts', currentVersion: () => '2.1.5', keys: [KEY], fetchImpl: async () => ({ ok, json: async () => ({ data }) }) })

describe('signedUpdate', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ink-signed-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('รุ่นที่เซ็นแล้ว = พร้อม และเลือกไฟล์ของเครื่องถูก', async () => {
    const r = await feed([release('2.1.6', FILES)]).check()
    expect(r).toMatchObject({ status: 'ready', version: '2.1.6', current: '2.1.5' })
    expect(pickFile(r.files, 'setup').name).toBe('INKTTS-Setup-2.1.6.exe')
    expect(pickFile(r.files, 'portable').name).toBe('INKTTS-Portable-2.1.6.exe')
    expect(pickFile(r.files, 'mac').name).toBe('INKTTS-2.1.6-arm64.zip')
  })

  it('ยังไม่เซ็น = รอ · มีรุ่นก่อนหน้าที่เซ็นแล้ว = ให้รุ่นนั้น · ไม่มีรุ่นใหม่ = ล่าสุด · ถามไม่ได้ = offline', async () => {
    const fresh = { ...release('2.1.7', FILES), signature: null }
    expect(await feed([fresh]).check()).toMatchObject({ status: 'waiting', version: '2.1.7' })
    expect(await feed([fresh, release('2.1.6', FILES)]).check()).toMatchObject({ status: 'ready', version: '2.1.6' })
    expect(await feed([release('2.1.5', FILES), release('2.1.4', FILES)]).check()).toMatchObject({ status: 'latest' })
    expect(await feed([], false).check()).toMatchObject({ status: 'offline' })
    const dead = createSignedUpdates({ program: 'inktts', currentVersion: () => '2.1.5', fetchImpl: async () => { throw new Error('offline') } })
    expect(await dead.check()).toMatchObject({ status: 'offline' })
  })

  it('ใบรับรองถูกแก้ เซ็นด้วยกุญแจอื่น หรือเป็นของโปรแกรมหรือรุ่นอื่น = ไม่รับ', () => {
    const good = release('2.1.6', FILES)
    expect(signedFiles(good, 'inktts', [KEY])).toHaveLength(4)
    expect(signedFiles(good, 'inktts')).toBeNull()
    expect(signedFiles(good, 'atlas', [KEY])).toBeNull()
    expect(signedFiles({ ...good, version: '3.21.99' }, 'inktts', [KEY])).toBeNull()
    const edited = { ...good, signature: { ...good.signature, manifest: good.signature.manifest.replace('"size":5', '"size":6') } }
    expect(signedFiles(edited, 'inktts', [KEY])).toBeNull()
    for (const signature of [null, {}, { manifest: '{}', signature: 'x' }]) expect(signedFiles({ ...good, signature }, 'inktts', [KEY])).toBeNull()
  })

  it('ไฟล์ที่ไม่อยู่ในใบรับรอง หรือลิงก์ไม่ใช่ https = ไม่เสนอ', () => {
    const r = release('2.1.6', FILES)
    r.files = [{ name: 'INKTTS-Setup-2.1.6.exe', url: 'http://evil/x.exe' }, { name: 'extra.exe', url: 'https://gh/extra.exe' }]
    expect(signedFiles(r, 'inktts', [KEY])).toEqual([])
  })

  it('ตรวจไฟล์ในเครื่อง: ตรง = ผ่าน ถูกแก้ หาย หรือไม่มีใบรับรอง = ไม่ผ่าน', () => {
    const p = path.join(dir, 'a.exe')
    const file = { size: 5, sha256: sha('setup') }
    writeFileSync(p, 'setup')
    expect(verifyFile(p, file)).toBe(true)
    writeFileSync(p, 'setuq')
    expect(verifyFile(p, file)).toBe(false)
    expect(verifyFile(path.join(dir, 'none'), file)).toBe(false)
    expect(verifyFile(p, null)).toBe(false)
  })

  it('กุญแจที่ฝังไว้ = ชุดเดียวกับ inkos CLI และ INKIDEA', () => {
    expect(RELEASE_KEYS).toEqual(['fKWOnX6D50p7aJkVFNlyNzSACYiUMNIoj+Q+YFkUyaU=', 'aZJT2NB7VB9foJo5JiwbJQPziEjy/PX5KX4uFrLrUo8='])
  })
})
