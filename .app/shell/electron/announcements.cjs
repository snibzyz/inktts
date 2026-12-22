'use strict';
/**
 * Purpose : ดึงและกรองประกาศสถานะ/ข่าวสารของโปรแกรมจาก INKOS (os.inkrealm.co) ให้ INKTTS แสดงแบนเนอร์และกล่องแจ้งเตือน
 *           ทำตามสัญญา E:/Mega Project/INKOS/docs/api/announcements.md และต้นแบบ Rust ของ INKATLAS
 * Usage   : const announcements = require('./announcements.cjs')
 *           announcements.registerIpc() / announcements.start(() => mainWindow) / announcements.stop()
 *           เทสต์เรียกฟังก์ชันบริสุทธิ์และ createAnnouncementService(...) ได้โดยไม่ต้องมี Electron
 * Uses    : electron (app, ipcMain — เฉพาะตอนรันในแอป), node:fs, node:path, globalThis.fetch,
 *           helpers/logger.cjs, INKOS /api/v1/announcements?program=inktts
 * Output  : แคชที่ userData/announcements.json, รายการที่ปิดแล้วที่ userData/announcements-seen.json
 *           ส่ง IPC event 'announcements:update' (ตัด ai_note ออกก่อนส่งเสมอ)
 */

const fs = require('node:fs');
const path = require('node:path');
const { createLogger } = require('./helpers/logger.cjs');

let electron = null;
try {
  electron = require('electron');
} catch {
  electron = null;
}

const log = createLogger('announcements');

const PROGRAM_ID = 'inktts';
const INKOS_ORIGIN = 'https://os.inkrealm.co';
const CHECK_EVERY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const CACHE_FILE = 'announcements.json';
const SEEN_FILE = 'announcements-seen.json';
const MAX_SEEN_KEYS = 200;

const LEVEL_LABELS = Object.freeze({
  down: 'ขัดข้อง',
  warn: 'มีปัญหา',
  ok: 'ใช้ได้แล้ว',
  info: 'แจ้งให้ทราบ',
});

const LEVEL_RANK = Object.freeze({
  down: 0,
  warn: 1,
  info: 2,
  ok: 3,
});

const RFC3339_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

/**
 * แปลงเลขรุ่นเช่น "2.0.3", "v2.0.3-beta.1", "2.1" เป็น [major, minor, patch]
 * คืน null ถ้ารูปแบบไม่ใช่เลขรุ่น (ไม่เกิน 3 ส่วนที่เป็นตัวเลข)
 */
function parseVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^[vV]/, '');
  const core = trimmed.split(/[-+]/)[0];
  if (!core) return null;
  const parts = core.split('.');
  if (parts.length === 0 || parts.length > 3) return null;
  const nums = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isSafeInteger(n)) return null;
    nums.push(n);
  }
  return [nums[0] || 0, nums[1] || 0, nums[2] || 0];
}

function compareParsedVersion(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

function compareVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  return compareParsedVersion(pa, pb);
}

/**
 * แปลงเวลาแบบ RFC 3339 / ISO 8601 (ต้องมีตัวคั่น T และโซนเวลา Z หรือ ±HH:MM)
 * คืน timestamp ms หรือ null ถ้าอ่านไม่ได้
 */
function parseRfc3339(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const m = RFC3339_RE.exec(s);
  if (!m) return null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function isPopupAnnouncement(item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.popup === 'boolean') return item.popup;
  return item.level === 'down' || item.level === 'warn';
}

function seenKey(itemOrId, updatedAt) {
  if (itemOrId && typeof itemOrId === 'object') {
    const id = typeof itemOrId.id === 'string' ? itemOrId.id : '';
    const upd = typeof itemOrId.updated_at === 'string' ? itemOrId.updated_at : '';
    return `${id}@${upd}`;
  }
  const id = typeof itemOrId === 'string' ? itemOrId : '';
  const upd = typeof updatedAt === 'string' ? updatedAt : '';
  return `${id}@${upd}`;
}

/**
 * ตัดและจัดรูปข้อมูลประกาศให้ปลอดภัยก่อนเก็บ/ส่งให้หน้าจอ
 * ตัด ai_note ออกเสมอเพื่อไม่ให้หลุดไปแสดงบน UI
 */
function sanitizeAnnouncement(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  const level = typeof raw.level === 'string' && raw.level.trim() ? raw.level.trim() : 'info';
  const body = typeof raw.body === 'string' ? raw.body : '';
  const programs = Array.isArray(raw.programs)
    ? raw.programs.filter((p) => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
    : [];
  const starts_at = typeof raw.starts_at === 'string' ? raw.starts_at.trim() : '';
  const ends_at = typeof raw.ends_at === 'string' && raw.ends_at.trim() ? raw.ends_at.trim() : null;
  const updated_at = typeof raw.updated_at === 'string' ? raw.updated_at.trim() : '';
  const min_version = typeof raw.min_version === 'string' && raw.min_version.trim() ? raw.min_version.trim() : null;
  const max_version = typeof raw.max_version === 'string' && raw.max_version.trim() ? raw.max_version.trim() : null;
  const fix = typeof raw.fix === 'string' && raw.fix.trim() ? raw.fix : null;
  const rawUrl = typeof raw.url === 'string' ? raw.url.trim() : '';
  const url = /^https:\/\//i.test(rawUrl) ? rawUrl : null;
  const popup = typeof raw.popup === 'boolean' ? raw.popup : null;

  return {
    id,
    level,
    title,
    body,
    programs,
    starts_at,
    ends_at,
    updated_at,
    min_version,
    max_version,
    fix,
    url,
    popup,
  };
}

/**
 * ตรวจว่าประกาศนี้มีผลกับโปรแกรม รุ่น และเวลาปัจจุบันหรือไม่
 * เงื่อนไขที่ไม่มีค่า = ไม่จำกัด; เงื่อนไขที่อ่านค่าไม่ได้ = ซ่อนประกาศไว้ก่อน
 */
function isForApp(item, { program = PROGRAM_ID, version, nowMs = Date.now() } = {}) {
  if (!item || !item.id || !item.title) return false;
  const currentVersion = parseVersion(version);
  if (!currentVersion) return false;

  if (Array.isArray(item.programs) && item.programs.length > 0 && !item.programs.includes(program)) {
    return false;
  }

  if (item.starts_at) {
    const startMs = parseRfc3339(item.starts_at);
    if (startMs === null || startMs > nowMs) return false;
  }

  if (item.ends_at !== null && item.ends_at !== undefined) {
    const endMs = parseRfc3339(item.ends_at);
    if (endMs === null || endMs <= nowMs) return false;
  }

  if (item.min_version !== null && item.min_version !== undefined) {
    const minV = parseVersion(item.min_version);
    if (!minV || compareParsedVersion(minV, currentVersion) > 0) return false;
  }

  if (item.max_version !== null && item.max_version !== undefined) {
    const maxV = parseVersion(item.max_version);
    if (!maxV || compareParsedVersion(currentVersion, maxV) > 0) return false;
  }

  return true;
}

function levelRank(level) {
  return Object.prototype.hasOwnProperty.call(LEVEL_RANK, level) ? LEVEL_RANK[level] : 4;
}

function filterActiveAnnouncements(rows, { program = PROGRAM_ID, version, nowMs = Date.now() } = {}) {
  if (!Array.isArray(rows)) return [];
  const items = [];
  for (const raw of rows) {
    const clean = sanitizeAnnouncement(raw);
    if (!clean) continue;
    if (isForApp(clean, { program, version, nowMs })) {
      items.push(clean);
    }
  }
  items.sort((a, b) => {
    const rankDiff = levelRank(a.level) - levelRank(b.level);
    if (rankDiff !== 0) return rankDiff;
    if (a.updated_at === b.updated_at) return 0;
    return a.updated_at < b.updated_at ? 1 : -1;
  });
  return items;
}

function filterPendingPopups(items, seenKeys) {
  const seen = new Set(Array.isArray(seenKeys) ? seenKeys : []);
  return (Array.isArray(items) ? items : []).filter(
    (item) => isPopupAnnouncement(item) && !seen.has(seenKey(item)),
  );
}

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function createAnnouncementService({
  getUserDataDir,
  getVersion,
  fetchImpl = globalThis.fetch,
  baseUrl = process.env.INKTTS_INKOS_BASE || INKOS_ORIGIN,
  program = PROGRAM_ID,
  now = () => Date.now(),
  timeoutMs = REQUEST_TIMEOUT_MS,
  onUpdate = null,
} = {}) {
  let inflight = null;

  function cacheFile() {
    return path.join(getUserDataDir(), CACHE_FILE);
  }

  function seenFile() {
    return path.join(getUserDataDir(), SEEN_FILE);
  }

  function readCache() {
    const saved = readJsonSafe(cacheFile(), null);
    if (!saved || typeof saved !== 'object') {
      return { etag: null, checked_at: null, data: [] };
    }
    return {
      etag: typeof saved.etag === 'string' && saved.etag ? saved.etag : null,
      checked_at: typeof saved.checked_at === 'string' ? saved.checked_at : null,
      data: Array.isArray(saved.data) ? saved.data : [],
    };
  }

  function readSeenKeys() {
    const saved = readJsonSafe(seenFile(), []);
    return Array.isArray(saved) ? saved.filter((k) => typeof k === 'string') : [];
  }

  function getSnapshot() {
    const cache = readCache();
    const seen = readSeenKeys();
    const items = filterActiveAnnouncements(cache.data, {
      program,
      version: getVersion(),
      nowMs: now(),
    });
    const popups = filterPendingPopups(items, seen);
    return {
      items,
      popups,
      // ทุกระดับที่ผู้ใช้ยังไม่ได้กดปิด
      fresh: items.filter((item) => !seen.includes(seenKey(item))),
      checkedAt: cache.checked_at,
    };
  }

  function emitUpdate() {
    if (typeof onUpdate === 'function') {
      try {
        onUpdate(getSnapshot());
      } catch (err) {
        log.warn('onUpdate failed', { err: err && err.message ? err.message : String(err) });
      }
    }
  }

  function saveCache(etag, data) {
    const checkedAt = new Date(now()).toISOString();
    writeJsonAtomic(cacheFile(), { etag, checked_at: checkedAt, data });
  }

  async function doRefresh() {
    if (typeof fetchImpl !== 'function') return false;
    const saved = readCache();
    const url = `${String(baseUrl).replace(/\/+$/, '')}/api/v1/announcements?program=${encodeURIComponent(program)}`;
    const headers = {
      'User-Agent': `INKTTS/${getVersion()}`,
    };
    if (saved.etag) {
      headers['If-None-Match'] = saved.etag;
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    if (timer && typeof timer.unref === 'function') timer.unref();

    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: controller ? controller.signal : undefined,
      });

      if (res.status === 304) {
        saveCache(saved.etag, saved.data);
        emitUpdate();
        return true;
      }

      if (!res.ok) {
        log.warn('fetch failed', { status: res.status });
        return false;
      }

      const json = await res.json();
      if (!json || !Array.isArray(json.data)) {
        log.warn('invalid payload');
        return false;
      }

      const etag = res.headers && typeof res.headers.get === 'function'
        ? (res.headers.get('etag') || null)
        : null;
      const sanitizedRows = json.data.map(sanitizeAnnouncement).filter(Boolean);
      saveCache(etag, sanitizedRows);
      emitUpdate();
      return true;
    } catch (err) {
      log.warn('refresh error', { err: err && err.message ? err.message : String(err) });
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function refresh() {
    if (inflight) return inflight;
    inflight = doRefresh().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  function dismiss(id, updatedAt) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) {
      return { ok: false, snapshot: getSnapshot() };
    }
    const key = seenKey(cleanId, updatedAt);
    const all = readSeenKeys();
    if (!all.includes(key)) {
      all.push(key);
      const trimmed = all.length > MAX_SEEN_KEYS ? all.slice(all.length - MAX_SEEN_KEYS) : all;
      try {
        writeJsonAtomic(seenFile(), trimmed);
      } catch (err) {
        log.warn('write seen failed', { err: err && err.message ? err.message : String(err) });
        return { ok: false, snapshot: getSnapshot() };
      }
    }
    const snapshot = getSnapshot();
    if (typeof onUpdate === 'function') {
      try {
        onUpdate(snapshot);
      } catch (err) {
        log.warn('onUpdate failed', { err: err && err.message ? err.message : String(err) });
      }
    }
    return { ok: true, snapshot };
  }

  return {
    refresh,
    getSnapshot,
    dismiss,
  };
}

// ── Electron singleton wiring ─────────────────────────────────────────────

let getMainWindow = () => null;
let service = null;
let pollTimer = null;
let ipcRegistered = false;

function sendSnapshot(snapshot) {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  win.webContents.send('announcements:update', snapshot);
}

function getService() {
  if (!service) {
    if (!electron || !electron.app) {
      throw new Error('announcements service requires Electron app or explicit createAnnouncementService()');
    }
    service = createAnnouncementService({
      getUserDataDir: () => electron.app.getPath('userData'),
      getVersion: () => electron.app.getVersion(),
      onUpdate: sendSnapshot,
    });
  }
  return service;
}

function registerIpc() {
  if (ipcRegistered || !electron || !electron.ipcMain) return;
  ipcRegistered = true;

  electron.ipcMain.handle('announcements:get', () => {
    try {
      return getService().getSnapshot();
    } catch (err) {
      log.warn('announcements:get failed', { err: err && err.message ? err.message : String(err) });
      return { items: [], popups: [], checkedAt: null };
    }
  });

  electron.ipcMain.handle('announcements:dismiss', (_event, payload) => {
    const id = payload && typeof payload === 'object' ? payload.id : '';
    const updatedAt = payload && typeof payload === 'object' ? payload.updatedAt : '';
    try {
      return getService().dismiss(id, updatedAt);
    } catch (err) {
      log.warn('announcements:dismiss failed', { err: err && err.message ? err.message : String(err) });
      return { ok: false, snapshot: { items: [], popups: [], checkedAt: null } };
    }
  });
}

function stop() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function start(windowGetter) {
  getMainWindow = typeof windowGetter === 'function' ? windowGetter : () => windowGetter;
  stop();

  const svc = getService();
  const win = getMainWindow();
  const emitCached = () => {
    sendSnapshot(svc.getSnapshot());
  };

  if (win && !win.isDestroyed() && win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', emitCached);
  } else {
    emitCached();
  }

  void svc.refresh();

  pollTimer = setInterval(() => {
    void svc.refresh();
  }, CHECK_EVERY_MS);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
}

module.exports = {
  PROGRAM_ID,
  INKOS_ORIGIN,
  CHECK_EVERY_MS,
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
  isForApp,
  filterActiveAnnouncements,
  filterPendingPopups,
  createAnnouncementService,
  registerIpc,
  start,
  stop,
};
