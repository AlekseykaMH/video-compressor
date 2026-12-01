'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const bot = require('../src/bot/bot.js');
const { TelegramManager } = require('../src/main/telegram');
const { mockTelegram } = require('./helpers/mock-telegram');

const FAKE = path.join(__dirname, 'helpers', 'fake-bot-api.js');
const HASH = 'a'.repeat(32);
const waitFor = async (fn, ms = 30000, step = 100) => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor: время вышло');
    await new Promise((r) => setTimeout(r, step));
  }
};
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `vc-${n}-`));
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };

test('startLocalServer: запускает сервер с нужными аргументами и останавливает его', async () => {
  const dir = tmp('srv'); const port = await freePort();
  const argsFile = path.join(dir, 'args.json');
  process.env.FAKE_ARGS_FILE = argsFile;
  try {
    const h = await bot.startLocalServer({ exe: FAKE, runner: process.execPath, apiId: '12345', apiHash: HASH, port, dir: path.join(dir, 'api'), tempDir: path.join(dir, 'tmp') });
    assert.equal(h.apiBase, `http://127.0.0.1:${port}`);
    assert.equal(h.spawned, true);
    const args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    for (const a of ['--local', '--api-id=12345', `--api-hash=${HASH}`, `--http-port=${port}`, '--http-ip-address=127.0.0.1']) assert.ok(args.includes(a), `нет аргумента ${a}`);
    assert.ok(args.some((a) => a.startsWith('--dir=')) && args.some((a) => a.startsWith('--temp-dir=')) && args.some((a) => a.startsWith('--log=')));
    assert.equal(await bot.portOpen(port), true);
    // второй вызов подключается к уже работающему
    const again = await bot.startLocalServer({ exe: FAKE, runner: process.execPath, apiId: '12345', apiHash: HASH, port, dir: path.join(dir, 'api') });
    assert.equal(again.spawned, false);
    h.stop();
    await waitFor(async () => true);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(await bot.portOpen(port), false);
  } finally { delete process.env.FAKE_ARGS_FILE; }
});

test('startLocalServer: понятные ошибки (нет программы, неверные ключи, сервер упал)', async () => {
  const dir = tmp('srv-err'); const port = await freePort();
  await assert.rejects(bot.startLocalServer({ exe: path.join(dir, 'нет.exe'), apiId: '1', apiHash: HASH, port, dir }), /Не найден встроенный сервер/);
  await assert.rejects(bot.startLocalServer({ exe: FAKE, runner: process.execPath, apiId: 'abc', apiHash: HASH, port, dir }), /Неверные api_id/);
  await assert.rejects(bot.startLocalServer({ exe: FAKE, runner: process.execPath, apiId: '1', apiHash: 'короткий', port, dir }), /Неверные api_id/);
  process.env.FAKE_CRASH = '1';
  try {
    await assert.rejects(bot.startLocalServer({ exe: FAKE, runner: process.execPath, apiId: '1', apiHash: HASH, port, dir }), /не запустился: api-id is invalid/);
  } finally { delete process.env.FAKE_CRASH; }
});

test('бот с локальным сервером: сам поднимает сервер, один раз выписывает бота из облака и шлёт файлы больше 50 МБ', async () => {
  const cloud = await mockTelegram();
  const dir = tmp('bot-local'); const port = await freePort();
  const callsFile = path.join(dir, 'calls.json');
  fs.copyFileSync(path.join(__dirname, '..', 'src', 'bot', 'bot.js'), path.join(dir, 'bot.js'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    token: 'GOOD:TOKEN', chat: '@my', apiBase: '',
    server: { exe: FAKE, runner: process.execPath, apiId: '777', apiHash: HASH, port, dir: path.join(dir, 'api-server'), tempDir: path.join(dir, 'tmp'), cloudBase: cloud.url },
  }));
  for (const d of ['outbox', 'sending', 'sent', 'failed']) fs.mkdirSync(path.join(dir, d));
  const big = path.join(dir, 'big.mp4');
  fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 60 * 1024 * 1024); // 60 МБ: обычный Bot API такое не принял бы
  fs.writeFileSync(path.join(dir, 'outbox', 'big.json'), JSON.stringify({ id: 'big', file: big, name: 'big.mp4', caption: 'Большое', createdAt: Date.now() }));

  const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', FAKE_CALLS_FILE: callsFile });
  const child = spawn(process.execPath, [path.join(dir, 'bot.js')], { cwd: dir, env, stdio: 'ignore' });
  try {
    await waitFor(() => fs.existsSync(path.join(dir, 'sent', 'big.json')), 40000);
    await waitFor(() => (readJson(callsFile) || []).includes('sendVideo'), 5000);
    assert.deepEqual(cloud.calls.map((c) => c.method), ['logOut'], 'в облако ушёл только logOut');
    const st = readJson(path.join(dir, 'status.json'));
    assert.equal(st.api, 'local');
    assert.ok(readJson(callsFile).includes('sendVideo'));
    assert.ok(fs.readdirSync(path.join(dir, 'api-server')).some((f) => f.startsWith('loggedout-')), 'отметка о выписке из облака');
    assert.ok(fs.existsSync(path.join(dir, 'api-server', 'server.pid')));
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('close', r));
    cloud.server.close();
  }
  // вместе с ботом остановился и сервер. На Windows бота убивают без предупреждения, и сервер гасит менеджер по server.pid
  if (process.platform === 'win32') bot.killRememberedServer({ dir: path.join(dir, 'api-server'), port });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await bot.portOpen(port), false, 'сервер остановлен вместе с ботом');
  assert.equal(fs.existsSync(path.join(dir, 'api-server', 'server.pid')), false);
});

test('бот: если сервера нет, задание ждёт в outbox, а причина видна в статусе', async () => {
  const dir = tmp('bot-noexe'); const port = await freePort();
  fs.copyFileSync(path.join(__dirname, '..', 'src', 'bot', 'bot.js'), path.join(dir, 'bot.js'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    token: 'GOOD:TOKEN', chat: '@my', server: { exe: path.join(dir, 'нет.exe'), apiId: '1', apiHash: HASH, port, dir: path.join(dir, 'api-server'), cloudBase: 'http://127.0.0.1:1' },
  }));
  for (const d of ['outbox', 'sending', 'sent', 'failed']) fs.mkdirSync(path.join(dir, d));
  fs.writeFileSync(path.join(dir, 'a.mp4'), 'x');
  fs.writeFileSync(path.join(dir, 'outbox', 'a.json'), JSON.stringify({ id: 'a', file: path.join(dir, 'a.mp4'), name: 'a.mp4', createdAt: Date.now() }));
  const child = spawn(process.execPath, [path.join(dir, 'bot.js')], { cwd: dir, env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }), stdio: 'ignore' });
  try {
    const st = await waitFor(() => { const s = readJson(path.join(dir, 'status.json')); return s && s.state === 'error' && s; }, 15000);
    assert.match(st.error, /Не найден встроенный сервер/);
    assert.ok(fs.existsSync(path.join(dir, 'outbox', 'a.json')), 'задание не потеряно');
  } finally { child.kill('SIGTERM'); await new Promise((r) => child.on('close', r)); }
});

function makeManager(over = {}) {
  const roots = over.roots || [tmp('app'), tmp('data')];
  const settings = Object.assign({ tgEnabled: true, tgToken: 'GOOD:TOKEN', tgChat: '@my', tgCaption: '{name}', tgAutostart: false, tgApiBase: '', tgLocalServer: true, tgApiId: '', tgApiHash: '' }, over.settings);
  const mgr = new TelegramManager({ getSettings: () => settings, roots, botSource: path.join(__dirname, '..', 'src', 'bot', 'bot.js'), execPath: process.execPath, serverExe: FAKE, serverRunner: process.execPath, serverPort: over.port, cloudBase: over.cloudBase });
  return { mgr, roots, settings };
}

test('менеджер: локальный сервер включается только при заполненных api_id и api_hash и без своего адреса', async () => {
  const port = await freePort();
  const a = makeManager({ port });
  assert.equal(a.mgr.serverConfig(), null);
  a.settings.tgApiId = '123'; a.settings.tgApiHash = HASH;
  const c = a.mgr.serverConfig();
  assert.equal(c.port, port); assert.equal(c.apiId, '123'); assert.equal(c.exe, FAKE);
  assert.equal(c.dir, path.join(a.roots[0], 'telegram-bot', 'api-server'));
  a.settings.tgLocalServer = false;
  assert.equal(a.mgr.serverConfig(), null);
  a.settings.tgLocalServer = true; a.settings.tgApiBase = 'http://localhost:8081';
  assert.equal(a.mgr.serverConfig(), null);
  a.settings.tgApiBase = '';
  a.mgr.ensureFiles();
  const cfg = readJson(path.join(a.roots[0], 'telegram-bot', 'config.json'));
  assert.equal(cfg.server.apiId, '123');
});

test('менеджер: «Проверить подключение» поднимает сервер на время проверки и гасит его', async () => {
  const cloud = await mockTelegram(); const port = await freePort();
  const { mgr } = makeManager({ port, cloudBase: cloud.url });
  const r = await mgr.testConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: '', localServer: true, apiId: '5', apiHash: HASH });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.botName, '@my_test_bot');
  assert.deepEqual(cloud.calls.map((c) => c.method), ['logOut']);
  await new Promise((res) => setTimeout(res, 700));
  assert.equal(await bot.portOpen(port), false);
  const bad = await mgr.testConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: '', localServer: true, apiId: 'x', apiHash: HASH });
  assert.match(bad.error, /Неверные api_id/);
  // без ключей работает обычный путь: Bot API по указанному адресу
  const plain = await mgr.testConnection({ token: 'GOOD:TOKEN', chat: '@my', apiBase: cloud.url, localServer: true, apiId: '', apiHash: '' });
  assert.equal(plain.ok, true);
  cloud.server.close();
});

test('менеджер: stop() гасит и бота, и локальный сервер', async () => {
  const cloud = await mockTelegram(); const port = await freePort();
  const { mgr, roots } = makeManager({ port, cloudBase: cloud.url, settings: { tgApiId: '5', tgApiHash: HASH } });
  mgr.start();
  try {
    const t0 = Date.now();
    while (!(await bot.portOpen(port))) {
      if (Date.now() - t0 > 20000) throw new Error('сервер не поднялся');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(fs.existsSync(path.join(roots[0], 'telegram-bot', 'api-server', 'server.pid')));
  } finally {
    mgr.stop();
    cloud.server.close();
  }
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(await bot.portOpen(port), false);
});

test('менеджер: папка бота из запасного места переезжает внутрь папки программы', () => {
  const app = tmp('app'); const data = tmp('data');
  const old = path.join(data, 'telegram-bot');
  fs.mkdirSync(path.join(old, 'outbox'), { recursive: true });
  fs.writeFileSync(path.join(old, 'outbox', 'x.json'), '{"id":"x"}');
  fs.writeFileSync(path.join(old, 'bot.log'), 'старый журнал');
  const { mgr } = makeManager({ roots: [app, data] });
  const dir = mgr.ensureFiles();
  assert.equal(dir, path.join(app, 'telegram-bot'));
  assert.equal(fs.readFileSync(path.join(dir, 'bot.log'), 'utf8'), 'старый журнал');
  assert.ok(fs.existsSync(path.join(dir, 'outbox', 'x.json')));
  assert.equal(fs.existsSync(old), false, 'старая папка убрана');
});
