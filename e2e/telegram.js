'use strict';
// Сквозная проверка Telegram-бота в настоящем окне: видео сжимается и уходит в «канал» (имитация Telegram).
const { _electron: electron } = require('playwright');
const { execFileSync } = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const ffmpeg = require('../src/main/ffmpeg');
const { mockTelegram } = require('../test/helpers/mock-telegram');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-tg-'));
const shots = process.env.SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(shots, { recursive: true });
const ud = path.join(tmp, 'ud'); fs.mkdirSync(ud);
const appDir = path.join(tmp, 'app'); fs.mkdirSync(appDir);
const video = path.join(tmp, 'ролик.mp4');
execFileSync(ffmpeg.ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=300:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);

(async () => {
  const m = await mockTelegram();
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({
    outputDir: path.join(tmp, 'out'), trashMode: 'permanent', useGpu: false, deleteByDefault: false, notify: false,
    tgEnabled: true, tgToken: 'GOOD:TOKEN', tgChat: 'https://t.me/my_channel', tgApiBase: m.url, tgCaption: '{name} · {duration}', tgAutostart: true,
  }));
  const app = await electron.launch({ executablePath: require('electron'), args: ['.', '--no-sandbox', `--user-data-dir=${ud}`, video], cwd: path.join(__dirname, '..'), env: Object.assign({}, process.env, { VC_BOT_ROOT: appDir }) });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.setViewportSize({ width: 1280, height: 820 });

  await page.waitForSelector('.player video');
  assert.ok(await page.locator('[data-f=tgBox]').isVisible(), 'галочка «Отправить в Telegram» видна');
  assert.ok(await page.locator('[data-f=tgChk]').isChecked(), 'по умолчанию включена');
  // бот стартует вместе с программой и создаёт свою папку рядом с программой
  const botDir = path.join(appDir, 'telegram-bot');
  await page.waitForFunction(() => /Бот работает/.test(document.querySelector('#st-tg').textContent), null, { timeout: 30000 });
  for (const f of ['bot.js', 'config.json', 'start-bot.bat', 'README.txt', 'outbox']) assert.ok(fs.existsSync(path.join(botDir, f)), 'нет ' + f);
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(shots, 'tg-1-editor.png') });

  assert.equal(await page.getAttribute('[data-f=title]', 'placeholder'), 'Короткое описание отката');
  await page.fill('[data-f=title]', 'Крутой откат: финал/раунд?');
  assert.match(await page.textContent('[data-f=titleHint]'), /Крутой откат финалраунд\.mp4.*Telegram/);
  await page.screenshot({ path: path.join(shots, 'tg-0-title.png') });
  await page.fill('[data-f=inStart]', '1');
  await page.press('[data-f=inStart]', 'Enter');
  await page.click('[data-f=save]');
  await page.waitForFunction(() => /Готово/.test(document.querySelector('.it .pill').textContent), null, { timeout: 90000 });
  await page.waitForFunction(() => /✈/.test(document.querySelector('.it .pill').textContent), null, { timeout: 30000 });
  const send = m.calls.find((c) => c.method === 'sendVideo');
  assert.ok(send, 'видео должно уйти в Telegram');
  assert.match(send.text, /name="chat_id"\r\n\r\n@my_channel/);
  assert.ok(send.body.toString('utf8').includes('name="caption"\r\n\r\nКрутой откат: финал/раунд? · 0:05'), 'подпись = описание как есть');
  assert.ok(fs.readdirSync(path.join(botDir, 'sent')).length === 1);
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'out')), ['Крутой откат финалраунд.mp4'], 'имя файла из описания');
  await page.click('.it');
  await page.waitForSelector('.tgline.ok');
  await page.screenshot({ path: path.join(shots, 'tg-2-sent.png') });

  // вкладка настроек
  await page.click('#btn-settings');
  await page.click('.tab[data-tab=tg]');
  await page.waitForFunction(() => /Бот работает/.test(document.querySelector('#tg-state').textContent));
  await page.click('#tg-test');
  await page.waitForSelector('.tgmsg.ok');
  await page.screenshot({ path: path.join(shots, 'tg-3-settings.png') });
  await page.evaluate(() => document.querySelector('.howto').scrollIntoView());
  await page.screenshot({ path: path.join(shots, 'tg-4-howto.png') });
  // неверный токен даёт понятную ошибку
  await page.fill('#tg-token', 'WRONG');
  await page.click('#tg-test');
  await page.waitForSelector('.tgmsg.bad');
  assert.match(await page.textContent('#tg-msg'), /Неверный токен/);
  await page.fill('#tg-token', 'GOOD:TOKEN');
  // остановка
  await page.click('#tg-start');
  await page.waitForFunction(() => /Бот остановлен/.test(document.querySelector('#tg-state').textContent));
  assert.equal(await page.textContent('#tg-start'), 'Остановить бота'.replace('Остановить', 'Запустить'));
  await page.click('#set-ok');

  assert.deepEqual(errors, [], errors.join('\n'));
  await app.close();
  m.server.close();
  console.log('TELEGRAM E2E OK, скриншоты:', shots);
})().catch(async (e) => { console.error('TELEGRAM E2E FAIL', e); process.exit(1); });
