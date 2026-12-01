'use strict';
// Проверяет, что бот запускается тем самым exe, в котором распространяется программа (как Node),
// и отправляет видео. Запуск: node e2e/bot-packaged.js "путь\к\Video Compressor.exe"
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawn } = require('child_process');
const assert = require('assert');
const { mockTelegram } = require('../test/helpers/mock-telegram');

const exe = path.resolve(process.argv[2] || require('electron'));
assert.ok(fs.existsSync(exe), 'не найден ' + exe);

(async () => {
  const m = await mockTelegram();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-botexe-'));
  fs.copyFileSync(path.join(__dirname, '..', 'src', 'bot', 'bot.js'), path.join(dir, 'bot.js'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ token: 'GOOD:TOKEN', chat: '@my_channel', apiBase: m.url }));
  for (const d of ['outbox', 'sending', 'sent', 'failed']) fs.mkdirSync(path.join(dir, d));
  const file = path.join(dir, 'видео.mp4');
  fs.writeFileSync(file, Buffer.alloc(300 * 1024, 5));
  fs.writeFileSync(path.join(dir, 'outbox', 't1.json'), JSON.stringify({ id: 't1', file, name: 'видео.mp4', caption: 'проверка', width: 640, height: 360, duration: 5, createdAt: Date.now() }));

  const bot = spawn(exe, [path.join(dir, 'bot.js')], { cwd: dir, env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  bot.stdout.on('data', (d) => { out += d; });
  bot.stderr.on('data', (d) => { out += d; });
  try {
    const t0 = Date.now();
    while (!fs.existsSync(path.join(dir, 'sent', 't1.json'))) {
      if (Date.now() - t0 > 30000) throw new Error('бот не отправил видео за 30 с. Вывод бота:\n' + out);
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(m.calls.some((c) => c.method === 'sendVideo'));
    console.log('BOT (exe) OK:', exe);
  } finally { bot.kill(); m.server.close(); }
})().catch((e) => { console.error('BOT (exe) FAIL', e.message); process.exit(1); });
