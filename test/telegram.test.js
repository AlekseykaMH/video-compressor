'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const bot = require('../src/bot/bot.js');
const { TelegramManager } = require('../src/main/telegram');

const { mockTelegram } = require('./helpers/mock-telegram');

const waitFor = async (fn, ms = 30000, step = 100) => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor: время вышло');
    await new Promise((r) => setTimeout(r, step));
  }
};

function setupBotDir(cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-bot-'));
  fs.copyFileSync(path.join(__dirname, '..', 'src', 'bot', 'bot.js'), path.join(dir, 'bot.js'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  for (const d of ['outbox', 'sending', 'sent', 'failed']) fs.mkdirSync(path.join(dir, d));
  return dir;
}
function addTask(dir, id, extra = {}, size = 200 * 1024) {
  const file = path.join(dir, `${id}.mp4`);
  fs.writeFileSync(file, Buffer.alloc(size, 7));
  fs.writeFileSync(path.join(dir, 'outbox', `${id}.json`), JSON.stringify(Object.assign({
    id, file, name: `${id}.mp4`, caption: `Подпись ${id}`, width: 1280, height: 720, duration: 12, createdAt: Date.now(),
  }, extra)));
  return file;
}
const startBot = (dir) => {
  const p = spawn(process.execPath, [path.join(dir, 'bot.js')], { cwd: dir, env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'ignore' });
  return p;
};
const has = (dir, sub, id) => fs.existsSync(path.join(dir, sub, `${id}.json`));

test('normalizeChat понимает разные способы записать канал', () => {
  assert.equal(bot.normalizeChat('@my_channel'), '@my_channel');
  assert.equal(bot.normalizeChat('my_channel'), '@my_channel');
  assert.equal(bot.normalizeChat('https://t.me/my_channel'), '@my_channel');
  assert.equal(bot.normalizeChat('-1001234567890'), '-1001234567890');
  assert.equal(bot.normalizeChat('1234567890'), '-1001234567890');
  assert.equal(bot.normalizeChat('https://t.me/c/1234567890/5'), '-1001234567890');
  assert.equal(bot.normalizeChat('  '), '');
});

test('checkConnection: успех и понятные ошибки', async () => {
  const m = await mockTelegram();
  try {
    const ok = await bot.checkConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url });
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.botName, '@my_test_bot');
    assert.equal(ok.chatTitle, 'Мой канал');
    assert.ok(m.calls.some((c) => c.method === 'sendMessage'));

    const badToken = await bot.checkConnection({ token: 'BAD', chat: '@my', apiBase: m.url });
    assert.match(badToken.error, /Неверный токен/);

    m.mode.chatMissing = true;
    assert.match((await bot.checkConnection({ token: 'GOOD:TOKEN', chat: '@nope', apiBase: m.url })).error, /Канал не найден/);
    m.mode.chatMissing = false;

    m.mode.memberStatus = 'member';
    assert.match((await bot.checkConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url })).error, /не как администратор/);
    m.mode.memberStatus = 'administrator';
    m.mode.canPost = false;
    assert.match((await bot.checkConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url })).error, /Публикация сообщений/);

    assert.match((await bot.checkConnection({ token: '', chat: '@my' })).error, /токен/);
    assert.match((await bot.checkConnection({ token: 'x', chat: '' })).error, /канал/);
    const dead = await bot.checkConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: 'http://127.0.0.1:1' });
    assert.match(dead.error, /Нет связи/);
  } finally { m.server.close(); }
});

test('бот отправляет видео в канал и перекладывает задание в sent', async () => {
  const m = await mockTelegram();
  const dir = setupBotDir({ token: 'GOOD:TOKEN', chat: 'https://t.me/my_channel', apiBase: m.url });
  addTask(dir, 't1');
  const p = startBot(dir);
  try {
    await waitFor(() => has(dir, 'sent', 't1'));
    const send = m.calls.find((c) => c.method === 'sendVideo');
    assert.ok(send, 'должен быть вызов sendVideo');
    assert.match(send.text, /name="chat_id"\r\n\r\n@my_channel/);
    assert.match(send.text, /name="caption"\r\n\r\nПодпись t1|name="caption"/);
    assert.match(send.text, /name="supports_streaming"\r\n\r\ntrue/);
    assert.match(send.text, /name="duration"\r\n\r\n12/);
    assert.ok(send.body.length > 200 * 1024, 'файл должен быть передан целиком');
    assert.ok(!has(dir, 'outbox', 't1') && !has(dir, 'sending', 't1'));
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
    assert.equal(st.pid, p.pid);
    assert.equal(st.username, '@my_test_bot');
  } finally { p.kill(); m.server.close(); }
});

test('второй экземпляр бота не запускается', async () => {
  const m = await mockTelegram();
  const dir = setupBotDir({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url });
  const p1 = startBot(dir);
  try {
    await waitFor(() => fs.existsSync(path.join(dir, 'status.json')));
    const p2 = startBot(dir);
    const code = await new Promise((r) => p2.on('close', r));
    assert.equal(code, 3);
  } finally { p1.kill(); m.server.close(); }
});

test('слишком большой файл уходит в failed с понятной причиной', async () => {
  const m = await mockTelegram();
  const dir = setupBotDir({ token: 'GOOD:TOKEN', chat: '@my', apiBase: '' || m.url, maxMB: 0.05 });
  addTask(dir, 'big');
  const p = startBot(dir);
  try {
    await waitFor(() => has(dir, 'failed', 'big'));
    const t = JSON.parse(fs.readFileSync(path.join(dir, 'failed', 'big.json'), 'utf8'));
    assert.match(t.error, /больше лимита/);
    assert.ok(!m.calls.some((c) => c.method === 'sendVideo'));
  } finally { p.kill(); m.server.close(); }
});

test('неверные настройки: задание ждёт, после исправления уходит само', async () => {
  const m = await mockTelegram();
  const dir = setupBotDir({ token: 'WRONG', chat: '@my', apiBase: m.url, pauseMs: 700 });
  addTask(dir, 'w1');
  const p = startBot(dir);
  try {
    await waitFor(() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).state === 'error'; } catch (_) { return false; } });
    assert.ok(has(dir, 'outbox', 'w1'), 'задание остаётся в outbox');
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')).error, /Неверный токен/);
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url, pauseMs: 700 }));
    await waitFor(() => has(dir, 'sent', 'w1'), 20000);
  } finally { p.kill(); m.server.close(); }
});

test('временный сбой Telegram: бот повторяет и отправляет', async () => {
  const m = await mockTelegram();
  m.mode.sendVideo = [{ status: 500, body: { ok: false, description: 'Internal Server Error' } }, { status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } } }];
  const dir = setupBotDir({ token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url, retryBaseMs: 100 });
  addTask(dir, 'r1');
  const p = startBot(dir);
  try {
    await waitFor(() => has(dir, 'sent', 'r1'), 20000);
    assert.equal(m.calls.filter((c) => c.method === 'sendVideo').length, 3);
  } finally { p.kill(); m.server.close(); }
});

test('менеджер: создаёт папку бота, ставит видео в очередь, следит за результатом', async () => {
  const m = await mockTelegram();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-app-'));
  const settings = { tgEnabled: true, tgToken: 'GOOD:TOKEN', tgChat: '@my', tgApiBase: m.url, tgCaption: '{name} · {size} · {duration}', tgAutostart: true };
  const mgr = new TelegramManager({
    getSettings: () => settings, roots: [path.join(root, 'нет-доступа', 'x'), root],
    botSource: path.join(__dirname, '..', 'src', 'bot', 'bot.js'), execPath: process.execPath,
  });
  // первая папка недоступна (внутри файла), берётся запасная
  fs.writeFileSync(path.join(root, 'нет-доступа'), 'файл, а не папка');
  const events = [];
  mgr.on('job', (e) => events.push(e));
  try {
    assert.equal(mgr.findExisting(), null, 'пока ничего не создано');
    const dir = mgr.ensureFiles();
    assert.equal(dir, path.join(root, 'telegram-bot'));
    for (const f of ['bot.js', 'config.json', 'start-bot.bat', 'README.txt']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')), { token: 'GOOD:TOKEN', chat: '@my', apiBase: m.url, server: null });
    assert.match(fs.readFileSync(path.join(dir, 'start-bot.bat'), 'utf8'), /ELECTRON_RUN_AS_NODE=1/);

    const video = path.join(root, 'поездка.mp4');
    fs.writeFileSync(video, Buffer.alloc(100 * 1024, 1));
    mgr.enqueue({ jobId: 'job-1', file: video, info: { width: 1920, height: 1080, duration: 65, size: 100 * 1024 } });
    assert.equal(events[0].state, 'pending');
    await waitFor(() => { mgr.poll(); return events.some((e) => e.state === 'sent'); }, 20000);
    const send = m.calls.find((c) => c.method === 'sendVideo');
    assert.match(send.body.toString('utf8'), /поездка · 100 КБ · 1:05/);
    assert.equal(mgr.status().running, true);
    assert.equal(mgr.status().username, '@my_test_bot');
    mgr.stop();
    assert.equal(mgr.status().running, false);
  } finally { mgr.shutdown(); mgr.stop(); m.server.close(); }
});

test('менеджер: описание видео становится подписью', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-app3-'));
  const settings = { tgEnabled: true, tgToken: 'GOOD:TOKEN', tgChat: '@my', tgApiBase: '', tgCaption: '{name}', tgAutostart: false };
  const mgr = new TelegramManager({ getSettings: () => settings, roots: [root], botSource: path.join(__dirname, '..', 'src', 'bot', 'bot.js'), execPath: process.execPath });
  const info = { width: 1280, height: 720, duration: 30, size: 5 * 1024 * 1024 };
  const read = (id) => JSON.parse(fs.readFileSync(path.join(root, 'telegram-bot', 'outbox', `${id}.json`), 'utf8'));
  const id1 = mgr.enqueue({ jobId: 'a', file: path.join(root, 'Крутойоткат.mp4'), info, title: 'Крутой/откат: «тест»?' });
  assert.equal(read(id1).caption, 'Крутой/откат: «тест»?', 'подпись — текст как есть, без чистки для имени файла');
  const id2 = mgr.enqueue({ jobId: 'b', file: path.join(root, 'без описания.mp4'), info });
  assert.equal(read(id2).caption, 'без описания', 'без описания подпись — название файла');
  settings.tgCaption = '{name} · {duration}';
  const id3 = mgr.enqueue({ jobId: 'c', file: path.join(root, 'x.mp4'), info, title: 'Откат' });
  assert.equal(read(id3).caption, 'Откат · 0:30');
});

test('менеджер: «Повторить» возвращает неотправленное в очередь', async () => {
  const m = await mockTelegram();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-app2-'));
  const settings = { tgEnabled: true, tgToken: 'GOOD:TOKEN', tgChat: '@my', tgApiBase: m.url, tgCaption: '{name}', tgAutostart: false };
  const mgr = new TelegramManager({ getSettings: () => settings, roots: [root], botSource: path.join(__dirname, '..', 'src', 'bot', 'bot.js'), execPath: process.execPath });
  const dir = mgr.ensureFiles();
  fs.writeFileSync(path.join(dir, 'failed', 'x1.json'), JSON.stringify({ id: 'x1', jobId: 'j', file: 'f.mp4', error: 'что-то', attempts: 3 }));
  assert.equal(mgr.status().failed, 1);
  assert.equal(mgr.retryFailed(), 1);
  const t = JSON.parse(fs.readFileSync(path.join(dir, 'outbox', 'x1.json'), 'utf8'));
  assert.equal(t.error, undefined);
  assert.equal(t.attempts, undefined);
  assert.equal(mgr.status().failed, 0);
  assert.equal(mgr.status().pending, 1);
  m.server.close();
});
