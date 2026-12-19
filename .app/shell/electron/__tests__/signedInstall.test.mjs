/**
 * INKTTS ติดตั้งอัปเดตบน Windows เฉพาะไฟล์ที่ตรงกับใบรับรอง ทั้งแบบพกพาและแบบติดตั้ง ไม่เปิดแอปและไม่ออกเน็ต
 * ต้นแบบ INKIDEA electron/__tests__/signedInstall.test.mjs
 */
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const Module = require('module')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-install-'))
const signed = (name, body) => ({ name, url: `https://gh/${name}`, size: body.length, sha256: createHash('sha256').update(body).digest('hex') })

const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => '2.1.7', getPath: () => dir, quit: vi.fn() })
let served = ''
const net = {
  fetch: async () => ({ ok: false }),
  request: () => {
    const req = new EventEmitter()
    req.abort = () => {}
    req.end = () => {
      const res = Readable.from([Buffer.from(served)])
      res.statusCode = 200
      res.headers = { 'content-length': String(served.length) }
      req.emit('response', res)
    }
    return req
  },
}
const spawned = vi.fn(() => ({ unref() {} }))
const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app, net, ipcMain: { handle() {} }, shell: {} }
  if (request === 'node:child_process') return { spawn: spawned, execFileSync: vi.fn() }
  return realLoad.call(this, request, ...rest)
}
const platform = process.platform
Object.defineProperty(process, 'platform', { value: 'win32' })
const win = require('../portableUpdate.cjs')
const auto = require('../autoUpdate.cjs')
afterAll(() => {
  Module._load = realLoad
  Object.defineProperty(process, 'platform', { value: platform })
  delete process.env.PORTABLE_EXECUTABLE_FILE
  fs.rmSync(dir, { recursive: true, force: true })
})

const oldExe = path.join(dir, 'INKTTS.exe')
describe.each([
  ['พกพา', 'INKTTS-Portable-2.1.8.exe', () => { process.env.PORTABLE_EXECUTABLE_FILE = oldExe }],
  ['ติดตั้ง', 'INKTTS-Setup-2.1.8.exe', () => { delete process.env.PORTABLE_EXECUTABLE_FILE }],
])('Windows แบบ%s', (_label, name, mode) => {
  const file = signed(name, 'new version')
  beforeEach(() => {
    mode()
    fs.writeFileSync(oldExe, 'old')
    win.clearStageMarker()
    spawned.mockClear()
  })

  it('ไฟล์ตรง = โหลด จดว่าพร้อม และติดตั้งตอนปิดแอปได้', async () => {
    served = 'new version'
    const staged = await win.stageUpdate(file, '2.1.8')
    expect(path.basename(staged.path)).toBe(name)
    expect(win.isStaged(file, '2.1.8')).toBe(true)
    expect(auto.applyStagedOnQuit()).toBe(true)
    expect(spawned).toHaveBeenCalledTimes(1)
  })

  it('ไฟล์ที่โหลดมาถูกแก้ = ทิ้ง ไม่ติดตั้ง', async () => {
    served = 'new virus!!'
    await expect(win.stageUpdate(file, '2.1.8')).rejects.toThrow('รับรอง')
    expect(win.readStageMarker()).toBeNull()
    expect(auto.applyStagedOnQuit()).toBe(false)
    expect(spawned).not.toHaveBeenCalled()
  })

  it('ไฟล์ถูกเปลี่ยนระหว่างรอ หรือจดไว้โดยรุ่นเก่าที่ไม่มีใบรับรอง = ไม่ติดตั้ง', async () => {
    served = 'new version'
    const { path: exe } = await win.stageUpdate(file, '2.1.8')
    fs.writeFileSync(exe, 'swapped out')
    expect(win.applyStaged()).toBe(false)
    expect(fs.existsSync(exe)).toBe(false)
    fs.writeFileSync(exe, 'new version')
    fs.writeFileSync(path.join(dir, 'update-staged.json'), JSON.stringify({ version: '2.1.8', path: exe, mode: win.getWinMode() }))
    expect(win.applyStaged()).toBe(false)
    expect(spawned).not.toHaveBeenCalled()
  })
})

it('INKOS ตอบไม่ได้ หรือรุ่นใหม่ยังไม่เซ็น = ไม่เสนออัปเดต', async () => {
  delete process.env.PORTABLE_EXECUTABLE_FILE
  expect(await win.checkForUpdates()).toBeNull()
  net.fetch = async () => ({ ok: true, json: async () => ({ data: [{ version: '2.1.8', files: [], signature: null }] }) })
  expect(await win.checkForUpdates()).toMatchObject({ available: false, waiting: true })
})
