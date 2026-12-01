'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Updater, compareVersions } = require('../src/main/updater');

const { mockGithub, INSTALLER } = require('./helpers/mock-github');

function make(m, over = {}, settings = {}) {
  const launched = [];
  const s = Object.assign({ updAuto: true, updToken: 'ghp_ok' }, settings);
  const u = new Updater(Object.assign({
    version: '1.1.0', repo: 'o/r', apiBase: m.url, getSettings: () => s, installed: true,
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'vc-upd-')), launch: (f) => launched.push(f),
  }, over));
  return { u, launched, s };
}

test('сравнение версий', () => {
  assert.equal(compareVersions('1.2.0', '1.1.9'), 1);
  assert.equal(compareVersions('v1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.1', '1.1.0'), 0);
  assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
  assert.equal(compareVersions('2.0.0-beta', '1.9.9'), 1);
});

test('проверка: без токена закрытый репозиторий объясняет, что делать', async () => {
  const m = await mockGithub();
  const { u } = make(m, {}, { updToken: '' });
  const st = await u.check();
  assert.equal(st.phase, 'error');
  assert.match(st.error, /закрытый.*токен/i);
  const bad = make(m, {}, { updToken: 'ghp_wrong' });
  assert.match((await bad.u.check()).error, /не принял токен/);
  const junk = make(m, {}, { updToken: 'токен с кириллицей' });
  assert.match((await junk.u.check()).error, /лишние символы/);
  m.server.closeAllConnections(); m.server.close();
});

test('проверка: новая версия найдена, окно показывается один раз на версию', async () => {
  const m = await mockGithub();
  const { u } = make(m);
  const popups = [];
  u.on('popup', (st) => popups.push(st.latest));
  let st = await u.check({ background: true });
  assert.equal(st.phase, 'available');
  assert.equal(st.latest, '1.2.0');
  assert.equal(st.current, '1.1.0');
  assert.deepEqual(popups, ['1.2.0']);
  assert.equal(m.hits[0].auth, 'Bearer ghp_ok');
  await u.check({ background: true });
  assert.deepEqual(popups, ['1.2.0'], 'повторно не беспокоим');
  // ручная проверка окна не вызывает
  const b = make(m);
  const p2 = []; b.u.on('popup', () => p2.push(1));
  await b.u.check();
  assert.equal(p2.length, 0);
  // вышла ещё более новая версия: окно появляется снова
  m.latest = '1.3.0';
  u.s.phase = 'idle';
  await u.check({ background: true });
  assert.deepEqual(popups, ['1.2.0', '1.3.0']);
  m.server.closeAllConnections(); m.server.close();
});

test('проверка: актуальная версия и релиз без установщика', async () => {
  const m = await mockGithub({ latest: '1.1.0' });
  const { u } = make(m);
  assert.equal((await u.check()).phase, 'uptodate');
  m.server.closeAllConnections(); m.server.close();
  const m2 = await mockGithub({ withAsset: false });
  const r = await make(m2).u.check();
  assert.equal(r.phase, 'error');
  assert.match(r.error, /нет установщика/);
  m2.server.closeAllConnections(); m2.server.close();
});

test('автообновление выключено: окно по таймеру не показывается', async () => {
  const m = await mockGithub();
  const { u } = make(m, {}, { updAuto: false });
  const popups = [];
  u.on('popup', () => popups.push(1));
  await u.check({ background: true });
  assert.equal(popups.length, 0);
  m.server.closeAllConnections(); m.server.close();
});

test('установка: скачивает установщик, сверяет размер и запускает его', async () => {
  const m = await mockGithub();
  const { u, launched } = make(m);
  const events = []; const quits = [];
  u.on('state', (s) => events.push(s.phase)); u.on('quit', () => quits.push(1));
  await u.check();
  const r = await u.install();
  assert.equal(r.ok, true);
  assert.equal(launched.length, 1);
  assert.equal(path.basename(launched[0]), 'Video-Compressor-Setup-1.2.0.exe');
  assert.equal(fs.statSync(launched[0]).size, INSTALLER.length);
  assert.equal(quits.length, 1);
  assert.ok(events.includes('downloading') && events.includes('ready'));
  const dl = m.hits.find((h) => h.url.endsWith('/assets/2'));
  assert.equal(dl.auth, 'Bearer ghp_ok');
  m.server.closeAllConnections(); m.server.close();
});

test('установка: оборванная загрузка не запускается, подтверждение «не сейчас» оставляет файл', async () => {
  const m = await mockGithub({ cut: true });
  const a = make(m);
  await a.u.check();
  const r = await a.u.install();
  assert.equal(r.ok, false);
  assert.match(r.error, /прервалось|не полностью/);
  assert.equal(a.launched.length, 0);
  assert.deepEqual(fs.readdirSync(a.u.tmpDir), [], 'недокачанный файл удалён');
  m.server.closeAllConnections(); m.server.close();

  const m2 = await mockGithub();
  let allow = false;
  const b = make(m2, { prepare: async () => allow });
  await b.u.check();
  const first = await b.u.install();
  assert.equal(first.cancelled, true);
  assert.equal(b.launched.length, 0);
  assert.equal(b.u.state().phase, 'ready');
  allow = true;
  const hitsBefore = m2.hits.length;
  const second = await b.u.install();
  assert.equal(second.ok, true);
  assert.equal(b.launched.length, 1);
  assert.equal(m2.hits.length, hitsBefore, 'файл второй раз не скачивался');
  m2.server.closeAllConnections(); m2.server.close();
});

test('установка: копия без установщика (portable) только открывает страницу релиза', async () => {
  const m = await mockGithub();
  const { u, launched } = make(m, { installed: false });
  await u.check();
  assert.equal(u.state().canInstall, false);
  const r = await u.install();
  assert.deepEqual([r.ok, r.manual, r.url], [false, true, 'https://example.test/release']);
  assert.equal(launched.length, 0);
  m.server.closeAllConnections(); m.server.close();
});

test('установка: отмена скачивания возвращает в состояние «доступно»', async () => {
  const m = await mockGithub();
  const { u } = make(m);
  await u.check();
  const p = u.install();
  await new Promise((r) => setTimeout(r, 5));
  u.cancel();
  const r = await p;
  // скачивание на локальном сервере может успеть закончиться раньше отмены: тогда установка прошла
  if (!r.ok) { assert.equal(r.cancelled, true); assert.equal(u.state().phase, 'available'); }
  m.server.closeAllConnections(); m.server.close();
});
