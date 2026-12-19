// Custom updater สำหรับ macOS (ad-hoc signed builds)
//
// electron-updater/Squirrel.Mac ต้องการ Apple Developer ID signature เพื่อ
// verify update — ad-hoc signed (`identity: null` ใน package.json) จะถูก
// reject เงียบ ๆ. ตอนนี้แอป INK ทุกตัวยังไม่มี Apple Developer Program ($99/ปี)
// เลยทำ custom updater pattern เดียวกับ portableUpdate.cjs (Windows):
//
//   1. ถามรุ่นใหม่จาก INKOS เฉพาะรุ่นที่ Pete เซ็นรับรองไฟล์แล้ว (helpers/signedUpdate.cjs)
//   2. ถ้าเวอร์ชันใหม่กว่า — แจ้งผ่าน IPC (mode='portable' reuse banner เดิม)
//   3. user กด Update → เปิด Terminal รันคำสั่งของ INKOS · เปิดไม่ได้ = ดาวน์โหลด .zip ตรวจกับใบรับรอง
//   4. ใช้ `unzip` (built-in macOS) extract เป็น <Product>.app
//   5. spawn helper.sh แบบ detached → รอ app ปิด → swap .app → re-apply ad-hoc
//      codesign (Sequoia 15+ require signature) → xattr -cr (clear quarantine) →
//      เปิด app ใหม่
//
// ใช้ zip ไม่ใช่ dmg เพราะ:
//   - latest-mac.yml ของ electron-builder generate เฉพาะ zip (dmg.writeUpdateInfo=false)
//   - unzip + swap ง่ายและเงียบกว่า mount/copy/eject DMG
//   - เป็น pattern เดียวกับ Squirrel.Mac (ภายในก็ใช้ zip channel)

const { app, net } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createLogger } = require('./helpers/logger.cjs');
const { openMacUpdateTerminal } = require('./inkosUpdate.cjs');
const { createSignedUpdates, pickFile, verifyFile } = require('./helpers/signedUpdate.cjs');

// id ของโปรแกรมนี้บน INKOS (os.inkrealm.co)
const INKOS_PROGRAM = 'inktts';

const log = createLogger('macUpdate');

const RELEASES_URL = 'https://github.com/snibzyz/inktts/releases';
const updates = createSignedUpdates({
  program: INKOS_PROGRAM,
  currentVersion: () => app.getVersion(),
  fetchImpl: (url, init) => net.fetch(url, init),
  userAgent: `INKTTS/${app.getVersion()} (+desktop app)`,
});

function isMacPackaged() {
  return process.platform === 'darwin' && app.isPackaged;
}

function downloadFile(url, destPath, onProgress) {
  return new Promise((resolve, reject) => {
    const req = net.request({ url, redirect: 'follow' });
    req.on('response', (res) => {
      if (res.statusCode >= 400) {
        reject(new Error(`HTTP ${res.statusCode} ${url}`));
        return;
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      const ws = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        received += chunk.length;
        ws.write(chunk);
        if (onProgress) onProgress({ received, total, percent: total ? (received / total) * 100 : 0 });
      });
      res.on('end', () => {
        ws.end();
        ws.on('finish', resolve);
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

function getInstalledAppBundle() {
  const exe = process.execPath;
  const macOsDir = path.dirname(exe);
  const contentsDir = path.dirname(macOsDir);
  const appBundle = path.dirname(contentsDir);
  if (!appBundle.endsWith('.app')) {
    throw new Error(`could not resolve .app bundle from ${exe}`);
  }
  return appBundle;
}

async function checkForUpdates() {
  if (!isMacPackaged()) return null;
  const found = await updates.check();
  log.info('checked', { status: found.status, latest: found.version, current: found.current });
  if (found.status === 'offline') return null;
  const file = found.status === 'ready' ? pickFile(found.files, 'mac') : null;
  if (!file) return { available: false, waiting: found.status === 'waiting', latest: found.version || found.current, current: found.current };
  return {
    available: true,
    latest: found.version,
    current: found.current,
    releaseDate: found.releaseDate,
    downloadUrl: file.url,
    file,
    releaseUrl: RELEASES_URL,
    releasesUrl: RELEASES_URL,
  };
}

async function downloadAndApply(file, version, mainWindow) {
  if (!isMacPackaged()) {
    throw new Error('mac apply only works in packaged mac build');
  }

  // กดอัปเดต = เปิด Terminal รันคำสั่งติดตั้งของ INKOS แล้วปิดโปรแกรม (Pete 16 ธ.ค. 2569 “กดปุ่มแล้วจะเปิด terminal update ให้เอง” “ให้ทุกแอปเลย”)
  // เปิด Terminal ไม่ได้ = อัปเดตในโปรแกรมแบบเดิมข้างล่าง
  try {
    if (mainWindow && mainWindow.webContents) {
      mainWindow.webContents.send('app:updateDownloaded', { mode: 'portable', version });
    }
    openMacUpdateTerminal(INKOS_PROGRAM);
    log.info('opened terminal update', { program: INKOS_PROGRAM, version });
    return;
  } catch (err) {
    log.warn('terminal update failed, falling back to in-app update', { error: err && err.message });
  }

  const installedApp = getInstalledAppBundle();
  const installParent = path.dirname(installedApp);
  const productSlug = path.basename(installedApp, '.app').toLowerCase().replace(/\s+/g, '-');
  const tmpDir = path.join(app.getPath('temp'), `${productSlug}-update-${Date.now()}`);
  const zipPath = path.join(tmpDir, `update-${version}.zip`);

  fs.mkdirSync(tmpDir, { recursive: true });
  log.info('downloading update', { url: file.url, to: zipPath });

  await downloadFile(file.url, zipPath, (p) => {
    if (mainWindow && mainWindow.webContents) {
      const reported = Math.round(Math.min(95, p.percent * 0.95));
      mainWindow.webContents.send('app:updateProgress', {
        percent: reported,
        received: p.received,
        total: p.total,
      });
    }
  });

  if (!verifyFile(zipPath, file)) {
    log.error('downloaded file is not the signed one', { version, name: file.name });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error('ไฟล์อัปเดตไม่ตรงกับที่ INKOS รับรอง ไม่ติดตั้ง ลองใหม่ภายหลัง');
  }

  log.info('extracting zip', { zipPath, into: tmpDir });
  try {
    execFileSync('/usr/bin/unzip', ['-oq', zipPath, '-d', tmpDir]);
  } catch (err) {
    throw new Error(`unzip failed: ${err && err.message}`);
  }

  const extractedAppName = fs.readdirSync(tmpDir).find((entry) => entry.endsWith('.app'));
  if (!extractedAppName) {
    throw new Error(`no .app bundle found inside ${zipPath}`);
  }
  const extractedAppPath = path.join(tmpDir, extractedAppName);

  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('app:updateProgress', { percent: 98 });
  }

  const helperPath = path.join(app.getPath('temp'), `${productSlug}-mac-update-${Date.now()}.sh`);
  const script = [
    '#!/bin/bash',
    'set +e',
    'sleep 2',
    `OLD_APP='${installedApp}'`,
    `NEW_APP='${extractedAppPath}'`,
    `TMP_DIR='${tmpDir}'`,
    `INSTALL_PARENT='${installParent}'`,
    'rm -rf "$OLD_APP"',
    'if [ $? -ne 0 ]; then',
    '  echo "update failed: could not remove old app at $OLD_APP" >&2',
    '  exit 1',
    'fi',
    'mv "$NEW_APP" "$OLD_APP"',
    'if [ $? -ne 0 ]; then',
    '  echo "update failed: could not move new app into $INSTALL_PARENT" >&2',
    '  exit 1',
    'fi',
    'xattr -cr "$OLD_APP" 2>/dev/null',
    'codesign --force --deep --sign - "$OLD_APP" 2>/dev/null',
    'open "$OLD_APP"',
    'rm -rf "$TMP_DIR"',
    'rm -- "$0"',
    '',
  ].join('\n');
  fs.writeFileSync(helperPath, script, { encoding: 'utf8', mode: 0o755 });

  log.info('helper script written', { helperPath, oldApp: installedApp, newApp: extractedAppPath });

  spawn('/bin/bash', [helperPath], {
    detached: true,
    stdio: 'ignore',
  }).unref();

  log.info('helper spawned, exiting');

  if (mainWindow && mainWindow.webContents) {
    mainWindow.webContents.send('app:updateDownloaded', { mode: 'portable', version });
  }

  setTimeout(() => app.quit(), 400);
}

module.exports = { isMacPackaged, checkForUpdates, downloadAndApply };
