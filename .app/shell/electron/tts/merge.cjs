// รวมไฟล์เสียงเป็นกลุ่มย่อย
//
// หลักการ: ช่วง "ตั้งแต่ตอน ถึงตอน" เลือกไฟล์ตามเลขตอนในชื่อไฟล์ต้นทาง
//   · คำในชื่อไฟล์เป็นอะไรก็ได้ ไม่ต้องตรงกับชื่อผลลัพธ์ (outPrefix ใช้ตั้งชื่อผลลัพธ์อย่างเดียว)
//   · ชื่อไฟล์ไม่มีเลขตอน = นับตามลำดับชื่อ (ไฟล์ที่ 1, 2, 3 …)
//   · ชื่อผลลัพธ์ต้องตรงกับเสียงข้างในเสมอ ไม่มีตอนที่ขอ = หยุดแล้วบอก ห้ามหยิบไฟล์อื่นมาแทน

const fs = require('node:fs');
const path = require('node:path');
const { ffmpegConcat, ffmpegConcatCopy, brokenSources, canCopyConcat, EXPORT_KBPS } = require('./ffmpeg.cjs');
// natural sort — "ตอน 2" ต้องมาก่อน "ตอน 10" (string sort ปกติจะได้ 10 ก่อน 2)
const { compareNatural } = require('../helpers/naturalSort.cjs');

// คืน list ชื่อไฟล์ที่นามสกุลตรง เรียงแบบ natural sort
function listAudioFiles(srcDir, ext) {
  const suffix = `.${String(ext || 'm4a').toLowerCase()}`;
  let names;
  try {
    names = fs.readdirSync(srcDir);
  } catch {
    return [];
  }
  return names
    .filter((f) => f.toLowerCase().endsWith(suffix))
    // ข้าม macOS AppleDouble metadata files (._*) ที่ Finder สร้างบน exFAT/FAT32
    // ไฟล์พวกนี้ไม่มี audio data จริง ffmpeg จะฟ้อง "moov atom not found"
    .filter((f) => !f.startsWith('._'))
    .sort(compareNatural);
}

// ให้เลขตอนกับทุกไฟล์ (files เรียงแบบ natural sort มาแล้ว)
//   ชื่อหนึ่งมีเลขได้หลายชุด เช่น "เรื่อง2 ตอน 601 ภาค 3" → ใช้ชุดที่ไม่ซ้ำกันมากที่สุดทั้งโฟลเดอร์
//   ไฟล์ช่วง "1009-1011" ครอบหลายตอน (from < to)
//   เลขซ้ำกันเยอะ (เช่น "ภาค 1 ตอน 1", "ภาค 2 ตอน 1") หรือไม่มีเลข → numbered=false นับตามลำดับไฟล์
function readChapters(files) {
  const rows = files.map((name) => {
    const stem = name.replace(/\.[^.]+$/, '');
    return { name, stem, nums: [...stem.matchAll(/\d+/g)] };
  });
  let column = -1;
  let distinct = 0;
  const columns = rows.reduce((n, r) => Math.max(n, r.nums.length), 0);
  for (let c = 0; c < columns; c += 1) {
    const seen = new Set(rows.filter((r) => r.nums[c]).map((r) => Number(r.nums[c][0]))).size;
    if (seen > distinct) { column = c; distinct = seen; }
  }
  const byOrder = { numbered: false, repeated: column >= 0, unnumbered: [], items: files.map((name, i) => ({ name, from: i + 1, to: i + 1, prefix: '', digits: 0 })) };
  if (column < 0) return byOrder;
  const items = [];
  const unnumbered = [];
  for (const { name, stem, nums } of rows) {
    const m = nums[column];
    if (!m) { unnumbered.push(name); continue; }
    const from = Number(m[0]);
    const next = nums[column + 1];
    // เลขในชื่อตอนไม่ใช่ช่วง: เกิน 5000 ตอน ("12-1000000 เหรียญ") หรือหลักน้อยกว่าเลขตอน ("001-3 วัน")
    const gap = next && stem.slice(m.index + m[0].length, next.index) === '-' ? Number(next[0]) - from : 0;
    const titled = next && stem.slice(next.index + next[0].length).trim() && next[0].length < m[0].length;
    const isRange = gap > 0 && gap < 5000 && !titled;
    items.push({ name, from, to: isRange ? Number(next[0]) : from, prefix: stem.slice(0, m.index), digits: m[0].length });
  }
  // ไฟล์รวมเก่าไม่นับ: มีเลขซ้ำกับไฟล์รายตอนเสมอ ปนเกิน 10% แล้วเคยทำให้ไปนับตามลำดับไฟล์ ได้ผิดตอน
  const single = items.filter((it) => !isLeftover(it, items));
  if (new Set(single.map((it) => it.from)).size < (single.length + unnumbered.length) * 0.9) return byOrder;
  return { numbered: true, repeated: false, unnumbered, items };
}

// ไฟล์รวมเก่า (001-719) ที่ปนอยู่กับไฟล์ที่สั้นกว่าในช่วงเดียวกัน
const span = (it) => it.to - it.from;
const isLeftover = (it, items) => span(it) > 0 && items.some((o) => span(o) < span(it) && o.from <= it.to && o.to >= it.from);

const firstChapter = (items) => items.reduce((n, it) => Math.min(n, it.from), Infinity);
const lastChapter = (items) => items.reduce((n, it) => Math.max(n, it.to), 0);
const shortList = (list) => (list.length > 5 ? `${list.slice(0, 5).join(', ')} และอีก ${list.length - 5}` : list.join(', '));

// เลือกไฟล์ของตอน start..end แล้วแบ่งกลุ่มตามเลขตอน — ไม่แตะดิสก์ (มีเทสต์)
//   คืน { groups: [{ from, to, files }], warnings } · ไม่มีตอนที่ขอเลย = throw
function planGroups({ files, start, end, group }) {
  const { numbered, repeated, unnumbered, items: read } = readChapters(files);
  let items = read;
  let last = end >= start ? end : lastChapter(items); // แก้ตอนเริ่มแล้วลืมแก้ตอนจบ = รวมถึงตอนสุดท้าย
  const inRange = (it) => it.to >= start && it.from <= last;
  const warnings = [];

  if (!items.some(inRange)) {
    // เลขในชื่อเป็นคนละชุดกับที่ขอ แต่จำนวนไฟล์พอดีกับช่วง (ไฟล์ 1-200 ขอเป็นตอน 401-600) = ใช้ทุกไฟล์ตามลำดับ
    if (end - start + 1 !== files.length) {
      const has = `${firstChapter(items)}-${lastChapter(items)}`;
      throw new Error(numbered
        ? `ไม่มีไฟล์ตอน ${start}-${last} ในโฟลเดอร์นี้ มีแค่ตอน ${has}`
        : `ชื่อไฟล์ไม่มีเลขตอน จึงนับตามลำดับไฟล์ได้แค่ ${has} แต่ขอ ${start}-${last}`);
    }
    items = files.map((name, i) => ({ name, from: start + i, to: start + i }));
    warnings.push(`เลขในชื่อไฟล์ไม่ใช่ตอน ${start}-${end} แต่จำนวนไฟล์เท่ากันพอดี จึงนับ ${files[0]} เป็นตอน ${start} แล้วไล่ตามลำดับ`);
  } else if (unnumbered.length) {
    warnings.push(`ไม่ได้รวม ${unnumbered.length} ไฟล์ที่ชื่อไม่มีเลขตอน: ${shortList(unnumbered)}`);
  } else if (repeated) {
    const first = items.find(inRange);
    warnings.push(`เลขตอนในชื่อไฟล์ซ้ำกันหลายไฟล์ จึงนับตามลำดับไฟล์: ตอน ${first.from} คือ ${first.name}`);
  }
  last = Math.min(last, lastChapter(items));

  // ไฟล์รวมเก่า (001-719) ที่ค้างอยู่กับไฟล์รายตอน = ไม่ใช้เลย ต่อให้ตอนที่ขอขาดอยู่
  // ถ้าใช้เติมตอนที่ขาด เสียงทั้ง 719 ตอนจะเข้าไปอยู่ในไฟล์ 601-663
  const wanted = items.filter(inRange);
  const leftovers = new Set(wanted.filter((it) => isLeftover(it, items)));
  if (leftovers.size) warnings.push(`ไม่ได้รวมไฟล์รวมเก่าที่ปนอยู่กับไฟล์รายตอน: ${shortList([...leftovers].map((it) => it.name))}`);

  const owner = new Map(); // ตอน → ไฟล์ของตอนนั้น
  for (const it of wanted) {
    if (leftovers.has(it)) continue;
    for (let n = Math.max(it.from, start); n <= Math.min(it.to, last); n += 1) {
      if (owner.has(n)) owner.get(n).push(it);
      else owner.set(n, [it]);
    }
  }

  const groups = [];
  const used = new Set();
  for (const n of [...owner.keys()].sort((x, y) => x - y)) {
    const from = start + Math.floor((n - start) / group) * group;
    let g = groups[groups.length - 1];
    if (!g || g.from !== from) {
      g = { from, to: Math.min(from + group - 1, last), files: [], chapters: new Set() };
      groups.push(g);
    }
    g.chapters.add(n);
    const own = owner.get(n);
    if (own.length > 1) warnings.push(`ตอน ${n} มี ${own.length} ไฟล์ รวมทั้งหมด: ${shortList(own.map((it) => it.name))}`);
    for (const it of own) {
      if (used.has(it)) continue; // ไฟล์ช่วงคร่อมสองกลุ่ม อยู่กลุ่มแรกกลุ่มเดียว เสียงไม่ซ้ำ
      used.add(it);
      g.files.push(it.name);
      if (it.from < g.from || it.to > g.to) warnings.push(`${it.name} มีตอน ${it.from}-${it.to} จึงอยู่ในไฟล์ ${g.from}-${g.to} ทั้งไฟล์`);
    }
  }
  for (const g of groups) {
    const missing = [];
    for (let n = g.from; n <= g.to; n += 1) if (!g.chapters.has(n)) missing.push(n);
    if (missing.length) warnings.push(`ไฟล์ ${g.from}-${g.to} ขาด ${missing.length} ตอนที่ไม่มีไฟล์เสียง: ${shortList(missing)}`);
  }
  return { groups: groups.filter((g) => g.files.length).map(({ from, to, files: names }) => ({ from, to, files: names })), warnings };
}

// อ่านโฟลเดอร์แล้วเสนอค่าเริ่มต้นให้ UI ผู้ใช้แก้ได้ทุกค่า
//   start, end = ตอนแรก ตอนสุดท้ายที่มีไฟล์ · prefix = ข้อความหน้าเลขตอน · pad = จำนวนหลักของเลขตอนแรก
//   numbered=false = ชื่อไฟล์ไม่มีเลขตอน เลขคือลำดับไฟล์
function detectAudioFiles(srcDir, ext = 'm4a') {
  const files = listAudioFiles(srcDir, ext);
  if (!files.length) return null;
  const { items, numbered } = readChapters(files);
  const start = firstChapter(items);
  const first = items.find((it) => it.from === start && it.to === start) || items.find((it) => it.from === start);
  return { count: files.length, start, end: lastChapter(items), prefix: first.prefix, pad: first.digits, numbered };
}

async function mergeGroups({ srcDir, dstDir, outPrefix, prefix, start, end, group, ext = 'm4a', pad = 0, onLog }) {
  const log = onLog || (() => {});
  fs.mkdirSync(dstDir, { recursive: true });

  // outPrefix = คำนำหน้าไฟล์ผลลัพธ์ (รับ `prefix` เป็น fallback เพื่อ backward-compat)
  const namePrefix = outPrefix != null ? outPrefix : (prefix != null ? prefix : '');
  if (!Number.isFinite(group) || group < 1) group = 10;
  start = Math.max(0, Math.floor(Number(start) || 0)); // ตอน 0 = บทนำ
  end = Math.floor(Number(end) || 0);
  // pad = จำนวนหลักของเลขตอนในชื่อไฟล์ (เติมศูนย์ซ้าย)
  //   pad <= 0 → ไม่เติมศูนย์ (เลขดิบ เช่น 1-100)
  //   pad >= 1 → เติมให้ครบ N หลัก (เช่น pad=4 → 0001-0100)
  pad = Math.floor(Number(pad) || 0);

  const files = listAudioFiles(srcDir, ext);
  if (!files.length) {
    log('info', `ไม่พบไฟล์ .${ext} ในโฟลเดอร์`);
    log('info', 'merged 0 groups, 0 failed');
    return { totalGroups: 0, failed: 0, warnings: [] };
  }

  const { groups, warnings } = planGroups({ files, start, end, group });
  const total = groups.reduce((n, g) => n + g.files.length, 0);

  // เลขตอนในชื่อไฟล์ผลลัพธ์: pad>0 → เติมศูนย์ให้ครบ N หลัก · pad<=0 → ไม่เติม (เลขดิบ)
  const padNum = pad > 0 ? (n) => String(n).padStart(pad, '0') : (n) => String(n);
  log('info', `พบ ${files.length} ไฟล์ — จะรวม ${total} ไฟล์ กลุ่มละ ${group} ตอน, เลขตอน ${pad > 0 ? pad + ' หลัก' : 'ไม่เติมศูนย์'}`);

  for (const w of warnings) log('warn', w);

  let totalGroups = 0;
  let failed = 0;
  for (const { from: n1, to: n2, files: chunk } of groups) {
    const outName = `${namePrefix}${padNum(n1)}-${padNum(n2)}.${ext}`;
    const outPath = path.join(dstDir, outName);
    const listPath = path.join(dstDir, `.list-${n1}-${n2}.txt`);
    const groupFiles = chunk.map((name) => path.join(srcDir, name));
    let result = { ok: false, error: 'unknown' };
    let reencoded = false;
    try {
      // ไฟล์ต้นทางเกินมาตรฐานเว็บ (เช่น ไฟล์จาก INKTTS รุ่นเก่า 128k · ไฟล์จากโปรแกรมอื่น) หรือสเปกไม่ตรงกัน
      // = เข้ารหัสใหม่ 56 kbps โมโน 24 kHz · อยู่ในมาตรฐานทุกไฟล์ = ต่อแบบ copy เหมือนเดิม (เร็ว ไม่เสียคุณภาพ) — 13-11-2026
      const plan = await canCopyConcat(groupFiles);
      if (plan.unreadable) {
        result = brokenResult(plan.unreadable);
      } else if (plan.copy) {
        result = await ffmpegConcatCopy(groupFiles, listPath, outPath);
      } else {
        reencoded = true;
        const why = plan.reason === 'mixed-spec' ? 'สเปกไฟล์ไม่ตรงกัน' : 'ไฟล์ต้นทางเกินมาตรฐานเว็บ';
        const p = plan.sample && plan.sample.probe;
        log('info', `${outName}: ${why}${p ? ` (${plan.sample.file} ${p.kbps ?? '?'} kbps, ${p.sampleRate} Hz, ${p.channels === 1 ? 'โมโน' : 'สเตอริโอ'})` : ''} → ย่อเป็น ${EXPORT_KBPS} kbps`);
        result = await ffmpegConcat(groupFiles, listPath, outPath, ext, 1.0, { reencode: true });
      }
      if (!result.ok && result.details?.reason === 'input-unreadable') {
        const names = await brokenSources(groupFiles);
        if (names.length) result = brokenResult(names);
      }
    } catch (err) {
      result = { ok: false, error: err && err.message };
    } finally {
      try { fs.unlinkSync(listPath); } catch { /* noop */ }
    }
    if (result.ok) {
      log('ok', `${outName} (${chunk.length} ไฟล์ ตั้งแต่ ${chunk[0]} ถึง ${chunk[chunk.length - 1]}${reencoded ? `, ย่อเป็น ${EXPORT_KBPS} kbps` : ''})`);
      totalGroups += 1;
    } else {
      log('error', `${outName} รวมไม่สำเร็จ: ${result.error}`);
      failed += 1;
    }
  }
  log('info', `merged ${totalGroups} groups, ${failed} failed`);
  return { totalGroups, failed, warnings };
}

function brokenResult(names) {
  return { ok: false, error: `ไฟล์เสียงเสียหรือขาดกลางไฟล์: ${shortList(names)} ทำตอนนี้ใหม่แล้วรวมอีกครั้ง` };
}

module.exports = { mergeGroups, detectAudioFiles, planGroups };
