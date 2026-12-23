// อ่านไฟล์ .txt ของผู้ใช้ให้ได้ตัวอักษรถูกต้อง ไม่ว่าจะบันทึกมาแบบไหน
//   UTF-8 (มีหรือไม่มี BOM) · UTF-16 (Notepad "Unicode") · ANSI ไทย (Windows-874 / TIS-620)
// อ่าน ANSI เป็น UTF-8 = ได้ตัวขยะทั้งไฟล์ แล้วเครื่องเสียงอ่านขยะออกมาเป็นเสียง

const fs = require('node:fs');
const { isUtf8 } = require('node:buffer');

// 0x80-0x9F ของ Windows-874 ที่มีตัวอักษร (ที่เหลือว่าง)
const CP874_SYMBOLS = { 0x80: '€', 0x85: '…', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—' };

function decodeThaiAnsi(buf) {
  let out = '';
  for (const b of buf) {
    if (b < 0x80) out += String.fromCharCode(b);
    else if (b >= 0xa1 && b <= 0xfb) out += String.fromCharCode(b - 0xa0 + 0x0e00);
    else out += CP874_SYMBOLS[b] || ' ';
  }
  return out;
}

function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2))).swap16().toString('utf16le');
  const utf8 = buf.toString('utf8').replace(/^\uFEFF/, '');
  if (isUtf8(buf)) return utf8;
  // อ่านออกเป็นไทยมากกว่าที่เสีย = UTF-8 ที่เสียแค่บางไบต์ · นอกนั้นเป็น ANSI
  // (ใช้แค่ "มีตัวไทยไหม" ไม่ได้: คำว่า อเนก เนตร แบบ ANSI บังเอิญเป็นตัวไทยแบบ UTF-8 หนึ่งตัว)
  const count = (re) => (utf8.match(re) || []).length;
  return count(/[\u0E00-\u0E7F]/g) > count(/\uFFFD/g) ? utf8 : decodeThaiAnsi(buf);
}

function readTextFile(file) {
  return decodeText(fs.readFileSync(file)).replace(/\r\n?/g, '\n').trim();
}

module.exports = { readTextFile, decodeText };
