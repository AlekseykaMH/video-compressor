'use strict';
// Формат, который плеер Chromium не открывает (MPEG-2), должен получить лёгкое превью.
const { _electron: electron } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const ffmpeg = require('../src/main/ffmpeg');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-proxy-'));
const ud = path.join(tmp, 'ud'); fs.mkdirSync(ud);
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ outputDir: path.join(tmp, 'o'), trashMode: 'permanent', useGpu: false }));
const f = path.join(tmp, 'old camera.mpg');
execFileSync(ffmpeg.ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=25:d=6', '-c:v', 'mpeg2video', '-b:v', '4M', f]);
(async () => {
  const app = await electron.launch({ executablePath: require('electron'), args: ['.', '--no-sandbox', `--user-data-dir=${ud}`, f], cwd: path.join(__dirname, '..') });
  const page = await app.firstWindow();
  await page.waitForSelector('.player video');
  await page.waitForFunction(() => { const v = document.querySelector('video'); const m = document.querySelector('[data-f=pmsg]'); return v && v.videoWidth > 0 && m.hidden; }, null, { timeout: 60000 });
  await page.keyboard.press('Space');
  await page.waitForTimeout(700);
  const t = await page.evaluate(() => document.querySelector('video').currentTime);
  assert.ok(t > 0.3, 'превью должно проигрываться, t=' + t);
  console.log('PROXY OK, currentTime', t);
  await app.close();
})().catch((e) => { console.error('PROXY FAIL', e); process.exit(1); });
