/**
 * งานทำเสียงต้องไม่บอกว่าเสร็จเมื่อเสียงขาด ปน หรือเป็นของเรื่องอื่น
 * เครื่องเสียงปลอม: 1 ท่อน = เสียง A ยาวราว 1 วินาที หรือเสียง B ยาวราว 3 วินาที แล้วนับจำนวนท่อนจากความยาวไฟล์จริง
 */
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-faults-'))
const userData = path.join(tmp, 'userData')
fs.mkdirSync(userData)
const Module = require('module')
const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { isPackaged: false, getPath: () => userData, getVersion: () => '0' }, net: null }
  return realLoad.call(this, request, ...rest)
}
const { TTSJob, buildSplitter } = require('../tts/runner.cjs')
const { mergeGroups } = require('../tts/merge.cjs')
const { readAudioTag } = require('../helpers/audioTag.cjs')
const { decodeText } = require('../helpers/readText.cjs')
const { clearCache, clearFileChunks, clearServiceCache, getFfmpegPath, getServiceCacheDir } = require('../helpers/paths.cjs')
const bing = require('../tts/bing.cjs')
const queue = require('../tts/queue.cjs')
const realFetch = bing.fetchChunk
const ff = getFfmpegPath()

let A, B, LONG, lenA, lenB
beforeAll(() => {
  const tone = (hz, sec) => {
    const p = path.join(tmp, `${hz}.mp3`)
    execFileSync(ff, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=f=${hz}:d=${sec}:r=24000`, '-ac', '1', '-b:a', '48k', p])
    return fs.readFileSync(p)
  }
  A = tone(300, 1)
  B = tone(900, 3)
  LONG = tone(500, 30)
  lenA = seconds(path.join(tmp, '300.mp3'))
  lenB = seconds(path.join(tmp, '900.mp3'))
})
afterAll(() => {
  bing.fetchChunk = realFetch
  Module._load = realLoad
  fs.rmSync(tmp, { recursive: true, force: true })
})

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (ok) => { while (!ok()) await sleep(5) }
const dir = (name) => { const d = path.join(tmp, name); fs.mkdirSync(d, { recursive: true }); return d }
const lines = (n, word = 'บรรทัดที่') => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n')
const put = (d, name, body) => { const p = path.join(dir(d), name); fs.writeFileSync(p, body); return p }
const seconds = (p) => {
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(spawnSync(ff, ['-hide_banner', '-i', p]).stderr.toString())
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : null
}
// ความยาวไฟล์เป็นกี่ท่อนของเสียงนั้น (B ยาวราว 3 เท่าของ A ถ้าเสียงปนกันจำนวนจะไม่ลงตัวกับที่คาด)
const pieces = (p, voiceBuf = A) => Math.round(seconds(p) / (voiceBuf === B ? lenB : lenA))
const voice = (fn) => { bing.fetchChunk = async (o) => { const buf = await fn(o); fs.mkdirSync(path.dirname(o.outPath), { recursive: true }); fs.writeFileSync(o.outPath, buf) } }
function make(files, out, options = {}) {
  const events = []
  const job = new TTSJob({ jobId: 'x', serviceKey: 'bing', files, options: { outputDir: dir(out), batchSize: 2, connectionsPerFile: 4, retries: 1, voice: 'th-TH-PremwadeeNeural', rate: '+0%', ...options }, onEvent: (e) => events.push(e) })
  return { job, last: (base) => events.filter((e) => e.type === 'prog' && e.fileBase === base).pop(), done: () => events.find((e) => e.type === 'done'), file: (n) => path.join(tmp, out, n) }
}

it('กดหยุดกลางตอน: ไม่ออกไฟล์ที่เสียงขาด และทำต่อจากท่อนที่ค้างได้', async () => {
  const src = put('stop', '001.txt', lines(40))
  let asked = 0
  voice(async () => { asked += 1; await sleep(asked > 34 ? 60000 : 2); return A })
  const a = make([src], 'stop-out', { batchSize: 1, connectionsPerFile: 5 })
  const run = a.job.run()
  await until(() => asked >= 39)
  const t = Date.now()
  a.job.cancel()
  await run
  expect(Date.now() - t).toBeLessThan(500)
  expect([a.done().cancelled, a.job.stats.filesFailed, fs.existsSync(a.file('001.m4a'))]).toEqual([true, 0, false])

  asked = 0
  voice(() => { asked += 1; return A })
  const b = make([src], 'stop-out')
  await b.job.run()
  expect([b.last('001').status, asked, pieces(b.file('001.m4a'))]).toEqual(['DONE', 6, 40])
})

it('กดหยุดตอนยังมีไฟล์รอคิว = จบปกติ ไม่มี error', async () => {
  voice(async () => { await sleep(50); return A })
  const a = make(Array.from({ length: 8 }, (_, i) => put('wait', `${i + 1}.txt`, lines(10))), 'wait-out')
  const run = a.job.run()
  await sleep(80)
  a.job.cancel()
  await run
  expect([a.done().cancelled, a.job.stats.filesFailed]).toEqual([true, 0])
})

it('บางท่อนทำเสียงไม่ได้ = ตอนนั้นยังไม่เสร็จ บอกบรรทัด และรอบหน้าทำเฉพาะที่ขาด', async () => {
  const src = put('miss', '001.txt', lines(40))
  voice(({ text }) => { if (/ (5|6|7|8)$/.test(text)) throw new Error('HTTP 500'); return A })
  const a = make([src], 'miss-out')
  await a.job.run()
  expect(fs.existsSync(a.file('001.m4a'))).toBe(false)
  expect(a.last('001')).toMatchObject({ status: 'FAIL', error: 'ทำเสียงไม่ได้ 4 จาก 40 ท่อน เริ่มที่ "บรรทัดที่ 5" (HTTP 500)' })
  let asked = 0
  voice(() => { asked += 1; return A })
  const b = make([src], 'miss-out')
  await b.job.run()
  expect([b.last('001').status, asked, pieces(b.file('001.m4a'))]).toEqual(['DONE', 4, 40])
})

it('ค้างด้วยเสียงหนึ่งแล้วเปลี่ยนเสียง: ทั้งไฟล์เป็นเสียงใหม่', async () => {
  const src = put('voice', '001.txt', lines(20))
  voice(({ text }) => { if (Number(text.split(' ')[1]) > 10) throw new Error('x'); return A })
  await make([src], 'voice-out').job.run()
  voice(() => B)
  const b = make([src], 'voice-out', { voice: 'th-TH-NiwatNeural' })
  await b.job.run()
  expect(pieces(b.file('001.m4a'), B)).toBe(20)
})

it('สองเรื่องชื่อไฟล์เหมือนกันทำพร้อมกัน: เสียงไม่ปน', async () => {
  voice(async ({ text }) => { await sleep(20); return /หนึ่ง/.test(text) ? A : B })
  const a = make([put('same-a', '001.txt', lines(20, 'เรื่องหนึ่ง'))], 'same-a-out')
  const b = make([put('same-b', '001.txt', lines(20, 'เรื่องสอง'))], 'same-b-out')
  await Promise.all([a.job.run(), sleep(30).then(() => b.job.run())])
  expect([pieces(a.file('001.m4a')), pieces(b.file('001.m4a'), B)]).toEqual([20, 20])
})

it('ข้อความและเสียงเดียวกันสองงานพร้อมกัน: งานที่จบก่อนไม่ลบท่อนของอีกงาน', async () => {
  const src = put('twin', '001.txt', lines(20))
  voice(async () => { await sleep(20); return A })
  const a = make([src], 'twin-a')
  const b = make([src], 'twin-b')
  await Promise.all([a.job.run(), sleep(30).then(() => b.job.run())])
  expect([pieces(a.file('001.m4a')), pieces(b.file('001.m4a'))]).toEqual([20, 20])
  expect(fs.existsSync(path.join(getServiceCacheDir('bing'), '001'))).toBe(false)
})

it('โฟลเดอร์ผลลัพธ์มีเสียงของเรื่องอื่นชื่อเดียวกัน: บอกชัด ไม่นับว่าเสร็จ ไม่เขียนทับ', async () => {
  voice(({ text }) => (/หนึ่ง/.test(text) ? A : B))
  const one = put('old-a', '001.txt', lines(10, 'เรื่องหนึ่ง'))
  await make([one], 'old-out').job.run()
  const b = make([put('old-b', '001.txt', lines(10, 'เรื่องสอง'))], 'old-out')
  await b.job.run()
  expect(b.last('001').status).toBe('FAIL')
  expect(b.last('001').error).toContain('ทำจากข้อความอื่น')
  expect([b.job.stats.filesNeedUser, pieces(b.file('001.m4a'))]).toEqual([1, 10])
  const again = make([one], 'old-out')
  await again.job.run()
  expect(again.last('001').status).toBe('SKIP')
})

it('ไฟล์เสียงรุ่นก่อนไม่มีป้าย: ข้ามเหมือนเดิม', async () => {
  const p = path.join(dir('legacy-out'), '001.m4a')
  execFileSync(ff, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=f=300:d=5:r=24000', '-c:a', 'aac', p])
  const a = make([put('legacy', '001.txt', lines(3))], 'legacy-out')
  await a.job.run()
  expect([a.last('001').status, a.job.stats.filesSkipped]).toEqual(['SKIP', 1])
})

it('ล้างแคชระหว่างทำ: ท่อนของงานที่ทำอยู่ไม่หาย', async () => {
  let asked = 0
  voice(async () => { asked += 1; await sleep(20); return A })
  const a = make([put('clear', 'Ep1.txt', lines(40))], 'clear-out')
  const run = a.job.run()
  await until(() => asked >= 20)
  clearFileChunks('bing', [process.platform === 'linux' ? 'Ep1' : 'ep1'])
  clearServiceCache('bing')
  clearCache()
  await run
  expect([a.last('Ep1').status, pieces(a.file('Ep1.m4a'))]).toEqual(['DONE', 40])
})

it('เริ่มงานที่สองด้วยข้อความเดียวกัน: ไม่ลบไฟล์ที่งานแรกกำลังเขียน', async () => {
  const src = put('tmp', '001.txt', lines(3))
  const a = make([src], 'tmp-out')
  const { workdir } = await a.job._prepareFile(src, (t) => t.split('\n'))
  const [fresh, stale] = ['000001.mp3.1-a.tmp', '000002.mp3.1-b.tmp'].map((f) => path.join(workdir, f))
  for (const f of [fresh, stale]) fs.writeFileSync(f, 'x')
  fs.utimesSync(stale, new Date(0), new Date(0))
  await make([src], 'tmp-out2').job._prepareFile(src, (t) => t.split('\n'))
  expect([fs.existsSync(fresh), fs.existsSync(stale)]).toEqual([true, false])
})

it('ไฟฟ้าดับกลางทาง: ไฟล์ที่เขียนค้างถูกเก็บกวาด ไฟล์ของตอนอื่นไม่โดน', async () => {
  const src = put('crash', '001.txt', lines(4))
  voice(({ text }) => { if (/ 4$/.test(text)) throw new Error('x'); return A })
  await make([src], 'crash-out').job.run()
  const base = path.join(getServiceCacheDir('bing'), '001')
  const chunkTmp = path.join(base, fs.readdirSync(base)[0], '000003.mp3.999-x.tmp')
  const half = path.join(tmp, 'crash-out', '001.partial-999-x.m4a')
  const other = path.join(tmp, 'crash-out', '002.partial-999-x.m4a')
  for (const f of [chunkTmp, half, other]) fs.writeFileSync(f, Buffer.alloc(3000))
  voice(() => A)
  const a = make([src], 'crash-out')
  await a.job.run()
  expect([pieces(a.file('001.m4a')), fs.existsSync(chunkTmp), fs.existsSync(half), fs.existsSync(other)]).toEqual([4, false, false, true])
})

it('ท่อนที่ได้กลับมาไม่ใช่เสียง = ท่อนนั้นล้ม ไม่เอาไปรวม', async () => {
  voice(({ text }) => (/ 5$/.test(text) ? Buffer.from('<html>' + 'blocked '.repeat(400)) : A))
  const a = make([put('html', '001.txt', lines(10))], 'html-out')
  await a.job.run()
  expect([a.last('001').status, fs.existsSync(a.file('001.m4a'))]).toEqual(['FAIL', false])
})

it('ไฟล์ .txt แบบ ANSI ไทย UTF-16 และ UTF-8 มี BOM อ่านได้ตรงกัน', async () => {
  const th = 'สวัสดีครับ'
  const files = [
    put('enc', 'ansi.txt', Buffer.from([...th].map((c) => c.charCodeAt(0) - 0x0e00 + 0xa0))),
    put('enc', 'u16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(th, 'utf16le')])),
    put('enc', 'bom.txt', `\uFEFF${th}`),
  ]
  const heard = []
  voice(({ text }) => { heard.push(text); return A })
  await make(files, 'enc-out').job.run()
  expect(heard).toEqual([th, th, th])
})

it('ANSI ที่มีคำว่า อเนก เนตร ก็ยังเป็น ANSI และ UTF-8 ที่เสียบางไบต์ยังเป็น UTF-8', () => {
  const th = 'เนตรมองอเนกอินเทอร์เนต'
  expect(decodeText(Buffer.from([...th].map((c) => c.charCodeAt(0) - 0x0e00 + 0xa0)))).toBe(th)
  expect(decodeText(Buffer.concat([Buffer.from(th), Buffer.from([0xff])]))).toBe(`${th}\uFFFD`)
})

it('กดหยุดตอนกำลังรวมเสียง: หยุดทันที ไม่ออกไฟล์ ไม่ทิ้งเศษ รอบหน้ารวมต่อโดยไม่ขอเสียงใหม่', async () => {
  const src = put('stop-concat', '001.txt', lines(40))
  let asked = 0
  voice(() => { asked += 1; return LONG })
  const a = make([src], 'stop-concat-out', { connectionsPerFile: 40 })
  const run = a.job.run()
  await until(() => fs.readdirSync(path.join(tmp, 'stop-concat-out')).some((f) => f.includes('.partial-')))
  const t = Date.now()
  a.job.cancel()
  await run
  expect(Date.now() - t).toBeLessThan(1500)
  expect([a.done().cancelled, a.job.stats.filesFailed, fs.readdirSync(path.join(tmp, 'stop-concat-out'))]).toEqual([true, 0, []])
  const b = make([src], 'stop-concat-out')
  await b.job.run()
  expect([b.last('001').status, asked]).toEqual(['DONE', 40])
}, 30_000)

it('สองงานทำไฟล์ชื่อเดียวกันในโฟลเดอร์เดียวกัน: งานหลังบอกว่าชน ไม่ทับและไม่ขึ้นว่าเสร็จ', async () => {
  voice(async ({ text }) => { await sleep(20); return /หนึ่ง/.test(text) ? A : B })
  const a = make([put('race-a', '001.txt', lines(10, 'เรื่องหนึ่ง'))], 'race-out')
  const b = make([put('race-b', '001.txt', lines(10, 'เรื่องสอง'))], 'race-out')
  await Promise.all([a.job.run(), b.job.run()])
  expect([a.last('001').status, b.last('001').status, pieces(a.file('001.m4a'))]).toEqual(['DONE', 'FAIL', 10])
  expect(b.last('001').error).toContain('อีกงานกำลังทำไฟล์ชื่อนี้')
})

it('ไฟล์ชื่อซ้ำกันในงานเดียว: ไม่เริ่ม เพราะเสียงจะทับกัน', async () => {
  const a = make([put('dup-a', '001.txt', 'ก'), put('dup-b', '001.txt', 'ข')], 'dup-out')
  await expect(a.job.run()).rejects.toMatchObject({ needsUser: true })
})

it('ท่อนที่เสียงไทยอ่านไม่ได้เลยไม่ถูกส่ง ท่อนปนไทยยังส่ง', () => {
  expect(buildSplitter('bing', {}, null)('สวัสดี\n你好\n……\nคำว่า 你好')).toEqual(['สวัสดี', 'คำว่า 你好'])
})

it('รวมตอน: ตอนที่ไฟล์เสียต้องบอกชื่อ ไม่ออกไฟล์ที่เสียงขาด และไฟล์รวมไม่มีป้ายของตอนแรก', async () => {
  const src = dir('merge')
  voice(() => A)
  await make([1, 2, 3, 4].map((n) => put('merge-in', `${n}.txt`, lines(8, `ตอน ${n} บรรทัด`))), 'merge').job.run()
  expect(readAudioTag(path.join(src, '1.m4a'))).toMatch(/^inktts:/)
  const out = dir('merge-out')
  const merge = (end) => mergeGroups({ srcDir: src, dstDir: out, outPrefix: '', start: 1, end, group: end, onLog: () => {} })
  await merge(4)
  expect([pieces(path.join(out, '1-4.m4a')), readAudioTag(path.join(out, '1-4.m4a'))]).toEqual([32, null])
  fs.writeFileSync(path.join(src, '3.m4a'), Buffer.alloc(20000, 1))
  fs.rmSync(path.join(out, '1-4.m4a'))
  const log = []
  await mergeGroups({ srcDir: src, dstDir: out, outPrefix: '', start: 1, end: 4, group: 4, onLog: (_l, m) => log.push(m) })
  expect(fs.existsSync(path.join(out, '1-4.m4a'))).toBe(false)
  expect(log.join('\n')).toContain('3.m4a')
  // ไฟล์ขาดกลางทาง: หัวไฟล์ยังบอกความยาวเต็ม ffmpeg จบแบบสำเร็จ
  const good = fs.readFileSync(path.join(src, '2.m4a'))
  fs.writeFileSync(path.join(src, '3.m4a'), good.subarray(0, Math.floor(good.length * 0.95)))
  log.length = 0
  const r = await mergeGroups({ srcDir: src, dstDir: out, outPrefix: '', start: 1, end: 4, group: 4, onLog: (_l, m) => log.push(m) })
  expect([r.failed, fs.existsSync(path.join(out, '1-4.m4a'))]).toEqual([1, false])
  expect(log.join('\n')).toContain('ขาดกลางไฟล์: 3.m4a')
})

it('คิว: หยุดแล้วหยุดจริง ข้อผิดพลาดที่ผู้ใช้ต้องแก้เองไม่ลองซ้ำ ล้างรายการเอาออกเฉพาะที่เสร็จ', async () => {
  const seen = []
  queue.init({ onUpdate: (e) => e.item && seen.push(e.item.status) })
  const status = (id) => queue.snapshot().items.find((it) => it.id === id)
  voice(async () => { await sleep(50); return A })
  for (let i = 1; i <= 6; i += 1) put('q1', `${i}.txt`, lines(10))
  const one = queue.addItem({ name: 'หนึ่ง', inputDir: dir('q1'), outputDir: dir('q1-out'), runOptions: { batchSize: 2, connectionsPerFile: 2 } })
  queue.startItem(one.id)
  await sleep(120)
  queue.cancelItem(one.id)
  await sleep(100)
  expect(status(one.id)).toMatchObject({ status: 'cancelled', retryCount: 0 })
  expect(seen.slice(seen.indexOf('cancelled')).every((s) => s === 'cancelled')).toBe(true)
  expect(status(one.id).endedAt).toBeGreaterThan(0)

  voice(() => A)
  put('q2-old', '001.txt', 'เรื่องอื่น')
  await make([path.join(tmp, 'q2-old', '001.txt')], 'q2-out').job.run()
  put('q2', '001.txt', 'เรื่องนี้')
  const two = queue.addItem({ name: 'สอง', inputDir: dir('q2'), outputDir: dir('q2-out') })
  queue.startItem(two.id)
  await until(() => !['queued', 'running'].includes(status(two.id).status))
  expect(status(two.id)).toMatchObject({ status: 'done-with-errors', retryCount: 0 })
  expect(status(two.id).error).toContain('ทำจากข้อความอื่น')

  put('q3', '001.txt', 'ปกติ')
  const three = queue.addItem({ name: 'สาม', inputDir: dir('q3'), outputDir: dir('q3-out') })
  queue.startItem(three.id)
  await until(() => status(three.id).status === 'done')
  queue.clearDone()
  expect(queue.snapshot().items.map((it) => it.name)).toEqual(['หนึ่ง', 'สอง'])
})
