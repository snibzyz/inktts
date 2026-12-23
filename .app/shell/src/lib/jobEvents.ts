// รับเหตุการณ์ของงานแปลงเสียงและงานรวมไฟล์จาก main process ที่เดียวตลอดอายุโปรแกรม
// ห้ามย้ายไปไว้ในหน้าบริการ: หน้านั้นถูกถอดออกเมื่อผู้ใช้เปลี่ยนหน้า เหตุการณ์ช่วงนั้นหายหมด
// ปุ่มค้างที่ "กำลังทำ" ทั้งที่งานจบแล้ว

import { useStore } from '@/state/store';
import type { ServiceKey, TtsDoneEvent, TtsEvent, TtsProgEvent } from '@/types/inktts';
import { reportError } from './errorBus';

const FINAL = new Set(['DONE', 'FAIL', 'FFMPEG_FAIL', 'SKIP', 'EMPTY']);
const isFail = (status: string) => status === 'FAIL' || status === 'FFMPEG_FAIL';

export function handleTtsEvent(evt: TtsEvent) {
  const s = useStore.getState();
  // jobId ตั้งไว้ก่อนส่งคำสั่งเริ่ม เหตุการณ์แรกสุดจึงหาเจ้าของเจอเสมอ
  const key = (Object.keys(s.services) as ServiceKey[]).find((k) => s.services[k].jobId === evt.jobId);
  if (!key) return;
  switch (evt.type) {
    case 'start': // ได้คิวแล้ว เริ่มจับเวลาจริง
      s.patchRow(key, evt.fileBase, { startTime: Date.now(), endTime: undefined });
      break;
    case 'prog':
      onProg(key, evt);
      break;
    case 'limit':
      s.updateService(key, { limitInfo: { kind: evt.kind, old: evt.old, new: evt.new, initial: evt.initial } });
      break;
    case 'done':
      onDone(key, evt);
      break;
    case 'error':
      endRun(key, true);
      s.setStatus({ kind: 'fail', message: `ผิดพลาด: ${evt.message}` });
      reportError({ source: 'TTS', message: evt.message || 'TTS job error', details: `jobId: ${evt.jobId}` });
      break;
    default:
      break;
  }
}

function onProg(key: ServiceKey, evt: TtsProgEvent) {
  const failed = isFail(evt.status);
  useStore.getState().patchRow(key, evt.fileBase, {
    status: evt.status,
    done: evt.done,
    total: evt.total,
    error: failed ? evt.error || 'ไม่ทราบสาเหตุ' : undefined,
    details: failed ? evt.details : undefined,
    ...(FINAL.has(evt.status) ? { endTime: Date.now() } : {}),
  });
}

/** จบงาน · แถวที่ยังไม่ถึงไหนเมื่อถูกหยุด = "หยุดไว้" ไม่ใช่หมุนค้าง */
function endRun(key: ServiceKey, stopped: boolean) {
  const s = useStore.getState();
  s.updateService(key, {
    jobId: null,
    endTime: Date.now(),
    ...(stopped ? {
      rows: s.services[key].rows.map((r) => (FINAL.has(r.status) ? r : { ...r, status: 'STOPPED' as const, endTime: Date.now() })),
    } : {}),
  });
}

function onDone(key: ServiceKey, evt: TtsDoneEvent) {
  const s = useStore.getState();
  endRun(key, evt.cancelled);
  const { filesDone: ok = 0, filesFailed: fail = 0, filesSkipped: skip = 0, filesEmpty: empty = 0 } = evt.stats || {};
  const parts = [`สำเร็จ ${ok} ไฟล์`];
  if (fail) parts.push(`ล้มเหลว ${fail} ไฟล์`);
  if (skip) parts.push(`ข้าม ${skip} ไฟล์ที่มีเสียงอยู่แล้ว`);
  if (empty) parts.push(`ไม่มีข้อความ ${empty} ไฟล์`);
  if (evt.cancelled) {
    s.setStatus({ kind: 'warn', message: `หยุดแล้ว ${parts.join(' ')} กด "เริ่มแปลงเสียง" เพื่อทำต่อจากที่ค้าง` });
    return;
  }
  parts.push(`ใช้เวลา ${evt.elapsedSec.toFixed(1)} วินาที`);
  s.setStatus({ kind: fail ? 'fail' : 'ok', message: parts.join(' ') });
  if (!fail) return;
  const failedRows = useStore.getState().services[key].rows.filter((r) => isFail(r.status));
  const lines = failedRows.slice(0, 10).map((r) => `- ${r.base} [${r.status}] ${r.error || '(no message)'}`);
  if (failedRows.length > 10) lines.push(`...และอีก ${failedRows.length - 10} ไฟล์`);
  reportError({
    source: `${key.toUpperCase()} TTS`,
    message: `${fail} จาก ${ok + fail + skip + empty} ไฟล์ล้มเหลว`,
    details: lines.join('\n'),
  });
}

function handleMergeDone(r: { totalGroups: number; failed: number; warnings?: string[] }) {
  const s = useStore.getState();
  s.setMerge({ running: false, result: r });
  if (r.failed) {
    s.setStatus({ kind: 'fail', message: `รวมเสร็จ สำเร็จ ${r.totalGroups} กลุ่ม ล้มเหลว ${r.failed} กลุ่ม` });
    reportError({
      source: 'รวมไฟล์',
      message: `${r.failed} กลุ่มรวมไม่สำเร็จ (สำเร็จ ${r.totalGroups})`,
      details: s.merge.log.filter((l) => l.level === 'error').slice(-10).map((l) => l.message).join('\n') || undefined,
    });
  } else if (r.warnings?.length) {
    s.setStatus({ kind: 'warn', message: `รวมสำเร็จ ${r.totalGroups} กลุ่ม มี ${r.warnings.length} เรื่องต้องดูในบันทึกการรวม` });
  } else {
    s.setStatus({ kind: 'ok', message: `รวมสำเร็จ ${r.totalGroups} กลุ่ม` });
  }
}

export function subscribeJobEvents() {
  const offs = [
    window.inktts.tts.onEvent(handleTtsEvent),
    window.inktts.merge.onLog((m) => useStore.getState().appendMergeLog(m)),
    window.inktts.merge.onDone(handleMergeDone),
  ];
  return () => offs.forEach((off) => off());
}
