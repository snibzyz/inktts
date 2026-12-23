// ป้ายในไฟล์ .m4a ที่ INKTTS ทำ: บอกว่าเสียงนี้ทำจากข้อความไหน
// ใช้ตอนเจอไฟล์ชื่อเดียวกันอยู่แล้ว: ข้อความเดียวกัน = ข้ามได้ · คนละข้อความ = เป็นเสียงของเรื่องอื่น ห้ามนับว่าเสร็จ

const crypto = require('node:crypto');
const fs = require('node:fs');

const PREFIX = 'inktts:';
const TAIL_BYTES = 8192; // ข้อมูลกำกับอยู่ท้ายกล่อง moov

function textTag(text) {
  return PREFIX + crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

/** อ่านป้ายจากไฟล์ .m4a · ไฟล์รุ่นเก่าหรือไฟล์จากโปรแกรมอื่นไม่มีป้าย = null */
function readAudioTag(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const { size } = fs.fstatSync(fd);
    const head = Buffer.alloc(8);
    for (let at = 0; at + 8 <= size;) {
      fs.readSync(fd, head, 0, 8, at);
      const len = head.readUInt32BE(0);
      if (len < 8) return null;
      if (head.toString('latin1', 4, 8) === 'moov') {
        const tail = Buffer.alloc(Math.min(TAIL_BYTES, len));
        fs.readSync(fd, tail, 0, tail.length, at + len - tail.length);
        const m = /inktts:[0-9a-f]{16}/.exec(tail.toString('latin1'));
        return m ? m[0] : null;
      }
      at += len;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

module.exports = { textTag, readAudioTag };
