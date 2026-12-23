/** สถานะบนจอของงานแปลงเสียง: ถึงผู้ใช้จะอยู่หน้าอื่นก็ต้องเดินและจบถูก */
import { beforeEach, expect, it, vi } from 'vitest'

vi.stubGlobal('window', { inktts: {} })
const { useStore } = await import('../../src/state/store.ts')
const { handleTtsEvent, subscribeJobEvents } = await import('../../src/lib/jobEvents.ts')

const bing = () => useStore.getState().services.bing
const send = (evt) => handleTtsEvent({ jobId: 'j1', ...evt })
const prog = (fileBase, status, extra = {}) => send({ type: 'prog', fileBase, status, done: 1, total: 4, ...extra })
const done = (stats, cancelled = false) => send({ type: 'done', stats, elapsedSec: 2, cancelled })

beforeEach(() => {
  const s = useStore.getState()
  s.resetServiceRun('bing')
  s.clearErrors()
  s.updateService('bing', { jobId: 'j1' })
  for (const base of ['1', '2', '3']) s.upsertRow('bing', { base, status: 'PENDING', done: 0, total: 1, startTime: null })
})

it('อยู่หน้าอื่นตอนงานเดินและจบ: แถวเดิน ปุ่มไม่ค้าง', () => {
  useStore.getState().setView('settings')
  for (const b of ['1', '2', '3']) prog(b, 'DONE')
  done({ filesDone: 1, filesSkipped: 2 })
  expect(bing().jobId).toBeNull()
  expect(bing().rows.map((r) => r.status)).toEqual(['DONE', 'DONE', 'DONE'])
  expect(useStore.getState().status).toEqual({ kind: 'ok', message: 'สำเร็จ 1 ไฟล์ ข้าม 2 ไฟล์ที่มีเสียงอยู่แล้ว ใช้เวลา 2.0 วินาที' })
})

it('กดหยุด: แถวที่ค้างเป็นหยุดไว้ บอกวิธีทำต่อ ไม่ขึ้นว่าล้มเหลว', () => {
  prog('1', 'DONE')
  prog('2', 'WORK')
  done({ filesDone: 1 }, true)
  expect(bing().rows.map((r) => r.status)).toEqual(['DONE', 'STOPPED', 'STOPPED'])
  expect(useStore.getState().status.message).toBe('หยุดแล้ว สำเร็จ 1 ไฟล์ กด "เริ่มแปลงเสียง" เพื่อทำต่อจากที่ค้าง')
  expect(useStore.getState().errors).toEqual([])
})

it('งานเริ่มไม่ได้: แถวไม่หมุนค้าง และบอกสาเหตุ', () => {
  send({ type: 'error', message: 'มีไฟล์ชื่อซ้ำกัน' })
  expect([bing().jobId, bing().rows[0].status]).toEqual([null, 'STOPPED'])
  expect(useStore.getState().errors[0].message).toBe('มีไฟล์ชื่อซ้ำกัน')
})

it('เหตุการณ์ของงานอื่นไม่แตะแถวนี้ และลองใหม่ล้างข้อความพลาดเดิม', () => {
  handleTtsEvent({ jobId: 'other', type: 'prog', fileBase: '1', status: 'DONE', done: 1, total: 1 })
  expect(bing().rows[0].status).toBe('PENDING')
  prog('1', 'FAIL', { error: 'HTTP 500' })
  expect(bing().rows[0].error).toBe('HTTP 500')
  prog('1', 'WORK')
  expect(bing().rows[0].error).toBeUndefined()
})

it('ฟังเหตุการณ์ครบทั้งแปลงเสียงและรวมไฟล์', () => {
  const on = {}
  const reg = (name) => (fn) => { on[name] = fn; return () => { delete on[name] } }
  window.inktts = { tts: { onEvent: reg('tts') }, merge: { onLog: reg('log'), onDone: reg('done') } }
  const off = subscribeJobEvents()
  useStore.getState().setMerge({ running: true })
  on.log({ level: 'error', message: '3.m4a เสีย' })
  on.done({ totalGroups: 1, failed: 1 })
  expect(useStore.getState().merge.running).toBe(false)
  expect(useStore.getState().errors[0].details).toBe('3.m4a เสีย')
  off()
  expect(on).toEqual({})
})
