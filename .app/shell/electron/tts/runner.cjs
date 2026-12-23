// TTS orchestrator — port ของ run_batch จาก _lib.py
// per-job state, semaphores, parallel chunk fetching, ffmpeg concat, progress events

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { splitLines, splitChars, speakable } = require('./splitter.cjs');
const { AdaptiveLimiter, Semaphore, CancelledError } = require('./adaptive.cjs');
const { ffmpegConcat } = require('./ffmpeg.cjs');
const edge = require('./edge.cjs');
const google = require('./google.cjs');
const rv = require('./responsivevoice.cjs');
const bing = require('./bing.cjs');
const { getServiceCacheDir, holdWorkdir, releaseWorkdir, removeTree } = require('../helpers/paths.cjs');
const { readTextFile } = require('../helpers/readText.cjs');
const { textTag, readAudioTag } = require('../helpers/audioTag.cjs');
const { createLogger } = require('../helpers/logger.cjs');
const { sortPathsNatural } = require('../helpers/naturalSort.cjs');
const { getVoiceConfig, noteVoiceResult, resolveJobChannel } = require('../helpers/voiceRemoteConfig.cjs');

const runnerLog = createLogger('runner');

const ENGINES = { edge, google, rv, bing };

const safeInt = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

/** ช่องสำรองใช้ค่าคนละแบบ: Edge กับ Bing ความเร็วเป็น "+30%" ส่วน Google เป็นตัวคูณ 1.3 */
function optionsForChannel(opts, from, to, voice) {
  const next = { ...opts, voice, batchSize: undefined, connectionsPerFile: undefined };
  if (to === 'google' && from !== 'google') {
    const pct = parseFloat(opts.rate) || 0;
    next.tempo = Math.min(2, Math.max(0.5, 1 + pct / 100));
    delete next.rate;
    delete next.voice;
  } else if (from === 'google' && to !== 'google') {
    const pct = Math.round((Number(opts.tempo ?? 1) - 1) * 100);
    next.rate = `${pct >= 0 ? '+' : ''}${pct}%`;
    delete next.tempo;
    delete next.chunkChars;
  }
  return next;
}

/** ชื่อโฟลเดอร์แคชของไฟล์: ท่อนที่ค้างใช้ต่อได้เฉพาะเมื่อข้อความทุกท่อนและเสียงพากย์ตรงเดิม
 *  คนละเรื่องที่ชื่อไฟล์เหมือนกัน หรือเปลี่ยนเสียงกลางทาง = คนละโฟลเดอร์ เสียงไม่มีวันปนกัน
 *  (ไม่รวม tempo เพราะปรับตอนรวมไฟล์ ไม่ได้อยู่ในท่อน) */
function chunksSignature(chunks, { voice, rate, gender, lang } = {}) {
  return crypto.createHash('sha1').update(JSON.stringify([chunks, voice, rate, gender, lang])).digest('hex').slice(0, 16);
}

const STALE_CACHE_MS = 24 * 60 * 60 * 1000;

/** ลบแคชเก่าของชื่อไฟล์นี้: ท่อนแบบรุ่นก่อน (อยู่ตรง ๆ ไม่รู้ว่าเสียงอะไร) และชุดที่ไม่ได้แตะเกิน 1 วัน */
function pruneBaseCache(baseDir, keep) {
  let entries;
  try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const p = path.join(baseDir, ent.name);
    if (p === keep) continue;
    try {
      if (!ent.isDirectory() || Date.now() - fs.statSync(p).mtimeMs > STALE_CACHE_MS) removeTree(p);
    } catch { /* noop */ }
  }
}

/** ท่อนเสียงใช้ได้จริง: เกิน 1 KB และเป็น mp3 (หน้าเว็บแจ้งโดนบล็อกก็เกิน 1 KB แต่ทำให้เสียงหลังท่อนนั้นหายทั้งตอน) */
function isUsableChunk(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    if (fs.fstatSync(fd).size <= 1024) return false;
    const head = Buffer.alloc(3);
    fs.readSync(fd, head, 0, 3, 0);
    return head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** ไฟล์เสียงปลายทางตอนนี้: ยังไม่มี = null · ของข้อความนี้ = 'ours' · ชื่อเดียวกันแต่ทำจากข้อความอื่น = 'other'
 *  ไฟล์ที่ไม่มีป้าย (รุ่นก่อน 2.1.9) บอกไม่ได้ว่าของใคร ถือว่าเป็นของข้อความนี้เหมือนเดิม */
function outputState(file, tag) {
  try { if (fs.statSync(file).size <= 1024) return null; } catch { return null; }
  const oldTag = readAudioTag(file);
  return oldTag && oldTag !== tag ? 'other' : 'ours';
}

// ไฟล์ปลายทางที่งานในโปรแกรมนี้กำลังทำอยู่ (หน้าบริการสองหน้า หรือหน้าบริการกับคิว เลือกโฟลเดอร์เดียวกันได้)
// ปล่อยให้ทำพร้อมกัน = ขึ้นว่าเสร็จทั้งคู่ แต่เหลือเสียงของงานที่จบทีหลังงานเดียว
const activeOutputs = new Set();
const STALE_TMP_MS = 10 * 60 * 1000;
const outputKey = (file) => path.resolve(file).toLowerCase();

const OTHER_TEXT_ERROR = 'มีไฟล์เสียงชื่อนี้อยู่แล้ว แต่ทำจากข้อความอื่น เลือกโฟลเดอร์ผลลัพธ์ใหม่ หรือลบไฟล์เสียงเดิมแล้วเริ่มอีกครั้ง';

/** งานที่ลองใหม่กี่รอบก็ไม่ผ่านจนกว่าผู้ใช้จะแก้ (คิวไม่ต้องลองซ้ำ) */
class UserFixError extends Error {
  constructor(message) { super(message); this.needsUser = true; }
}

function buildSplitter(serviceKey, opts, channelConfig) {
  const eng = ENGINES[serviceKey];
  const limit = eng.maxChunkCharsFor ? eng.maxChunkCharsFor(channelConfig) : eng.maxChunkChars;
  if (eng.splitMode === 'lines') {
    const linesPerChunk = Number(opts.linesPerChunk ?? opts['lines-per-chunk'] ?? 1);
    // บริการที่มีเพดานต่อคำขอ (Bing 200 ตัว) → แตกท่อนที่ยาวเกินที่ขอบคำ ไม่ให้ล้มทุกรอบ
    const max = limit;
    return (text) => splitLines(text, linesPerChunk)
      .flatMap((c) => (max && c.length > max ? splitChars(c, max) : [c]))
      .filter((c) => speakable(c)); // ท่อนที่เสียงไทยอ่านไม่ได้เลย (จีนล้วน ฯลฯ) ส่งไปก็ล้มทุกรอบ
  }
  const chunkChars = Number(opts.chunkChars ?? opts['chunk-chars'] ?? 120);
  const size = limit ? Math.min(chunkChars, limit) : chunkChars;
  return (text) => splitChars(text, size);
}

function buildFetchFn(serviceKey, opts, channelConfig, signal) {
  const eng = ENGINES[serviceKey];
  return (text, outPath) => eng.fetchChunk({ text, outPath, ...opts, channelConfig, signal });
}

class TTSJob {
  constructor({ jobId, serviceKey, files, options, onEvent }) {
    this.jobId = jobId;
    this.serviceKey = serviceKey;
    // absolute paths — เรียงตามตอนเสมอ (natural sort) ไม่ว่าผู้เรียกส่งมาลำดับไหน
    // → ไฟล์ได้ slot ตามลำดับตอน 1, 2, … 10, 11 (ไม่ใช่ 1, 10, 100 … 109, 11)
    this.files = sortPathsNatural(files);
    this.options = options;
    this.onEvent = onEvent || (() => {});
    this.cancelled = false;
    this.startTime = Date.now();
    this.stats = { totalFiles: files.length, filesDone: 0, filesFailed: 0, filesNeedUser: 0, filesSkipped: 0, filesEmpty: 0, chunksDone: 0, chunksTotal: 0 };
    // เก็บ ref limiter/semaphore ทั้งหมดที่ active เพื่อ abort ตอน cancel
    this._activeLimiters = new Set();
    // wakers สำหรับ cancellable sleep — cancel() จะ reject ทุก sleep ที่ค้าง
    // → กด Stop ตอน backoff (สูงสุด 32 วิ) ก็หยุดทันที ไม่ต้องรอจบรอบ
    this._sleepWakers = new Set();
    // watchdog intervals — cross-check ว่า output file โผล่ขึ้นมาแล้วหรือยัง
    // (เคส: chunks ค้าง แต่ ffmpeg ของ run ก่อนเคย concat เสร็จ → file มี → ไม่ต้องค้าง)
    this._activeWatchdogs = new Set();
    // โฟลเดอร์แคชและไฟล์ปลายทางที่จองไว้ — ปล่อยตอนงานจบ
    this._workdirs = new Set();
    this._outputs = new Set();
    this._abort = new AbortController(); // หยุด ffmpeg ที่กำลังรวม
  }

  emit(type, data) {
    this.onEvent({ jobId: this.jobId, type, ...data });
  }

  prog(fileBase, status, done, total, error, details) {
    // error: เฉพาะ FAIL / FFMPEG_FAIL — string สั้นๆ บอก root cause
    // details: optional structured object (e.g., ffmpeg argv + stderr + path) สำหรับ Error Inbox
    // UI ใช้สำหรับโชว์ tooltip + ปุ่ม "คัดลอกรายงานปัญหา"
    this.emit('prog', {
      fileBase, status, done, total,
      ...(error ? { error } : {}),
      ...(details ? { details } : {}),
    });
  }

  start(fileBase) {
    this.emit('start', { fileBase });
  }

  log(level, message) {
    this.emit('log', { level, message });
  }

  cancel() {
    this.cancelled = true;
    this._abort.abort();
    // ปลุก waiter ในทุก semaphore/limiter ที่ยังค้าง → fetchOne รับ CancelledError
    // → flag chunk fail → Promise.all จบ → ไม่ค้างยาวเมื่อ cap shrink มาก
    for (const lim of this._activeLimiters) {
      try { lim.abort(); } catch { /* noop */ }
    }
    // ปลุก backoff sleep ทุกตัว → _fetchWithRetry รับ throw → catch ที่ fetchOne
    // → ไม่งั้น cancel ตอน sleep ระหว่าง retry รอบสุดท้าย = รอ 32 วินาที
    for (const wake of this._sleepWakers) {
      try { wake(); } catch { /* noop */ }
    }
    this._sleepWakers.clear();
    // หยุด watchdog ที่ poll output file
    for (const w of this._activeWatchdogs) {
      try { clearInterval(w); } catch { /* noop */ }
    }
    this._activeWatchdogs.clear();
  }

  // sleep ที่ cancel ปลุกได้ — register waker ไว้ใน job แล้ว cancel() เรียก wake() เพื่อ reject
  _sleep(ms) {
    if (this.cancelled) return Promise.reject(new CancelledError());
    return new Promise((resolve, reject) => {
      let waker;
      const t = setTimeout(() => {
        this._sleepWakers.delete(waker);
        resolve();
      }, ms);
      waker = () => {
        clearTimeout(t);
        this._sleepWakers.delete(waker);
        reject(new CancelledError());
      };
      this._sleepWakers.add(waker);
    });
  }

  _failOtherText(base, done, total) {
    this.stats.filesFailed += 1;
    this.stats.filesNeedUser += 1;
    this.prog(base, 'FAIL', done, total, OTHER_TEXT_ERROR);
  }

  async _prepareFile(inputPath, splitFn) {
    const base = path.basename(inputPath, path.extname(inputPath));
    const fmt = this.options.fmt || 'm4a';
    const outputDir = this.options.outputDir;
    const baseDir = path.join(getServiceCacheDir(this.serviceKey), base);
    const outputPath = path.join(outputDir, `${base}.${fmt}`);

    let text;
    try {
      text = readTextFile(inputPath);
    } catch (err) {
      this.stats.filesFailed += 1;
      this.log('error', `read ${base}: ${err.message}`);
      this.prog(base, 'FAIL', 0, 0, `เปิดไฟล์ข้อความไม่ได้: ${err.message}`);
      return null;
    }
    const tag = textTag(text);
    const existing = outputState(outputPath, tag);
    if (existing === 'other') {
      // เรื่องอื่นที่ใช้ชื่อไฟล์เหมือนกัน หรือแก้เนื้อหาแล้ว: ห้ามบอกว่าเสร็จ และห้ามเขียนทับเอง
      this._failOtherText(base, 0, 0);
      return null;
    }
    if (existing) {
      this.stats.filesSkipped += 1;
      this.prog(base, 'SKIP', 1, 1);
      return null;
    }
    const outKey = outputKey(outputPath);
    if (activeOutputs.has(outKey) && !this._outputs.has(outKey)) {
      this.stats.filesFailed += 1;
      this.prog(base, 'FAIL', 0, 0, 'อีกงานกำลังทำไฟล์ชื่อนี้ในโฟลเดอร์ผลลัพธ์เดียวกัน รอให้เสร็จก่อน หรือเลือกโฟลเดอร์ผลลัพธ์ใหม่');
      return null;
    }
    activeOutputs.add(outKey);
    this._outputs.add(outKey);
    // เคลียร์ partial leftover ใน output dir (ffmpeg เขียน <base>.partial-<token>.m4a)
    // ที่อาจค้างจากครั้งก่อน power loss/kill กลาง concat
    try {
      const prefix = `${base}.partial-`;
      for (const ent of fs.readdirSync(outputDir)) {
        if (ent.startsWith(prefix) && ent.endsWith(`.${fmt}`)) {
          try { fs.unlinkSync(path.join(outputDir, ent)); } catch { /* noop */ }
        }
      }
    } catch { /* noop */ }
    const chunks = text ? splitFn(text) : [];
    if (!chunks.length) {
      this.stats.filesEmpty += 1;
      this.prog(base, 'EMPTY', 0, 0);
      return null;
    }
    this.stats.chunksTotal += chunks.length;
    // ทุก instance อ่านเขียนที่เดียวกันได้: ชื่อโฟลเดอร์ผูกกับเนื้อหาและเสียง ท่อนที่เจอจึงเป็นของงานนี้แน่นอน
    // chunks เขียนด้วย temp+rename (ใน engine แต่ละตัว) → ไม่มี mid-write collision
    // chunks ที่ทำไว้แล้ว fetchOne ข้าม (= auto-resume)
    const workdir = path.join(baseDir, chunksSignature(chunks, this.options));
    holdWorkdir(workdir);
    this._workdirs.add(workdir);
    fs.mkdirSync(workdir, { recursive: true });
    pruneBaseCache(baseDir, workdir);
    // เคลียร์ tmp leftover จาก crash/power loss ครั้งก่อน (`.tmp` / `.partial`)
    // เฉพาะที่เก่าเกิน 10 นาที: อีกงานที่ข้อความและเสียงเดียวกันเขียนอยู่ในโฟลเดอร์นี้ได้
    try {
      for (const ent of fs.readdirSync(workdir)) {
        if (!ent.endsWith('.tmp') && !ent.endsWith('.partial')) continue;
        const file = path.join(workdir, ent);
        try { if (Date.now() - fs.statSync(file).mtimeMs > STALE_TMP_MS) fs.unlinkSync(file); } catch { /* noop */ }
      }
    } catch { /* noop */ }
    const chunkPaths = chunks.map((_, i) => path.join(workdir, `${String(i).padStart(6, '0')}.mp3`));
    // นับ cache hit/miss ตั้งแต่ prepare เพื่อ log scenario "chunks อยู่แล้ว แค่รวม"
    const cachedCount = chunkPaths.filter(isUsableChunk).length;
    // PENDING = รอคิว (มี total แล้ว แต่ยังไม่ได้ slot) — UI ใช้แยกจาก WORK
    this.prog(base, 'PENDING', 0, chunks.length);
    runnerLog.info('prepare', {
      base, totalChunks: chunks.length, cachedChunks: cachedCount,
      willFetch: chunks.length - cachedCount,
      cacheHitRatio: chunks.length ? +(cachedCount / chunks.length).toFixed(3) : 0,
      workdir,
    });
    return {
      inputPath, base, outputPath, workdir, tag,
      chunks, chunkPaths, remaining: chunks.length, failed: false,
      // finalized = true หลัง _finalizeFile (หรือ FAIL terminate) ถูกเรียก —
      // กัน chunk ที่ resolve มาทีหลัง (เช่น WS reply ช้า) ส่ง prog WORK ทับ DONE/FAIL
      // (เคย user เห็น: ไฟล์ output มีแล้ว 5-7MB แต่ UI ยังหมุน 35/41)
      finalized: false,
      cachedAtStart: cachedCount, fetchedThisRun: 0,
    };
  }

  async _finalizeFile(state) {
    if (state.failed) return;
    const fmt = this.options.fmt || 'm4a';
    const tempo = Number(this.options.tempo ?? 1.0);
    const listPath = path.join(state.workdir, 'list.txt');
    const total = state.chunks.length;
    // log per-file summary ก่อนเรียก ffmpeg — ให้เห็นชัดในไฟล์ log ว่า
    // มาถึง concat ด้วย cache ratio เท่าไหร่ (scenario "ไม่ fetch ใหม่เลย" จะชัด)
    runnerLog.info('finalize: pre-concat', {
      base: state.base, fmt, tempo,
      totalChunks: total,
      cachedAtStart: state.cachedAtStart || 0,
      fetchedThisRun: state.fetchedThisRun || 0,
      remainingChunks: state.chunkPaths.length,
      outputPath: state.outputPath,
    });
    let result = { ok: false, error: 'unknown' };
    try {
      result = await ffmpegConcat(state.chunkPaths, listPath, state.outputPath, fmt, tempo, { tag: state.tag, signal: this._abort.signal });
    } catch (err) {
      result = { ok: false, error: err && err.message };
    }
    // ลบ list.txt ที่ ffmpeg ใช้ ไม่ต้องค้างเป็นไฟล์ tmp ใน cache
    try { fs.unlinkSync(listPath); } catch { /* noop */ }
    if (!result.ok && this.cancelled) return; // กดหยุดกลางการรวม: ท่อนครบอยู่แล้ว รอบหน้ารวมต่อได้เลย
    if (!result.ok) {
      this.stats.filesFailed += 1;
      this.log('error', `ffmpeg ${state.base}: ${result.error}`);
      // ส่ง details เพิ่มไป UI (Error Inbox) เพื่อให้ user copy report ได้พร้อม
      // path/argv/listPreview/stderr — UI โชว์เป็น collapsible block
      this.prog(state.base, 'FFMPEG_FAIL', total, total, result.error, result.details);
      // ไม่ลบ chunk — เก็บไว้เผื่อ user รัน retry หรือเปิดใหม่ → resume ได้
      return;
    }
    // ลบ chunks หลัง concat สำเร็จ → กัน cache aliasing เวลา user รันใหม่
    // ด้วยชื่อไฟล์เดิมแต่เนื้อหาใหม่ (เคย user เจอ "เสียงเรื่องเก่ายังอยู่")
    // ไม่กระทบ resume เพราะไฟล์ที่ DONE แล้วไม่ต้อง resume — output มีเต็มแล้ว
    this._cleanupWorkdir(state);
    this.stats.filesDone += 1;
    this.prog(state.base, 'DONE', total, total);
  }

  // ลบ chunk workdir ของไฟล์ที่จบแล้ว — เรียกเฉพาะ path ที่ output สำเร็จ
  // (DONE จาก _finalizeFile / DONE จาก maybeFinalize precheck / DONE จาก watchdog)
  // path ที่ FAIL / cancel ไม่เรียก → keep chunks ไว้ resume ตอนรันใหม่
  _cleanupWorkdir(state) {
    if (!state || !state.workdir) return;
    releaseWorkdir(state.workdir);
    this._workdirs.delete(state.workdir);
    removeTree(state.workdir); // อีกงานใช้โฟลเดอร์เดียวกันอยู่ = ไม่ลบ งานนั้นลบเองตอนจบ
    try { fs.rmdirSync(path.dirname(state.workdir)); } catch { /* ยังมีชุดอื่นของชื่อนี้อยู่ */ }
  }

  async _fetchWithRetry(text, outPath, fetchFn, retries) {
    let lastErr;
    // per-attempt wall-clock timeout — กัน fetchFn hang ตลอด (WebSocket connect-hang,
    // HTTP socket ค้าง, server ไม่ส่ง response) → ทำให้ chunk ไม่ resolve/reject เลย
    // → state.remaining ไม่ลด → maybeFinalize ไม่ trigger → UI ค้างที่ WORK ถึง 7+ นาที
    // (user เคยเจอ: 35/41 ค้าง 457s ทั้งที่ไฟล์ output มีแล้ว)
    // timeout = race กับ fetchFn — ถ้าเกิน → throw → catch → retry/fail ตามปกติ
    const attemptTimeoutMs = Number(this.options.fetchAttemptTimeoutMs) || 60000;
    for (let i = 0; i < retries; i += 1) {
      if (this.cancelled) throw new CancelledError();
      try {
        await this._withTimeout(
          fetchFn(text, outPath),
          attemptTimeoutMs,
          `fetch timeout ${attemptTimeoutMs}ms`,
        );
        if (isUsableChunk(outPath)) return;
        try { fs.unlinkSync(outPath); } catch { /* ไม่มีไฟล์ */ }
        throw new Error('empty audio');
      } catch (err) {
        if (this.cancelled) throw err;
        lastErr = err;
        if (process.env.INKTTS_DEBUG_FETCH) {
          this.log('warn', `fetch attempt ${i + 1} failed: ${err && err.message}`);
        }
      }
      if (i < retries - 1) {
        // cancellable: cancel() ปลุก sleep → throw 'cancelled' → catch ออกจาก loop
        await this._sleep(2 ** i * 1000);
      }
    }
    throw lastErr;
  }

  // race promise vs timeout vs กดหยุด — ถ้า timeout ก่อน, reject พร้อม message · กดหยุด = เลิกรอทันที
  // ไม่ abort fetchFn ใต้ระดับ (WS อาจค้างต่อใน background) — แต่ controlflow ของ
  // runner หลุดออกมาได้ → state.remaining เดินต่อ → finalize → DONE/FAIL
  _withTimeout(p, ms, label) {
    return new Promise((resolve, reject) => {
      const end = (fn, v) => {
        clearTimeout(timer);
        this._sleepWakers.delete(waker);
        fn(v);
      };
      const waker = () => end(reject, new CancelledError());
      const timer = setTimeout(() => end(reject, new Error(label)), ms);
      this._sleepWakers.add(waker);
      Promise.resolve(p).then((v) => end(resolve, v), (e) => end(reject, e));
    });
  }

  async _synthOneFile(state, fetchFn, filePerFileSemMax, totalLimiter) {
    if (this.cancelled) return;
    // Mark this file as "actually starting now" — UI will reset timer here
    this.start(state.base);
    // flip PENDING → WORK now that slot is acquired
    const total = state.chunks.length;
    this.prog(state.base, 'WORK', 0, total);
    const fileSem = new Semaphore(filePerFileSemMax);
    this._activeLimiters.add(fileSem);
    const failedChunks = [];
    // เก็บ error message อันล่าสุดที่ chunk fetch fail — ใช้แสดงตอน status=FAIL
    // (มีหลาย chunks fail → ใช้อันล่าสุดเป็นตัวอย่าง — มักจะเป็นปัญหาเดียวกัน เช่น network)
    let lastFetchError = null;

    // Watchdog: poll output file ทุก 5 วินาที — ถ้า file โผล่และ valid → force DONE
    // ครอบ scenario:
    //   1. ffmpeg concat ของ run ก่อนเคยเสร็จ → file มี → chunks ค้าง = ไม่ต้องค้าง
    //   2. emit DONE หลุดทาง IPC race → file มี แต่ UI ไม่รู้ → safety net catch ได้
    //   3. instance อื่นทำเสร็จก่อน (user รัน 2 windows) → instance ปัจจุบัน fast-forward DONE
    const finishFromExistingOutput = (from) => {
      const found = outputState(state.outputPath, state.tag);
      if (!found) return false;
      state.finalized = true;
      runnerLog.info(`${from}: output file exists`, { base: state.base, found, path: state.outputPath });
      if (found === 'other') {
        state.failed = true;
        this._failOtherText(state.base, total - state.remaining, total);
        return true;
      }
      this.stats.filesDone += 1;
      this._cleanupWorkdir(state);
      this.prog(state.base, 'DONE', total, total);
      return true;
    };
    const watchdogIntervalMs = Number(this.options.outputWatchdogMs) || 5000;
    const watchdog = setInterval(() => {
      if (state.finalized || this.cancelled) {
        clearInterval(watchdog);
        this._activeWatchdogs.delete(watchdog);
        return;
      }
      if (finishFromExistingOutput('watchdog')) {
        clearInterval(watchdog);
        this._activeWatchdogs.delete(watchdog);
      }
    }, watchdogIntervalMs);
    this._activeWatchdogs.add(watchdog);

    const maybeFinalize = async () => {
      if (state.remaining !== 0 || this.cancelled) return;
      // กัน double-finalize: 2 chunk fail พร้อมกัน → 2 path มาถึง remaining=0 ทั้งคู่
      // (ไม่น่าเกิดเพราะ JS single-threaded แต่กันไว้)
      if (state.finalized) return;
      // Pre-check: ถ้า output มีอยู่แล้ว (ffmpeg ของ run ก่อนทำสำเร็จไว้)
      // → ข้าม concat ทันที — ประหยัด CPU + กัน race ที่ rename ทับไฟล์เดียวกัน
      if (finishFromExistingOutput('maybeFinalize')) return;
      state.finalized = true;
      // ขาดแม้ท่อนเดียว = ยังไม่เสร็จ (เดิมยอมให้หายได้ 15% แล้วบอกว่าเสร็จ คนฟังเจอประโยคหายเอง)
      if (failedChunks.length) {
        state.failed = true;
        this.stats.filesFailed += 1;
        const line = state.chunks[Math.min(...failedChunks)].replace(/\s+/g, ' ');
        const msg = `ทำเสียงไม่ได้ ${failedChunks.length} จาก ${total} ท่อน เริ่มที่ "${line.length > 60 ? `${line.slice(0, 60)}…` : line}"` + (lastFetchError ? ` (${lastFetchError})` : '');
        this.prog(state.base, 'FAIL', total - failedChunks.length, total, msg);
        // ไม่ลบ chunk ที่สำเร็จไปแล้ว — เผื่อ user รัน retry หรือเปิดใหม่ → resume ได้
        return;
      }
      await this._finalizeFile(state);
    };

    const fetchOne = async (idx) => {
      // bail out ถ้า finalize ไปแล้ว — ไม่ emit prog (จะทับ DONE/FAIL)
      // เคส: 5/6 fetch fail → maybeFinalize → concat → DONE → chunk ตัวที่ 6 resolve มาทีหลัง
      // → ถ้าไม่ check ตรงนี้ จะ emit WORK ทับ DONE → UI ติดที่ WORK ตลอด
      if (state.finalized || this.cancelled) return;
      const chunkPath = state.chunkPaths[idx];
      if (!isUsableChunk(chunkPath)) {
        let ok = false;
        try {
          await fileSem.run(() => totalLimiter.run(() => this._fetchWithRetry(state.chunks[idx], chunkPath, fetchFn, this.options.retries || 6)));
          ok = true;
          if (this.serviceKey !== 'rv') noteVoiceResult(true);
          state.fetchedThisRun = (state.fetchedThisRun || 0) + 1;
        } catch (err) {
          if (this.cancelled) return; // กดหยุด: ไม่ใช่ความล้มเหลว ท่อนที่ได้แล้วเก็บไว้ทำต่อ
          lastFetchError = err && err.message;
          if (this.serviceKey !== 'rv') noteVoiceResult(false);
          if (state.finalized) return; // กัน emit หลัง finalize
          failedChunks.push(idx);
          state.remaining -= 1;
          const done = total - state.remaining;
          this.prog(state.base, 'WORK', done, total);
          totalLimiter.reportOutcome(false);
          await maybeFinalize();
          return;
        }
        totalLimiter.reportOutcome(ok);
      }
      if (state.finalized) return; // กัน emit หลัง finalize (เคส cache hit ตามมาทีหลัง)
      this.stats.chunksDone += 1;
      state.remaining -= 1;
      const done = total - state.remaining;
      if (state.remaining === 0) await maybeFinalize();
      else this.prog(state.base, 'WORK', done, total);
    };

    try {
      await Promise.all(state.chunks.map((_, i) => fetchOne(i)));
    } finally {
      this._activeLimiters.delete(fileSem);
      clearInterval(watchdog);
      this._activeWatchdogs.delete(watchdog);
    }
  }

  async run() {
    if (!ENGINES[this.serviceKey]) throw new Error(`unknown service: ${this.serviceKey}`);
    const names = new Set();
    for (const f of this.files) {
      const name = path.basename(f, path.extname(f)).toLowerCase();
      if (names.has(name)) throw new UserFixError(`มีไฟล์ชื่อซ้ำกัน: ${path.basename(f)} ไฟล์เสียงจะทับกัน แยกทำทีละชุดคนละโฟลเดอร์ผลลัพธ์`);
      names.add(name);
    }
    // อ่านค่าเสียงจาก INKOS ครั้งเดียวตอนเริ่มงาน ไม่เปลี่ยนกลางเรื่อง · ช่องที่ปิดอยู่ = ใช้ช่องสำรองที่เปิดและเสียงเดียวกัน
    const voiceConfig = this.options.voiceConfig || getVoiceConfig();
    const requested = this.serviceKey;
    const resolved = resolveJobChannel({ requestedChannel: requested, voice: this.options.voice, config: voiceConfig });
    if (!resolved.ok) throw new Error(resolved.error);
    if (resolved.switched) {
      this.serviceKey = resolved.channel;
      this.options = optionsForChannel(this.options, requested, resolved.channel, resolved.voice);
      this.log('warn', resolved.message);
      runnerLog.warn('channel switched', { from: requested, to: resolved.channel });
    }
    const channelConfig = voiceConfig.channels[this.serviceKey] || null;
    const eng = ENGINES[this.serviceKey];
    const splitFn = buildSplitter(this.serviceKey, this.options, channelConfig);
    const fetchFn = buildFetchFn(this.serviceKey, this.options, channelConfig, this._abort.signal);

    const batchSize = safeInt(this.options.batchSize, eng.DEFAULT_BATCH_SIZE);
    const connsPerFile = safeInt(this.options.connectionsPerFile, eng.DEFAULT_CONNECTIONS_PER_FILE);
    const totalConn = batchSize * connsPerFile;

    fs.mkdirSync(this.options.outputDir, { recursive: true });

    this.log('info', `[plan] service=${this.serviceKey} batch=${batchSize} conn/file=${connsPerFile} total=${totalConn}`);

    // failThreshold=2 → shrink เร็วขึ้นเมื่อโดน throttle
    // recoverThreshold=15 → ค่อย ๆ คืนเพดานช้า ๆ ป้องกัน oscillate
    const totalLimiter = new AdaptiveLimiter({
      initial: totalConn,
      failThreshold: 2,
      recoverThreshold: 15,
      label: 'total',
      onLimit: (info) => this.emit('limit', info),
    });
    const fileSlot = new Semaphore(batchSize);
    this._activeLimiters.add(totalLimiter);
    this._activeLimiters.add(fileSlot);

    try {
      const fileStates = [];
      for (const f of this.files) {
        if (this.cancelled) break;
        const s = await this._prepareFile(f, splitFn);
        if (s) fileStates.push(s);
      }
      await Promise.all(fileStates.map((state) => fileSlot
        .run(() => this._synthOneFile(state, fetchFn, connsPerFile, totalLimiter))
        .catch((err) => { if (!this.cancelled) throw err; }))); // กดหยุดตอนยังรอคิว = จบปกติ ไม่ใช่ error
    } finally {
      for (const dir of this._workdirs) releaseWorkdir(dir);
      for (const key of this._outputs) activeOutputs.delete(key);
      this._activeLimiters.delete(totalLimiter);
      this._activeLimiters.delete(fileSlot);
      // ไม่ sweep chunks ทิ้ง — เก็บไว้เป็น cache เพื่อ resume เมื่อรันซ้ำ
      // ลบเมื่อ user สั่งเองผ่านปุ่ม Clear Cache ใน Settings
    }

    const elapsed = (Date.now() - this.startTime) / 1000;
    this.emit('done', { stats: this.stats, elapsedSec: elapsed, cancelled: this.cancelled });
    return this.stats;
  }
}

module.exports = { TTSJob, ENGINES, buildSplitter, optionsForChannel };
