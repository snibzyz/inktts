/**
 * Purpose : ตรวจระบบรับประกาศจาก INKOS (electron/announcements.cjs) ทั้งตัวกรองรุ่น เวลา กติกาเด้ง คีย์ปิด และแคช/ETag
 * Usage   : pnpm --filter @inktts/desktop-shell test
 * Uses    : vitest, node:fs, node:os, node:path, electron/announcements.cjs
 * Output  : ผลเทสต์ผ่าน/ไม่ผ่าน (ไม่เปิดแอป ไม่แตะเน็ต ใช้โฟลเดอร์ชั่วคราวแล้วลบทิ้ง)
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// helpers/logger.cjs เขียน main.log ใต้ %APPDATA% (mac/linux ใต้ home) เมื่อไม่มี Electron → พาไปโฟลเดอร์ชั่วคราว ไม่แตะ log จริงของเครื่อง
const logHome = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-ann-log-'));
vi.stubEnv('APPDATA', logHome);
vi.stubEnv('HOME', logHome);
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(logHome, { recursive: true, force: true });
});

const {
  PROGRAM_ID,
  CACHE_FILE,
  SEEN_FILE,
  MAX_SEEN_KEYS,
  LEVEL_LABELS,
  parseVersion,
  compareVersion,
  parseRfc3339,
  isPopupAnnouncement,
  seenKey,
  sanitizeAnnouncement,
  filterActiveAnnouncements,
  filterPendingPopups,
  createAnnouncementService,
} = createRequire(import.meta.url)('../announcements.cjs');

const NOW = Date.parse('2026-12-22T00:00:00.000Z');

function makeRow(id, extra = {}) {
  return {
    id,
    level: 'warn',
    title: `Title ${id}`,
    body: 'Body text',
    programs: [],
    starts_at: '2026-01-01T00:00:00.000Z',
    ends_at: null,
    updated_at: '2026-12-20T00:00:00.000Z',
    min_version: null,
    max_version: null,
    fix: null,
    ai_note: 'secret internal note for AI only',
    url: null,
    popup: null,
    ...extra,
  };
}

describe('announcements pure helpers', () => {
  it('uses inktts program id and exact Thai level names', () => {
    expect(PROGRAM_ID).toBe('inktts');
    expect(LEVEL_LABELS).toEqual({
      down: 'ขัดข้อง',
      warn: 'มีปัญหา',
      ok: 'ใช้ได้แล้ว',
      info: 'แจ้งให้ทราบ',
    });
  });

  it('parses and compares versions strictly', () => {
    expect(parseVersion('0.2.32')).toEqual([0, 2, 32]);
    expect(parseVersion('v2.1')).toEqual([2, 1, 0]);
    expect(parseVersion('v2.0.3-beta.1+build.4')).toEqual([2, 0, 3]);
    expect(parseVersion('2.x')).toBeNull();
    expect(parseVersion('1.2.3.4')).toBeNull();
    expect(parseVersion('')).toBeNull();
    expect(compareVersion('0.2.31', '0.2.32')).toBe(-1);
    expect(compareVersion('0.2.32', '0.2.32')).toBe(0);
    expect(compareVersion('1.0', '0.99.99')).toBe(1);
    expect(compareVersion('bad', '1.0.0')).toBeNull();
  });

  it('parses RFC 3339 timestamps and rejects ambiguous formats', () => {
    expect(parseRfc3339('2026-12-22T00:00:00.000Z')).toBe(NOW);
    expect(parseRfc3339('2026-12-22T07:00:00+07:00')).toBe(NOW);
    expect(parseRfc3339('2025-01-01 00:00:00')).toBeNull();
    expect(parseRfc3339('not-a-date')).toBeNull();
    expect(parseRfc3339('')).toBeNull();
  });

  it('filters by program, version bounds, time window, and strips ai_note and unsafe url', () => {
    const rows = [
      makeRow('all', { updated_at: '2026-12-20T01:00:00.000Z' }),
      makeRow('many', { programs: ['inkidea', 'inktts'], level: 'down', url: 'https://os.inkrealm.co/status' }),
      makeRow('other', { programs: ['inkidea'] }),
      makeRow('old-only', { max_version: '0.2.32' }),
      makeRow('new-only', { min_version: '0.2.33' }),
      makeRow('range-match', { min_version: '0.2.30', max_version: '0.2.35', level: 'ok', url: 'http://insecure.example' }),
      makeRow('ended', { ends_at: '2026-12-21T23:59:59.000Z' }),
      makeRow('ends-now', { ends_at: '2026-12-22T00:00:00.000Z' }),
      makeRow('future', { starts_at: '2026-12-22T00:00:01.000Z' }),
      makeRow('bad-end', { ends_at: '2026-12-30 00:00:00' }),
      makeRow('bad-start', { starts_at: '2026-01-01 00:00:00' }),
      makeRow('bad-version', { max_version: '0.2.x' }),
      makeRow('news', { level: 'info', future_field: true, fix: 'ขั้นตอน 1\nขั้นตอน 2' }),
    ];

    const v32 = filterActiveAnnouncements(rows, { version: '0.2.32', nowMs: NOW });
    expect(v32.map((a) => a.id)).toEqual(['many', 'all', 'old-only', 'news', 'range-match']);
    expect(v32[0].url).toBe('https://os.inkrealm.co/status');
    expect(v32.find((a) => a.id === 'range-match').url).toBeNull();
    for (const item of v32) {
      expect('ai_note' in item).toBe(false);
    }

    const v33 = filterActiveAnnouncements(rows, { version: '0.2.33', nowMs: NOW });
    expect(v33.map((a) => a.id)).toEqual(['many', 'all', 'new-only', 'news', 'range-match']);

    expect(filterActiveAnnouncements(rows, { version: 'invalid', nowMs: NOW })).toEqual([]);
  });

  it('applies popup rule accurately', () => {
    expect(isPopupAnnouncement({ level: 'down', popup: null })).toBe(true);
    expect(isPopupAnnouncement({ level: 'warn', popup: null })).toBe(true);
    expect(isPopupAnnouncement({ level: 'ok', popup: null })).toBe(false);
    expect(isPopupAnnouncement({ level: 'info', popup: null })).toBe(false);
    expect(isPopupAnnouncement({ level: 'info', popup: true })).toBe(true);
    expect(isPopupAnnouncement({ level: 'ok', popup: true })).toBe(true);
    expect(isPopupAnnouncement({ level: 'down', popup: false })).toBe(false);
    expect(isPopupAnnouncement({ level: 'warn', popup: false })).toBe(false);
  });

  it('computes dismissal key from id and updated_at', () => {
    expect(seenKey({ id: 'abc', updated_at: '2026-12-22T01:00:00Z' })).toBe('abc@2026-12-22T01:00:00Z');
    expect(seenKey('abc', '2026-12-22T01:00:00Z')).toBe('abc@2026-12-22T01:00:00Z');

    const items = [
      sanitizeAnnouncement(makeRow('a', { level: 'down', updated_at: 't1' })),
      sanitizeAnnouncement(makeRow('b', { level: 'info', popup: true, updated_at: 't1' })),
      sanitizeAnnouncement(makeRow('c', { level: 'info', popup: null, updated_at: 't1' })),
    ];
    expect(filterPendingPopups(items, []).map((i) => i.id)).toEqual(['a', 'b']);
    expect(filterPendingPopups(items, ['a@t1']).map((i) => i.id)).toEqual(['b']);

    // Edited announcement gets a new updated_at -> pops again
    const edited = [{ ...items[0], updated_at: 't2' }];
    expect(filterPendingPopups(edited, ['a@t1']).map((i) => i.id)).toEqual(['a']);
  });
});

describe('createAnnouncementService', () => {
  const dirs = [];
  const tempDir = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-ann-'));
    dirs.push(d);
    return d;
  };
  afterAll(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('fetches with ETag, handles 304, persists cache offline, and strips ai_note', async () => {
    const dir = tempDir();
    const calls = [];
    let mode = 'ok';
    const onUpdate = vi.fn();

    const fetchImpl = async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (mode === 'offline') throw new Error('network down');
      if (mode === '304') {
        return { status: 304, ok: false, headers: { get: () => null } };
      }
      return {
        status: 200,
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === 'etag' ? '"etag-1"' : null) },
        json: async () => ({
          data: [
            makeRow('d1', { level: 'down', updated_at: '2026-12-21T00:00:00.000Z', ai_note: 'hidden' }),
            makeRow('i1', { level: 'info', updated_at: '2026-12-21T01:00:00.000Z' }),
          ],
        }),
      };
    };

    const svc = createAnnouncementService({
      getUserDataDir: () => dir,
      getVersion: () => '0.2.32',
      fetchImpl,
      now: () => NOW,
      onUpdate,
    });

    expect(await svc.refresh()).toBe(true);
    expect(calls[0].url).toBe('https://os.inkrealm.co/api/v1/announcements?program=inktts');
    expect(calls[0].headers['If-None-Match']).toBeUndefined();

    const saved = JSON.parse(fs.readFileSync(path.join(dir, CACHE_FILE), 'utf8'));
    expect(saved.etag).toBe('"etag-1"');
    expect(saved.data[0].ai_note).toBeUndefined();

    const snap1 = svc.getSnapshot();
    expect(snap1.items.map((a) => a.id)).toEqual(['d1', 'i1']);
    expect(snap1.popups.map((a) => a.id)).toEqual(['d1']);

    mode = '304';
    expect(await svc.refresh()).toBe(true);
    expect(calls[1].headers['If-None-Match']).toBe('"etag-1"');
    expect(svc.getSnapshot().items.map((a) => a.id)).toEqual(['d1', 'i1']);

    mode = 'offline';
    expect(await svc.refresh()).toBe(false);
    expect(svc.getSnapshot().items.map((a) => a.id)).toEqual(['d1', 'i1']);
    expect(onUpdate).toHaveBeenCalledTimes(2);
  });

  it('persists dismissal and re-pops when updated_at changes, capping seen keys', async () => {
    const dir = tempDir();
    let updatedAt = '2026-12-21T00:00:00.000Z';
    const onUpdate = vi.fn();

    const svc = createAnnouncementService({
      getUserDataDir: () => dir,
      getVersion: () => '0.2.32',
      now: () => NOW,
      onUpdate,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        headers: { get: () => '"e"' },
        json: async () => ({ data: [makeRow('a', { level: 'down', updated_at: updatedAt })] }),
      }),
    });

    await svc.refresh();
    expect(svc.getSnapshot().popups).toHaveLength(1);

    const dismissed = svc.dismiss('a', updatedAt);
    expect(dismissed.ok).toBe(true);
    expect(dismissed.snapshot.popups).toHaveLength(0);
    expect(svc.getSnapshot().items).toHaveLength(1);

    // Same updated_at stays dismissed
    await svc.refresh();
    expect(svc.getSnapshot().popups).toHaveLength(0);

    // New updated_at pops again
    updatedAt = '2026-12-22T00:00:00.000Z';
    await svc.refresh();
    expect(svc.getSnapshot().popups).toHaveLength(1);

    // Cap seen keys at MAX_SEEN_KEYS
    for (let i = 0; i < MAX_SEEN_KEYS + 15; i += 1) {
      svc.dismiss(`old-${i}`, 'u1');
    }
    const storedSeen = JSON.parse(fs.readFileSync(path.join(dir, SEEN_FILE), 'utf8'));
    expect(storedSeen).toHaveLength(MAX_SEEN_KEYS);
    expect(storedSeen[storedSeen.length - 1]).toBe(`old-${MAX_SEEN_KEYS + 14}@u1`);
  });
});

it('fresh = everything not closed yet, news included', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-fresh-'));
  const row = (id, level) => ({ id, level, title: id, starts_at: '2026-01-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' });
  const service = createAnnouncementService({
    getUserDataDir: () => dir,
    getVersion: () => '1.0.0',
    fetchImpl: async () => ({ status: 200, ok: true, headers: { get: () => null }, json: async () => ({ data: [row('a', 'info'), row('b', 'down')] }) }),
  });
  await service.refresh();
  expect(service.getSnapshot().fresh.map((a) => a.id)).toEqual(['b', 'a']);
  expect(service.dismiss('b', '2026-12-01T00:00:00Z').snapshot.fresh.map((a) => a.id)).toEqual(['a']);
  fs.rmSync(dir, { recursive: true, force: true });
});
