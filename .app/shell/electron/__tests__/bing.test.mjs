/**
 * บริการ Bing (Premwadee ผ่าน Bing Translator) — session parsing + การจัดประเภท error + ลองใหม่ในตัว
 * วัดจริง 30-09-2026: ช่วง Edge Premwadee ช้า Bing ตอบ ~2 วิ/ประโยค · HTTP 500 สุ่มตอนยิงหนัก (ลองใหม่ผ่าน)
 */
import { afterAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createBingClient, parseSessionPage, toSsmlText, toProsodyRate, minBytesFor, UA } = require('../tts/bingTts.cjs');
const bing = require('../tts/bing.cjs');
const { ENGINES } = require('../tts/runner.cjs');

describe('bingTts — session จากหน้า translator', () => {
  it('User-Agent ไม่ใช่ Edge (14-12-2026 Bing ตอบ 403 ทุกคำขอเมื่อมี Edg/)', () => {
    expect(UA).toMatch(/Chrome\//);
    expect(UA).not.toMatch(/Edg\//);
  });

  it('แกะ IG / IID / key / token / อายุ', () => {
    const html = '<div data-iid="translator.5023"></div><script>_G={IG:"ABC123",x:1};var params_AbusePreventionHelper = [1759200000000,"tok_xyz",3600000];</script>';
    expect(parseSessionPage(html)).toEqual({ IG: 'ABC123', IID: 'translator.5023', key: '1759200000000', token: 'tok_xyz', ttlMs: 3600000 });
  });

  it('ไม่มี data-iid → ใช้ค่าเริ่มต้น', () => {
    const html = '_G={IG:"Q"};params_AbusePreventionHelper=[1,"t",900000]';
    expect(parseSessionPage(html)).toMatchObject({ IG: 'Q', IID: 'translator.5023', ttlMs: 900000 });
  });

  it('หน้าไม่มี token (โดนบล็อก/หน้าเปลี่ยน) → null ไม่เดาค่า', () => {
    expect(parseSessionPage('<html>captcha</html>')).toBeNull();
    expect(parseSessionPage('_G={IG:"X"}')).toBeNull();
  });
});

describe('bingTts — ข้อความ / ความเร็ว / ขนาดขั้นต่ำ', () => {
  it('escape & < > และตัด control char ที่ XML ไม่รับ', () => {
    expect(toSsmlText('A&B <ทักษะ>\u0001')).toBe('A&amp;B &lt;ทักษะ&gt;');
  });

  it('ความเร็วแปลงเป็น prosody rate แบบ Edge', () => {
    expect(toProsodyRate('+30%')).toBe('+30%');
    expect(toProsodyRate('-10%')).toBe('-10%');
    expect(toProsodyRate('0%')).toBe('+0%');
    expect(toProsodyRate(25)).toBe('+25%');
    expect(toProsodyRate(undefined)).toBe('+0%');
    expect(toProsodyRate('<bad>')).toBe('+0%');
  });

  it('byte floor ยืดตามความยาว (ไม่นับช่องว่าง)', () => {
    expect(minBytesFor('สั้น')).toBe(1500);
    expect(minBytesFor('ก'.repeat(100))).toBe(6000);
    expect(minBytesFor('ก '.repeat(100))).toBe(6000);
  });
});

describe('bing engine — จัดประเภท error', () => {
  it('HTTP 5xx / too-small / timeout / เส้นหลุด = ลองใหม่เร็ว', () => {
    for (const m of ['bing: HTTP 500', 'bing: HTTP 503', 'bing: too-small (900/1500)', 'timeout', 'This operation was aborted']) {
      expect(bing.classifyError(new Error(m))).toBe('retry');
    }
    const net = new Error('fetch failed');
    net.cause = { code: 'ECONNRESET', message: 'socket hang up' };
    expect(bing.classifyError(net)).toBe('retry');
  });

  it('401 / 403 / 429 / เปิด session ไม่ได้ = พักแล้วขอ session ใหม่', () => {
    for (const m of ['bing: HTTP 401', 'bing: HTTP 403', 'bing: HTTP 429', 'bing: เปิด session ไม่ได้ (HTTP 200)']) {
      expect(bing.classifyError(new Error(m))).toBe('session');
    }
  });

  it('HTTP 400 (ข้อความพัง) = โยนทันที ไม่วนเปล่า', () => {
    expect(bing.classifyError(new Error('bing: HTTP 400'))).toBe('fatal');
  });

  it('เพดานต่อคำขอยืดตามความยาว', () => {
    expect(bing.requestTimeoutFor('ก'.repeat(900))).toBeGreaterThan(bing.requestTimeoutFor('ก'));
  });
});

describe('bing engine — fetchChunk ลองใหม่ในตัว + เขียน atomic', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inktts-bing-'));
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  it('500 สองครั้งแล้วผ่าน → เขียนไฟล์ ไม่มี .tmp ค้าง', async () => {
    let calls = 0;
    const outPath = path.join(tmpDir, 'ok.mp3');
    await bing.fetchChunk({
      text: 'สวัสดี', outPath, gapMs: 1,
      synth: async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error('bing: HTTP 500'), { status: 500 });
        return Buffer.alloc(4000, 1);
      },
    });
    expect(calls).toBe(3);
    expect(fs.statSync(outPath).size).toBe(4000);
    expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('error fatal → โยนทันทีครั้งเดียว', async () => {
    let calls = 0;
    await expect(bing.fetchChunk({
      text: 'x', outPath: path.join(tmpDir, 'fatal.mp3'), gapMs: 1,
      synth: async () => { calls += 1; throw new Error('bing: HTTP 400'); },
    })).rejects.toThrow('HTTP 400');
    expect(calls).toBe(1);
  });

  it('ล้มครบทุกรอบ → โยน error ล่าสุด ไม่สร้างไฟล์', async () => {
    let calls = 0;
    const outPath = path.join(tmpDir, 'fail.mp3');
    await expect(bing.fetchChunk({
      text: 'x', outPath, gapMs: 1, tries: 3,
      synth: async () => { calls += 1; throw new Error('bing: too-small (10/1500)'); },
    })).rejects.toThrow('too-small');
    expect(calls).toBe(3);
    expect(fs.existsSync(outPath)).toBe(false);
  });

  it('ลงทะเบียนใน runner เป็นบริการที่ 4 · splitter แบบบรรทัดเหมือน Edge', () => {
    expect(ENGINES.bing).toBe(bing);
    expect(bing.splitMode).toBe(ENGINES.edge.splitMode);
    expect(bing.DEFAULT_BATCH_SIZE * bing.DEFAULT_CONNECTIONS_PER_FILE).toBe(10);
  });
});

/** Bing รับข้อความแค่ 200 ตัว/คำขอ (วัด 09-12-2026 · 201+ = HTTP 413) — บรรทัดยาวเคยล้มทุกรอบ = งานช้า/ค้าง */
describe('Bing เพดาน 200 ตัว', () => {
  const { createBingClient, BING_MAX_CHARS } = require('../tts/bingTts.cjs');
  const { buildSplitter } = require('../tts/runner.cjs');
  const longLine = 'เผยซิ่วตื่นขึ้นมาท่ามกลางเสียงร้องไห้ของเด็ก ๆ เวียนหัวและปวดตุบ ๆ ทันใดนั้นข้างหูก็มีเสียงดังระงม '.repeat(8);

  function fakeFetch(log, limit = BING_MAX_CHARS) {
    return async (url, init) => {
      if (String(url).includes('/translator')) {
        return new Response('<div data-iid="translator.5023"></div>_G={IG:"IG1"};params_AbusePreventionHelper = [1,"tok",3600000]', { status: 200 });
      }
      const text = new URLSearchParams(init.body.toString()).get('ssml').replace(/<[^>]+>/g, '');
      log.push(text.length);
      if (text.length > limit) return new Response('too large', { status: 413 });
      return new Response(Buffer.alloc(text.length * 80, 1), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
  }

  it('runner ตัดท่อน Bing ไม่เกินเพดาน ที่ขอบวลี (ช่องว่าง)', () => {
    const chunks = buildSplitter('bing', { linesPerChunk: 1 })(longLine);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(BING_MAX_CHARS);
      expect(longLine).toContain(c + ' ');
    }
  });

  it('ข้อความยาว → client แบ่งเองก่อนยิง ไม่โดน 413', async () => {
    const log = [];
    const buf = await createBingClient({ fetchImpl: fakeFetch(log) }).synth(longLine);
    expect(log.length).toBeGreaterThan(1);
    for (const n of log) expect(n).toBeLessThanOrEqual(BING_MAX_CHARS);
    expect(buf.length).toBe(log.reduce((a, n) => a + n * 80, 0));
  });

  it('Bing ลดเพดานอีก → แบ่งครึ่งต่อจนผ่าน', async () => {
    const log = [];
    const buf = await createBingClient({ fetchImpl: fakeFetch(log, 100) }).synth(longLine.slice(0, 190));
    expect(buf.length).toBeGreaterThan(0);
    expect(log[log.length - 1]).toBeLessThanOrEqual(100);
  });
});

describe('ตัวแบ่งไม่ตัดกลางตัวเลข', () => {
  const { splitChars } = require('../tts/splitter.cjs');
  it('"10,000,000" · "3.5" · "12:30" อยู่ในท่อนเดียว', () => {
    const pad = 'ข้าเดินทางไกลมาหลายวัน '.repeat(6);
    for (const num of ['10,000,000', '3.5', '12:30']) {
      const line = `${'ข้าเดินทางไกลมาหลายวัน '.repeat(7)}${num}ตำลึงจึงจะครบ ${pad}`;
      const parts = splitChars(line, 180);
      expect(parts.some((p) => p.includes(num))).toBe(true);
      for (const p of parts) expect(p.length).toBeLessThanOrEqual(180);
    }
  });
});

/** Bing ปฏิเสธ fetch ของ Node ทุกคำขอตั้งแต่ 22-12-2026 ลูกค้าทุกเครื่องอ่านเสียง Bing ตรงได้ 0% */
describe('คำขอถึง Bing ไม่ใช่ fetch', () => {
  it('Bing จำลองที่ปฏิเสธ fetch ยังให้เสียง และส่ง cookie กลับหลังหน้าเว็บย้ายที่อยู่', async () => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seen.push(req.url);
        if (req.headers['sec-fetch-mode']) { res.writeHead(403); res.end(); return; }
        if (req.url === '/translator') { res.writeHead(302, { location: '/th/translator' }); res.end(); return; }
        if (req.url === '/th/translator') {
          res.writeHead(200, { 'set-cookie': ['MUID=a1; path=/', '_SS=b2; path=/'] });
          res.end('<div data-iid="translator.5023"></div>_G={IG:"IG1"};params_AbusePreventionHelper = [1,"tok",3600000]');
          return;
        }
        const form = new URLSearchParams(body);
        const right = req.headers.cookie === 'MUID=a1; _SS=b2' && form.get('token') === 'tok' && form.get('ssml').includes('สวัสดี');
        res.writeHead(right ? 200 : 401, { 'content-type': right ? 'audio/mpeg' : 'application/json' });
        res.end(Buffer.alloc(right ? 4000 : 21, 1));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      expect((await fetch(`${base}/translator`)).status).toBe(403);
      const client = createBingClient({ settings: { ua: UA, pageUrl: `${base}/translator`, ttsUrl: `${base}/tfettts`, maxChars: 200, lineMaxChars: 180 } });
      expect((await client.synth('สวัสดี')).length).toBe(4000);
      expect(seen.at(-1)).toContain('/tfettts?isVertical=1&IG=IG1&IID=translator.5023.1');
    } finally { server.close(); }
  });
});
