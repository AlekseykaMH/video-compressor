'use strict';
// Сквозная проверка настоящего приложения (Electron + Playwright). Запуск: xvfb-run -a node e2e/run.js
const { _electron: electron } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ffmpeg = require('../src/main/ffmpeg');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-e2e-'));
const shots = process.env.SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(shots, { recursive: true });
const outDir = path.join(tmp, 'Сжатые');
const userData = path.join(tmp, 'ud');
fs.mkdirSync(userData, { recursive: true });
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ outputDir: outDir, trashMode: 'permanent', useGpu: false, concurrency: 2, deleteByDefault: true, notify: false, quality: 'normal' }));

const a = path.join(tmp, 'поездка на озеро.mp4');
const b = path.join(tmp, 'phone_hevc.mkv');
const gen = (out, extra) => execFileSync(ffmpeg.ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=12',
  '-f', 'lavfi', '-i', 'sine=f=300:d=12', ...extra, out]);
gen(a, ['-c:v', 'libx264', '-b:v', '5M', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
gen(b, ['-c:v', 'libx265', '-b:v', '4M', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);

(async () => {
  const app = await electron.launch({ executablePath: require('electron'), args: ['.', '--no-sandbox', `--user-data-dir=${userData}`, a, b], cwd: path.join(__dirname, '..') });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.setViewportSize({ width: 1280, height: 820 });

  await page.waitForSelector('.it:nth-child(2) .pill:not(:text("Читаю"))');
  await page.waitForSelector('.player video');
  await page.waitForFunction(() => document.querySelectorAll('.strip i[style*="background-image"]').length >= 12, null, { timeout: 30000 });
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(shots, '1-editor.png') });
  assert.equal(await page.locator('.it').count(), 2);
  assert.ok((await page.textContent('.fh h1')).includes('поездка'));

  // обрезка через поля времени
  await page.fill('[data-f=inStart]', '2');
  await page.press('[data-f=inStart]', 'Enter');
  await page.fill('[data-f=inEnd]', '0:08.0');
  await page.press('[data-f=inEnd]', 'Enter');
  assert.ok((await page.textContent('[data-f=res]')).includes('Останется 0:06'), await page.textContent('[data-f=res]'));
  // ползунок: тянем правую ручку мышью
  const tl = await page.locator('[data-f=tl]').boundingBox();
  const hd = await page.locator('[data-f=hdR]').boundingBox();
  await page.mouse.move(hd.x + 7, hd.y + 30);
  await page.mouse.down();
  await page.mouse.move(tl.x + tl.width * 0.5, hd.y + 30, { steps: 5 });
  await page.mouse.up();
  const endVal = await page.inputValue('[data-f=inEnd]');
  assert.ok(endVal.startsWith('0:06'), 'конец после перетаскивания: ' + endVal);
  // плеер: пробел запускает и останавливает
  await page.keyboard.press('Space');
  await page.waitForTimeout(600);
  const t1 = await page.evaluate(() => document.querySelector('video').currentTime);
  await page.keyboard.press('Space');
  console.log('currentTime after play', t1);
  await page.screenshot({ path: path.join(shots, '2-trim.png') });

  // сохранить
  await page.click('[data-f=save]');
  await page.waitForSelector('.it:first-child .pill:text-matches("Сжатие|Готово")', { timeout: 30000 });
  // сразу открылся следующий файл
  await page.waitForSelector('.fh h1:text("phone_hevc")');
  await page.waitForFunction(() => /Готово/.test(document.querySelector('.it:first-child .pill').textContent), null, { timeout: 90000 });
  assert.ok(!fs.existsSync(a), 'оригинал должен быть удалён');
  const outs = fs.readdirSync(outDir);
  assert.deepEqual(outs, ['поездка на озеро.mp4']);
  const info = await ffmpeg.probe(path.join(outDir, outs[0]));
  assert.ok(Math.abs(info.duration - 4) < 0.4, 'duration ' + info.duration); // 2..6
  assert.equal(info.vcodec, 'hevc');
  console.log('result ok', info.duration, 'saved', await page.textContent('#saved'));

  // формат, который плеер не открывает: появляется превью
  await page.waitForTimeout(1500);
  const msg = await page.locator('[data-f=pmsg]').isVisible();
  console.log('proxy message visible:', msg);
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && document.querySelector('[data-f=pmsg]').hidden; }, null, { timeout: 90000 });
  await page.screenshot({ path: path.join(shots, '3-proxy-editor.png') });

  // карточка готового
  await page.click('.it:first-child');
  await page.waitForSelector('.card h1:text("Готово")');
  await page.screenshot({ path: path.join(shots, '4-done-card.png') });

  // удалить без сохранения
  await page.click('.it:nth-child(2)');
  await page.waitForSelector('[data-f=delBtn], .delbox .btn.danger');
  await page.click('.delbox .btn.danger');
  await page.screenshot({ path: path.join(shots, '5-delete-confirm.png') });
  await page.click('text=Да, удалить');
  await page.waitForFunction(() => document.querySelectorAll('.it').length === 1);
  assert.ok(!fs.existsSync(b), 'файл удалён кнопкой');
  await page.waitForSelector('.card, .empty');

  // настройки
  await page.click('#btn-settings');
  await page.screenshot({ path: path.join(shots, '6-settings.png') });
  await page.selectOption('#set-conc', '3');
  await page.click('#set-ok');
  const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
  assert.equal(saved.concurrency, 3);

  assert.deepEqual(errors, [], 'ошибки в консоли: ' + errors.join('\n'));
  await app.close();
  console.log('E2E OK, скриншоты:', shots);
})().catch((e) => { console.error('E2E FAIL', e); process.exit(1); });
