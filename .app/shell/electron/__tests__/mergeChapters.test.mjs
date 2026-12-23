/**
 * รวมไฟล์เสียงตามช่วงตอน — เสียงข้างในต้องตรงกับเลขในชื่อไฟล์ผลลัพธ์
 * เคสจริง 23-12-2026: โฟลเดอร์มีตอน 1-719 ขอ 601-663 ได้ไฟล์ชื่อ 601-663 แต่เสียงเป็นตอน 1-63
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { planGroups, detectAudioFiles } = require('../tts/merge.cjs');

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const files = (a, b, name = (n) => `${String(n).padStart(4, '0')}.m4a`) => range(a, b).map(name);
const plan = (list, start, end, group) => planGroups({ files: list, start, end, group });

describe('planGroups — เลือกไฟล์ตามเลขตอน', () => {
  it('ขอ 601-663 จาก 1-719 ได้ไฟล์ตอน 601 ถึง 663', () => {
    const { groups, warnings } = plan(files(1, 719), 601, 663, 63);
    expect(groups).toEqual([{ from: 601, to: 663, files: files(601, 663) }]);
    expect(warnings).toEqual([]);
  });

  it('ช่วงกลางเรื่องแบ่งหลายกลุ่ม ทุกกลุ่มตรงเลข', () => {
    const { groups } = plan(files(1, 719), 401, 520, 50);
    expect(groups.map((g) => [g.from, g.to, g.files[0], g.files.at(-1)])).toEqual([
      [401, 450, '0401.m4a', '0450.m4a'], [451, 500, '0451.m4a', '0500.m4a'], [501, 520, '0501.m4a', '0520.m4a'],
    ]);
  });

  it.each([
    ['มีชื่อตอนที่ลงท้ายด้วยเลข', (n) => `${n} ภาค ${n % 3}.m4a`],
    ['ชื่อเรื่องมีเลข', (n) => `เรื่อง2 ตอนที่ ${n}.m4a`],
    ['มีชื่อเรื่องนำหน้า', (n) => `ติดหนี้สามสิบล้าน ${n}.m4a`],
  ])('%s', (_label, name) => {
    expect(plan(files(1, 100, name), 61, 70, 10).groups[0].files).toEqual(files(61, 70, name));
  });

  it('ตอนขาดกลางช่วง เลขกลุ่มถัดไปไม่เลื่อน และบอกว่าขาดตอนไหน', () => {
    const { groups, warnings } = plan(files(1, 30).filter((f) => f !== '0005.m4a'), 1, 20, 10);
    expect(groups[1].files).toEqual(files(11, 20));
    expect(warnings).toEqual(['ไฟล์ 1-10 ขาด 1 ตอนที่ไม่มีไฟล์เสียง: 5']);
  });

  it('ไฟล์รวมเก่าที่ค้างในโฟลเดอร์ไม่ถูกหยิบแทนไฟล์รายตอน', () => {
    const { groups, warnings } = plan([...files(1, 719), '001-719.m4a'], 601, 663, 63);
    expect(groups[0].files).toEqual(files(601, 663));
    expect(warnings).toEqual(['ไม่ได้รวมไฟล์รวมเก่าที่ปนอยู่กับไฟล์รายตอน: 001-719.m4a']);
  });

  it('ไฟล์รวมเก่าไม่ถูกใช้เติมตอนที่ขาด (จะพาเสียงทั้งเรื่องเข้ามา)', () => {
    const list = [...files(1, 719).filter((f) => f !== '0605.m4a'), '001-719.m4a'];
    const { groups, warnings } = plan(list, 601, 663, 63);
    expect(groups[0].files).toEqual(files(601, 663).filter((f) => f !== '0605.m4a'));
    expect(warnings).toContain('ไฟล์ 601-663 ขาด 1 ตอนที่ไม่มีไฟล์เสียง: 605');
  });

  it('ไฟล์รวมเก่าปนอยู่มากกว่า 10%: ยังเลือกตามเลขตอน', () => {
    const merged = range(0, 19).map((i) => `${String(i * 5 + 1).padStart(3, '0')}-${String(i * 5 + 5).padStart(3, '0')}.m4a`);
    const { groups } = plan([...files(1, 100), ...merged].sort(), 11, 15, 5);
    expect(groups).toEqual([{ from: 11, to: 15, files: files(11, 15) }]);
  });

  it('ชื่อตอนขึ้นต้นด้วยเลข ไม่ใช่ช่วงตอน', () => {
    const list = ['001-3 วัน.m4a', '002.m4a', '003.m4a', '004-1000000 เหรียญ.m4a'];
    expect(plan(list, 1, 4, 4)).toEqual({ groups: [{ from: 1, to: 4, files: list }], warnings: [] });
  });

  it('เลขตอนซ้ำกันเยอะ: นับตามลำดับไฟล์ และบอกว่าตอนแรกคือไฟล์ไหน', () => {
    const list = files(1, 20).flatMap((f) => [f, f.replace('.m4a', ' (1).m4a')]);
    expect(plan(list, 11, 12, 2).warnings).toEqual(['เลขตอนในชื่อไฟล์ซ้ำกันหลายไฟล์ จึงนับตามลำดับไฟล์: ตอน 11 คือ 0006.m4a']);
  });

  it('ไฟล์ละ 3 ตอน: ไฟล์ที่คร่อมสองกลุ่มอยู่กลุ่มเดียว', () => {
    const list = [1, 4, 7, 10, 13].map((n) => `${n}-${n + 2}.m4a`);
    const { groups, warnings } = plan(list, 1, 15, 5);
    expect(groups.map((g) => g.files)).toEqual([['1-3.m4a', '4-6.m4a'], ['7-9.m4a', '10-12.m4a'], ['13-15.m4a']]);
    expect(warnings).toHaveLength(2);
  });

  it('เลขตอนซ้ำสองไฟล์: รวมทั้งคู่และบอก', () => {
    const { groups, warnings } = plan([...files(1, 20), '0020 (1).m4a'], 11, 20, 10);
    expect(groups[0].files).toHaveLength(11);
    expect(warnings[0]).toContain('ตอน 20 มี 2 ไฟล์');
  });

  it('ไม่มีตอนที่ขอ: หยุด ไม่หยิบไฟล์อื่นมาแทน', () => {
    expect(() => plan(files(1, 200), 601, 663, 63)).toThrow('ไม่มีไฟล์ตอน 601-663 ในโฟลเดอร์นี้ มีแค่ตอน 1-200');
  });

  it('เลขคนละชุดแต่จำนวนพอดีช่วง: ใช้ทุกไฟล์ตามลำดับและบอก', () => {
    const { groups, warnings } = plan(files(1, 200), 401, 600, 100);
    expect(groups.map((g) => [g.from, g.to, g.files[0]])).toEqual([[401, 500, '0001.m4a'], [501, 600, '0101.m4a']]);
    expect(warnings).toHaveLength(1);
  });

  it('ชื่อไม่มีเลขตอน หรือเลขเริ่มใหม่ทุกภาค: นับตามลำดับไฟล์', () => {
    expect(plan(['a.m4a', 'b.m4a', 'c.m4a', 'd.m4a'], 3, 4, 2).groups).toEqual([{ from: 3, to: 4, files: ['c.m4a', 'd.m4a'] }]);
    const parts = [...files(1, 50, (n) => `ภาค 1 ตอน ${n}.m4a`), ...files(1, 50, (n) => `ภาค 2 ตอน ${n}.m4a`)];
    expect(plan(parts, 51, 100, 50).groups[0].files).toEqual(parts.slice(50));
  });

  it('ตอนจบเกินที่มี: จบที่ตอนสุดท้ายจริง · มีตอน 0', () => {
    expect(plan(files(1, 719), 701, 800, 50).groups.map((g) => [g.from, g.to])).toEqual([[701, 719]]);
    expect(plan(files(0, 9), 0, 9, 10).groups[0].files).toEqual(files(0, 9));
  });
});

describe('detectAudioFiles — ค่าเริ่มต้นในช่องตอน', () => {
  it('บอกตอนแรกและตอนสุดท้ายที่มีจริง แม้มีตอนขาด', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-detect-'));
    try {
      for (const f of ['ตอน 0401.m4a', 'ตอน 0402.m4a', 'ตอน 0410.m4a']) fs.writeFileSync(path.join(dir, f), '');
      expect(detectAudioFiles(dir)).toEqual({ count: 3, start: 401, end: 410, prefix: 'ตอน ', pad: 4, numbered: true });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
