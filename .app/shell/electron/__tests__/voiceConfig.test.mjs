/** ค่าช่องเสียงจาก INKOS ใน INKTTS: ช่องที่ปิดไปช่องสำรองเอง ค่าเทคนิคใช้ของ INKOS เมื่อมี และแคชท่อนเก่าไม่ปนกับการแบ่งแบบใหม่ */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-voice-'))
const Module = require('module')
const realLoad = Module._load
Module._load = function (request, ...rest) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => dir, getAppPath: () => dir }, net: {} }
  return realLoad.call(this, request, ...rest)
}
const { defaultVoiceConfig } = require('../helpers/voiceRemoteConfig.cjs')
const { createBingClient, resolveBingSettings, BING_MAX_CHARS, UA } = require('../tts/bingTts.cjs')
const { TTSJob, buildSplitter } = require('../tts/runner.cjs')
const { MsEdgeTTS } = require('msedge-tts')
const { setEdgeEndpointConfig, EDGE_TTS_WSS_URL } = require('../tts/edgeEndpoint.cjs')
require('../tts/edge.cjs')

afterAll(() => {
  Module._load = realLoad
  fs.rmSync(dir, { recursive: true, force: true })
  setEdgeEndpointConfig(null)
})

function config(over = {}) {
  const c = defaultVoiceConfig()
  for (const [k, v] of Object.entries(over)) Object.assign(c.channels[k], v)
  return c
}
async function start(serviceKey, options, voiceConfig) {
  const events = []
  const job = new TTSJob({ jobId: 't', serviceKey, files: [], options: { outputDir: dir, voiceConfig, ...options }, onEvent: (e) => events.push(e) })
  await job.run()
  return { job, logs: events.filter((e) => e.type === 'log' && e.level === 'warn').map((e) => e.message) }
}

describe('ช่องเสียงที่ปิดจาก INKOS', () => {
  it('เปิดครบ = ใช้ช่องที่เลือก ไม่แตะค่า และ ResponsiveVoice ไม่เกี่ยว', async () => {
    const r = await start('edge', { voice: 'th-TH-NiwatNeural', rate: '+30%', batchSize: 50 }, config())
    expect([r.job.serviceKey, r.job.options.rate, r.job.options.batchSize, r.logs]).toEqual(['edge', '+30%', 50, []])
    expect((await start('rv', { gender: 'female' }, config())).job.serviceKey).toBe('rv')
  })

  it('Bing ปิด = ไป Edge เสียงเดิม ความเร็วเดิม บอกผู้ใช้ และจำนวนพร้อมกันเป็นของช่องใหม่', async () => {
    const r = await start('bing', { voice: 'th-TH-NiwatNeural', rate: '+30%', batchSize: 12 }, config({ bing: { enabled: false } }))
    expect(r.job.serviceKey).toBe('edge')
    expect(r.job.options).toMatchObject({ voice: 'th-TH-NiwatNeural', rate: '+30%', batchSize: undefined })
    expect(r.logs).toEqual(['เสียง Bing ขัดข้อง ใช้ Edge แทน'])
  })

  it('เหลือแต่ Google = แปลงความเร็วเป็นตัวคูณ · จาก Google ไป Bing แปลงกลับ', async () => {
    const onlyGoogle = config({ bing: { enabled: false }, edge: { enabled: false } })
    const a = await start('edge', { voice: 'th-TH-PremwadeeNeural', rate: '+30%' }, onlyGoogle)
    expect([a.job.serviceKey, a.job.options.tempo, a.job.options.rate]).toEqual(['google', 1.3, undefined])
    const b = await start('google', { tempo: 1.3, chunkChars: 120 }, config({ google: { enabled: false } }))
    expect([b.job.serviceKey, b.job.options.rate, b.job.options.tempo]).toEqual(['bing', '+30%', undefined])
  })

  it('เสียงผู้ชายไม่มีใน Google = หยุดและบอกเหตุ ไม่เปลี่ยนเป็นเสียงผู้หญิง', async () => {
    const onlyGoogle = config({ bing: { enabled: false }, edge: { enabled: false } })
    await expect(start('edge', { voice: 'th-TH-NiwatNeural' }, onlyGoogle)).rejects.toThrow('เพศชาย')
  })
})

describe('ค่าเทคนิคจาก INKOS', () => {
  it('Bing: ไม่ตั้ง = ค่าในตัว · ตั้งแล้วใช้ที่อยู่และ User-Agent นั้น · จำนวนตัวอักษรไม่เกินเพดานในตัว', async () => {
    expect(resolveBingSettings(config().channels.bing)).toMatchObject({ ua: UA, maxChars: BING_MAX_CHARS, lineMaxChars: 180 })
    const set = resolveBingSettings({ user_agent: 'TestAgent/1.0 long enough', page_url: 'https://www.bing.com/p', tts_url: 'https://www.bing.com/t', max_chars: 5000 })
    expect([set.maxChars, set.lineMaxChars]).toEqual([200, 180])
    const seen = []
    const client = createBingClient({
      settings: set,
      fetchImpl: async (url, init) => {
        seen.push([String(url).split('?')[0], init.headers['User-Agent']])
        return { status: 200, text: async () => 'IG:"A" params_AbusePreventionHelper = [1,"t",3600000', headers: { getSetCookie: () => [], get: () => 'audio/mpeg' }, arrayBuffer: async () => new ArrayBuffer(9000) }
      },
    })
    await client.synth('สวัสดี')
    expect(seen).toEqual([['https://www.bing.com/p', 'TestAgent/1.0 long enough'], ['https://www.bing.com/t', 'TestAgent/1.0 long enough']])
  })

  it('Edge: ที่อยู่และเลขรุ่นจาก INKOS ใช้ได้ทันที ล้างแล้วกลับค่าในตัว', async () => {
    setEdgeEndpointConfig({ wss_url: 'wss://x.microsoft.com/v2', gec_version: '9-9.9' })
    expect(await MsEdgeTTS.getSynthUrl()).toMatch(/^wss:\/\/x\.microsoft\.com\/v2\?.*Sec-MS-GEC-Version=9-9\.9&/)
    setEdgeEndpointConfig(null)
    expect((await MsEdgeTTS.getSynthUrl()).startsWith(EDGE_TTS_WSS_URL)).toBe(true)
  })

  it('จำนวนตัวอักษรต่อท่อนตาม INKOS ทุกช่อง', () => {
    const line = 'วันนี้อากาศดีมาก เราออกไปเดินเล่นกัน '.repeat(12).trim()
    for (const svc of ['bing', 'edge', 'google']) {
      const max = Math.max(...buildSplitter(svc, {}, { max_chars: 60 })(line).map((c) => c.length))
      expect(max).toBeLessThanOrEqual(60)
    }
    expect(buildSplitter('edge', {}, null)(line)).toHaveLength(1)
  })
})

it('แคชท่อนค้างจากการแบ่งแบบเก่าไม่ถูกใช้ แบ่งแบบเดิมใช้ต่อได้', async () => {
  const src = path.join(dir, `vc-${process.pid}.txt`)
  fs.writeFileSync(src, 'บรรทัดหนึ่ง\nบรรทัดสอง')
  const job = new TTSJob({ jobId: 't', serviceKey: 'edge', files: [src], options: { outputDir: dir } })
  const a = await job._prepareFile(src, () => ['ก', 'ข'])
  fs.writeFileSync(a.chunkPaths[0], Buffer.alloc(2000, 0xff))
  expect((await job._prepareFile(src, () => ['ก', 'ข'])).cachedAtStart).toBe(1)
  expect((await job._prepareFile(src, () => ['กข'])).cachedAtStart).toBe(0)
})
