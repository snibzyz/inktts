const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { getFfmpegPath, getFfmpegPathDiagnostic } = require('../helpers/paths.cjs');
const { createLogger } = require('../helpers/logger.cjs');

const log = createLogger('ffmpeg');

/**
 * มาตรฐานไฟล์เสียงของ INKREALM (13-11-2026 · Pete "แก้ inktts + release ได้เลย"):
 * โมโน 24 kHz 56 kbps — เท่ากับตัวแปลงเสียงของเว็บ (INKREALM scripts/audio-transcode/lib/encodeProfile.mjs)
 * และไม่เกินเพดานที่เว็บรับโดยไม่ต้องแปลงซ้ำ (≤ 64 kbps · ≤ 32 kHz · โมโน)
 * เดิม 128 kbps → ไฟล์ใหญ่ 2 เท่า + เว็บต้องแปลงใหม่ทุกไฟล์ (prod 7 วัน แปลง 101,501 ไฟล์ · 802 → 517 GiB)
 * เสียง TTS ต้นทาง Edge 24 kHz 48 kbps · Bing 16 kHz 32 kbps — 56 kbps ไม่ทำให้เสียงแย่ลง
 */
const EXPORT_KBPS = 56;
const EXPORT_SAMPLE_RATE = 24000;
function encodeArgs(fmt) {
  const common = ['-ac', '1', '-ar', String(EXPORT_SAMPLE_RATE), '-b:a', `${EXPORT_KBPS}k`];
  return fmt === 'm4a' ? ['-c:a', 'aac', ...common] : ['-c:a', 'libmp3lame', ...common];
}

// เพดานที่เว็บรับโดยไม่แปลงซ้ำ (INKREALM src/lib/audio/m4aAudioProfile.ts UPLOAD_AUDIO_MAX_KBPS 64 · MAX_SAMPLE_RATE 32 kHz · โมโน)
// เว็บวัดบิตเรตจาก "ขนาดไฟล์ × 8 ÷ ความยาว" → ใช้บรรทัด "bitrate:" ของ ffmpeg (คิดแบบเดียวกัน) ก่อน · ไม่มีค่อยใช้ของสตรีม
const WEB_MAX_KBPS = 64;
const WEB_MAX_SAMPLE_RATE = 32000;

/** อ่านสเปกเสียงจากข้อความ `ffmpeg -i <ไฟล์>` (stderr) — อ่านไม่ออก = null ในช่องนั้น */
function parseAudioProbe(stderr) {
  const text = String(stderr || '');
  const stream = /Stream #\d+:\d+[^:]*: Audio: ([^\s,(]+)[^,]*, (\d+) Hz, ([^,]+),[^,\n]*(?:, (\d+) kb\/s)?/.exec(text);
  const overall = /Duration: [^,]+, start: [^,]+, bitrate: (\d+) kb\/s/.exec(text) || /bitrate: (\d+) kb\/s/.exec(text);
  if (!stream) return null;
  const layout = stream[3].trim();
  const channels = layout === 'mono' ? 1 : layout === 'stereo' ? 2 : Number((/^(\d+) channels?/.exec(layout) || [])[1]) || 2;
  const kbps = overall ? Number(overall[1]) : stream[4] ? Number(stream[4]) : null;
  return { codec: stream[1], sampleRate: Number(stream[2]), channels, kbps };
}

/** ไฟล์นี้เว็บรับได้เลยไหม (ไม่ต้องแปลงซ้ำบนเซิร์ฟเวอร์) */
function withinWebStandard(p) {
  return !!p && p.kbps != null && p.kbps <= WEB_MAX_KBPS && p.sampleRate <= WEB_MAX_SAMPLE_RATE && p.channels === 1;
}

async function probeAudio(file) {
  const ffmpeg = getFfmpegPath();
  if (!ffmpeg) return null;
  const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostdin', '-i', file]);
  return parseAudioProbe(stderr);
}

/**
 * ต่อไฟล์ชุดนี้แบบ -c copy ได้ไหม: ทุกไฟล์อยู่ในมาตรฐานเว็บ + สเปกเดียวกัน (codec · sample rate · ช่อง)
 * ไม่งั้นต้องเข้ารหัสใหม่ — copy จะพาบิตเรตเกินไปทั้งก้อน หรือได้ไฟล์เพี้ยนเมื่อสเปกไม่ตรงกัน
 * อ่านพร้อมกันทีละ 4 ไฟล์ · คืน { copy, reason, sample, unreadable } · unreadable = ชื่อไฟล์ที่เสีย (ห้ามรวม)
 */
async function canCopyConcat(files, concurrency = 4) {
  const probes = new Array(files.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, async () => {
    while (next < files.length) {
      const i = next++;
      probes[i] = await probeAudio(files[i]);
    }
  }));
  const unreadable = files.filter((_, i) => !probes[i]).map((f) => path.basename(f));
  if (unreadable.length) return { copy: false, reason: 'unreadable', unreadable };
  const bad = probes.findIndex((p) => !withinWebStandard(p));
  if (bad !== -1) return { copy: false, reason: 'over-standard', sample: { file: path.basename(files[bad]), probe: probes[bad] } };
  const a = probes[0];
  const mixed = probes.findIndex((p) => p.codec !== a.codec || p.sampleRate !== a.sampleRate || p.channels !== a.channels);
  if (mixed !== -1) return { copy: false, reason: 'mixed-spec', sample: { file: path.basename(files[mixed]), probe: probes[mixed] } };
  return { copy: true, reason: 'within-standard', sample: { probe: a } };
}

function run(cmd, args, signal) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, signal });
    let stderr = '';
    p.stderr.on('data', (c) => { stderr += c.toString(); });
    p.on('close', (code) => resolve({ code, stderr, durationMs: Date.now() - t0, spawnError: null }));
    // ถูกสั่งหยุด = รอ 'close' ก่อน ไฟล์ที่เขียนค้างถึงจะลบได้
    p.on('error', (err) => err.name !== 'AbortError' && resolve({ code: -1, stderr: err.message, durationMs: Date.now() - t0, spawnError: err.code || err.message }));
  });
}

/** ffmpeg เจอไฟล์ต้นทางเสียกลางรายการ = หยุดตรงนั้นแล้วจบด้วย exit 0 เสียงที่เหลือหายทั้งหมด (วัดกับ 6.1.1 ที่มากับแอป) */
const INPUT_LOST_RE = /Impossible to open|Error during demuxing|Error retrieving a packet|partial file/;

/** ไฟล์ไหนในชุดที่อ่านไม่ได้หรือขาดกลางไฟล์ (ใช้หลังรวมไม่สำเร็จ ffmpeg ไม่ได้บอกชื่อเสมอไป) */
async function brokenSources(files) {
  const bad = [];
  for (const f of files) {
    const r = await run(getFfmpegPath(), ['-hide_banner', '-nostdin', '-loglevel', 'error', '-i', f, '-c', 'copy', '-f', 'null', '-']);
    if (ffmpegProblem(r)) bad.push(path.basename(f));
  }
  return bad;
}

/** ผลของ ffmpeg ที่ต้องถือว่าล้ม แม้ exit 0 */
function ffmpegProblem({ code, stderr, spawnError }) {
  const tail = (stderr || '').trim().slice(-400) || 'ไม่มี stderr';
  if (spawnError) return { reason: 'ffmpeg-spawn-failed', error: `ffmpeg spawn ล้มเหลว (${spawnError}): ${tail}` };
  if (code !== 0) return { reason: 'ffmpeg-nonzero-exit', error: `ffmpeg exit ${code}: ${tail}` };
  if (INPUT_LOST_RE.test(stderr || '')) return { reason: 'input-unreadable', error: `มีไฟล์เสียงที่อ่านไม่ได้ เสียงจึงไม่ครบ: ${tail}` };
  return null;
}

/** ทุกไฟล์ที่ขอรวมต้องอยู่ครบ ขาดไฟล์เดียว = ไม่รวม (เดิมข้ามเงียบ ๆ แล้วบอกว่าเสร็จ) */
function missingInput(rejected, total) {
  if (!rejected.length) return null;
  const names = rejected.slice(0, 3).map((r) => path.basename(r.path)).join(', ');
  return {
    ok: false,
    error: `ไฟล์เสียงหายหรือว่าง ${rejected.length} จาก ${total} ไฟล์ (${names}${rejected.length > 3 ? ' …' : ''}) จึงไม่รวมให้`,
    details: { reason: 'input-missing', totalChunks: total, rejectedSample: rejected.slice(0, 10) },
  };
}

// ffmpeg concat demuxer format: file 'path' — single quote เป็น quote เดียวที่รองรับ
// ถ้า path เองมี ' ต้อง escape เป็น '\'' (close-escape-open) → ไม่งั้น syntax error
// rejected = ไฟล์ที่หายไปหรือเล็กเกินไป ผู้เรียกต้องหยุด (missingInput)
function buildConcatLines(chunkPaths) {
  const valid = [];
  const rejected = []; // เก็บไว้ส่งกลับใน diagnostic เผื่อ user ต้องดู
  for (const p of chunkPaths) {
    try {
      const st = fs.statSync(p);
      if (st.size > 1024) valid.push(p);
      else rejected.push({ path: p, reason: `size ${st.size} < 1024` });
    } catch (err) {
      rejected.push({ path: p, reason: err && err.code ? err.code : (err && err.message) });
    }
  }
  const escape = (p) => path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
  return { lines: valid.map((p) => `file '${escape(p)}'`).join('\n'), validCount: valid.length, valid, rejected };
}

// Atomic output: ให้ ffmpeg เขียนไป tmp ก่อน → rename เป็น outputPath
// → ถ้าไฟดับ/kill ระหว่าง concat: tmp เหลือเป็นเศษ (next run ไม่อ่าน)
// → outputPath สมบูรณ์เสมอ — resume เช็คขนาดได้ปกติ ไม่มีเคสไฟล์ครึ่ง ๆ
// ต้องรักษานามสกุลเดิมไว้เพื่อให้ ffmpeg เดา muxer ได้ (m4a/mp3 ใช้คนละ muxer)
function makeOutTmp(outputPath) {
  const dir = path.dirname(outputPath);
  const ext = path.extname(outputPath); // .m4a / .mp3 (รวมจุดด้วย)
  const stem = path.basename(outputPath, ext);
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  return path.join(dir, `${stem}.partial-${token}${ext}`);
}

// short preview ของ list.txt: บรรทัดแรก 5 + บรรทัดสุดท้าย 5 + total — กัน log บวมเมื่อ 1000 chunks
function previewLines(text, head = 5, tail = 5) {
  const all = text.split('\n').filter(Boolean);
  if (all.length <= head + tail) return all;
  return [...all.slice(0, head), `... (${all.length - head - tail} more) ...`, ...all.slice(-tail)];
}

// คืน { ok, error, details? } — error เป็น string สั้น ๆ บอกเหตุที่ fail
// details = { reason, ffmpegPath, argv, listPreview, validChunks, rejectedSample, stderr, exitCode, durationMs, spawnError }
// (ก่อนหน้านี้คืน bool → user เห็นแค่ "รวมเสียงพลาด" ไม่รู้ว่าเพราะอะไร)
// opts.tag = ข้อความกำกับในไฟล์ (helpers/audioTag.cjs)
// opts.signal = AbortSignal หยุดกลางทาง (ลบไฟล์ที่เขียนค้าง คืน ok:false)
// opts.reencode = บังคับเข้ารหัสใหม่ตามมาตรฐาน (merge ใช้เมื่อไฟล์ต้นทางเกินมาตรฐาน/สเปกไม่ตรงกัน)
async function ffmpegConcat(chunkPaths, listPath, outputPath, fmt, tempo = 1.0, opts = {}) {
  const t0 = Date.now();
  const ffmpeg = getFfmpegPath();
  const stem = path.basename(outputPath, path.extname(outputPath));
  if (!ffmpeg) {
    const diag = getFfmpegPathDiagnostic();
    const error = 'ffmpeg binary ไม่พบในแอป (asar.unpacked หาย/antivirus ลบ)';
    log.error('concat: no ffmpeg path resolved', { stem, diagnostic: diag });
    return { ok: false, error, details: { reason: 'ffmpeg-path-null', ffmpegPath: null, diagnostic: diag } };
  }
  let ffmpegStat = null;
  try { ffmpegStat = fs.statSync(ffmpeg); }
  catch (err) {
    const error = `ffmpeg.exe ไม่อยู่ที่ ${ffmpeg}`;
    const diag = getFfmpegPathDiagnostic();
    log.error('concat: ffmpeg path not stat-able', { stem, ffmpeg, statErr: err && err.message, diagnostic: diag });
    return { ok: false, error, details: { reason: 'ffmpeg-stat-failed', ffmpegPath: ffmpeg, statError: err && err.message, diagnostic: diag } };
  }
  if (!ffmpegStat.isFile()) {
    const error = `ffmpeg path ไม่ใช่ไฟล์ปกติ: ${ffmpeg}`;
    log.error('concat: ffmpeg not a regular file', { stem, ffmpeg, mode: ffmpegStat.mode });
    return { ok: false, error, details: { reason: 'ffmpeg-not-file', ffmpegPath: ffmpeg, mode: ffmpegStat.mode } };
  }
  const { lines, validCount, valid, rejected } = buildConcatLines(chunkPaths);
  log.info('concat: prepare', {
    stem, ffmpeg, ffmpegSize: ffmpegStat.size, totalChunks: chunkPaths.length,
    validChunks: validCount, rejectedChunks: rejected.length,
    rejectedSample: rejected.slice(0, 3),
  });
  if (!validCount) {
    const error = 'ไม่มี chunk ที่ใช้ได้ (ทั้งหมดหายหรือเล็กกว่า 1KB)';
    log.error('concat: no valid chunks', { stem, totalChunks: chunkPaths.length, rejectedSample: rejected.slice(0, 10) });
    return { ok: false, error, details: { reason: 'no-valid-chunks', ffmpegPath: ffmpeg, totalChunks: chunkPaths.length, rejectedSample: rejected.slice(0, 10) } };
  }
  const missing = missingInput(rejected, chunkPaths.length);
  if (missing) return missing;
  try {
    fs.writeFileSync(listPath, lines + '\n', 'utf-8');
  } catch (err) {
    const error = `เขียน list.txt ไม่ได้: ${err && err.message}`;
    log.error('concat: write list.txt failed', { stem, listPath, err: err && err.message });
    return { ok: false, error, details: { reason: 'list-write-failed', ffmpegPath: ffmpeg, listPath, writeError: err && err.message } };
  }

  const outTmp = makeOutTmp(outputPath);
  const baseArgs = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listPath];
  const needsAtempo = Math.abs(tempo - 1.0) >= 0.001;
  // mp3 ความเร็วปกติ = ต่อชิ้นแบบ copy (เร็ว ไม่เสียคุณภาพ) — เฉพาะเมื่อชิ้นจากเครื่องเสียงอยู่ในมาตรฐานเว็บ
  // (Edge 48 kbps · Bing 32 kbps ผ่าน · เครื่องเสียงที่ส่งเกินมา = เข้ารหัสใหม่ 56 kbps) · ชิ้นมาจากเครื่องเสียงเดียวกัน อ่านชิ้นแรกพอ
  let copy = fmt === 'mp3' && !needsAtempo && !opts.reencode;
  if (copy) {
    const first = await probeAudio(valid[0]);
    if (!withinWebStandard(first)) {
      copy = false;
      log.info('concat: chunks over web standard — re-encode', { stem, probe: first });
    }
  }
  let args;
  if (copy) {
    args = [...baseArgs, '-c', 'copy', outTmp];
  } else {
    const codec = encodeArgs(fmt);
    // m4a: ย้าย moov atom ไปต้นไฟล์ (faststart) → เล่น/สตรีมได้ทันทีไม่ต้องโหลดจบ
    // (mp3 ไม่มี moov atom — เว้นไว้ ไม่งั้น ffmpeg จะ error "Option movflags not found")
    const faststart = fmt === 'm4a' ? ['-movflags', '+faststart'] : [];
    const atempo = needsAtempo ? ['-filter:a', `atempo=${tempo}`] : [];
    const tag = opts.tag ? ['-metadata', `comment=${opts.tag}`] : [];
    args = [...baseArgs, ...atempo, ...codec, ...faststart, ...tag, outTmp];
  }
  const listPreview = previewLines(lines);
  const { code, stderr, durationMs, spawnError } = await run(ffmpeg, args, opts.signal);
  const problem = ffmpegProblem({ code, stderr, spawnError });
  if (problem) {
    if (process.env.INKTTS_DEBUG_FFMPEG) console.error('[ffmpeg] failed', { code, stderr, args });
    try { fs.unlinkSync(outTmp); } catch { /* noop */ }
    const { error } = problem;
    log.error('concat: ffmpeg failed', {
      stem, ffmpeg, exitCode: code, spawnError, durationMs,
      argv: args, listPreview, stderr: (stderr || '').trim().slice(-1200),
      validChunks: validCount,
    });
    return {
      ok: false,
      error,
      details: {
        reason: problem.reason,
        ffmpegPath: ffmpeg, ffmpegSize: ffmpegStat.size,
        exitCode: code, spawnError, durationMs,
        argv: args, listPreview, validChunks: validCount,
        stderr: (stderr || '').trim(),
      },
    };
  }
  try {
    fs.renameSync(outTmp, outputPath);
  } catch (err) {
    try { fs.unlinkSync(outTmp); } catch { /* noop */ }
    if (process.env.INKTTS_DEBUG_FFMPEG) console.error('[ffmpeg] rename failed', { err: err && err.message });
    const error = `rename output failed: ${err && err.message}`;
    log.error('concat: rename output failed', { stem, outTmp, outputPath, err: err && err.message });
    return { ok: false, error, details: { reason: 'rename-failed', ffmpegPath: ffmpeg, outTmp, outputPath, renameError: err && err.message } };
  }
  let outSize = 0;
  try { outSize = fs.statSync(outputPath).size; } catch { /* noop */ }
  log.info('concat: ok', {
    stem, fmt, validChunks: validCount, outputSize: outSize,
    ffmpegDurationMs: durationMs, totalDurationMs: Date.now() - t0,
  });
  return { ok: true };
}

async function ffmpegConcatCopy(chunkPaths, listPath, outputPath) {
  const t0 = Date.now();
  const ffmpeg = getFfmpegPath();
  const stem = path.basename(outputPath, path.extname(outputPath));
  if (!ffmpeg) {
    const diag = getFfmpegPathDiagnostic();
    log.error('concatCopy: no ffmpeg path resolved', { stem, diagnostic: diag });
    return { ok: false, error: 'ffmpeg binary ไม่พบในแอป', details: { reason: 'ffmpeg-path-null', ffmpegPath: null, diagnostic: diag } };
  }
  let ffmpegStat = null;
  try { ffmpegStat = fs.statSync(ffmpeg); }
  catch (err) {
    log.error('concatCopy: ffmpeg not stat-able', { stem, ffmpeg, err: err && err.message });
    return { ok: false, error: `ffmpeg.exe ไม่อยู่ที่ ${ffmpeg}`, details: { reason: 'ffmpeg-stat-failed', ffmpegPath: ffmpeg, statError: err && err.message } };
  }
  const { lines, validCount, rejected } = buildConcatLines(chunkPaths);
  log.info('concatCopy: prepare', { stem, ffmpeg, totalChunks: chunkPaths.length, validChunks: validCount, rejectedChunks: rejected.length });
  if (!validCount) {
    log.error('concatCopy: no valid chunks', { stem, totalChunks: chunkPaths.length });
    return { ok: false, error: 'ไม่มี chunk ที่ใช้ได้', details: { reason: 'no-valid-chunks', ffmpegPath: ffmpeg, totalChunks: chunkPaths.length, rejectedSample: rejected.slice(0, 10) } };
  }
  const missing = missingInput(rejected, chunkPaths.length);
  if (missing) return missing;
  try {
    fs.writeFileSync(listPath, lines + '\n', 'utf-8');
  } catch (err) {
    log.error('concatCopy: write list.txt failed', { stem, listPath, err: err && err.message });
    return { ok: false, error: `เขียน list.txt ไม่ได้: ${err && err.message}`, details: { reason: 'list-write-failed', ffmpegPath: ffmpeg, listPath, writeError: err && err.message } };
  }
  const outTmp = makeOutTmp(outputPath);
  // m4a/mp4: ย้าย moov atom ไปต้นไฟล์ (faststart) — แม้ใช้ -c copy ก็ remux header ใหม่ได้
  // (mp3 ไม่มี moov atom — เว้นไว้ ไม่งั้น ffmpeg จะ error)
  const outExt = path.extname(outputPath).toLowerCase();
  const isMp4Container = outExt === '.m4a' || outExt === '.mp4' || outExt === '.m4b' || outExt === '.mov';
  const faststart = isMp4Container ? ['-movflags', '+faststart'] : [];
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', ...faststart, outTmp];
  const listPreview = previewLines(lines);
  const { code, stderr, durationMs, spawnError } = await run(ffmpeg, args);
  const problem = ffmpegProblem({ code, stderr, spawnError });
  if (problem) {
    try { fs.unlinkSync(outTmp); } catch { /* noop */ }
    const { error } = problem;
    log.error('concatCopy: ffmpeg failed', { stem, ffmpeg, exitCode: code, spawnError, durationMs, argv: args, listPreview, stderr: (stderr || '').trim().slice(-1200) });
    return {
      ok: false,
      error,
      details: {
        reason: problem.reason,
        ffmpegPath: ffmpeg, ffmpegSize: ffmpegStat.size,
        exitCode: code, spawnError, durationMs,
        argv: args, listPreview, validChunks: validCount, stderr: (stderr || '').trim(),
      },
    };
  }
  try { fs.renameSync(outTmp, outputPath); }
  catch (err) {
    try { fs.unlinkSync(outTmp); } catch { /* noop */ }
    log.error('concatCopy: rename failed', { stem, outTmp, outputPath, err: err && err.message });
    return { ok: false, error: `rename failed: ${err && err.message}`, details: { reason: 'rename-failed', ffmpegPath: ffmpeg, outTmp, outputPath, renameError: err && err.message } };
  }
  let outSize = 0;
  try { outSize = fs.statSync(outputPath).size; } catch { /* noop */ }
  log.info('concatCopy: ok', { stem, validChunks: validCount, outputSize: outSize, ffmpegDurationMs: durationMs, totalDurationMs: Date.now() - t0 });
  return { ok: true };
}

module.exports = {
  brokenSources,
  ffmpegConcat, ffmpegConcatCopy, encodeArgs, EXPORT_KBPS, EXPORT_SAMPLE_RATE,
  parseAudioProbe, withinWebStandard, probeAudio, canCopyConcat, WEB_MAX_KBPS, WEB_MAX_SAMPLE_RATE,
};
