'use strict';
// Сквозная проверка обновления в настоящем окне. GitHub имитируется локальным сервером.
// 1) копия без установщика: окно «Доступна новая версия», вкладка «Обновления»;
// 2) установленная копия: при запуске сама скачивает и запускает установщик;
// 3) установленная копия: через интервал появляется окно, кнопка «Обновить сейчас» ставит обновление.
const { _electron: electron } = require('playwright');
const fs = require('fs'); const os = require('os'); const path = require('path');
const assert = require('assert');
const { mockGithub } = require('../test/helpers/mock-github');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-upd-e2e-'));
const shots = process.env.SHOTS || path.join(tmp, 'shots');
fs.mkdirSync(shots, { recursive: true });

async function launch(name, m, env, settings = {}) {
  const ud = path.join(tmp, `ud-${name}`); fs.mkdirSync(ud);
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify(Object.assign({ outputDir: path.join(tmp, 'out'), tgEnabled: false, updAuto: true, updToken: 'ghp_ok' }, settings)));
  const fake = path.join(tmp, `launched-${name}.txt`);
  const app = await electron.launch({
    executablePath: require('electron'), args: ['.', '--no-sandbox', `--user-data-dir=${ud}`], cwd: path.join(__dirname, '..'),
    env: Object.assign({}, process.env, { VC_UPDATE_REPO: 'o/r', VC_UPDATE_API: m.url, VC_UPDATE_TMP: path.join(tmp, `dl-${name}`), VC_UPDATE_FAKE_LAUNCH: fake, VC_UPDATE_DELAY_MS: '500' }, env),
  });
  const page = await app.firstWindow();
  page.on('pageerror', (e) => { throw e; });
  await page.setViewportSize({ width: 1280, height: 820 });
  return { app, page, fake };
}

(async () => {
  // 1. без установщика
  let m = await mockGithub();
  let r = await launch('manual', m, {});
  await r.page.waitForSelector('#ov-update:not([hidden])', { timeout: 15000 });
  assert.match(await r.page.textContent('#um-title'), /Доступна новая версия/);
  assert.match(await r.page.textContent('#um-text'), /1\.2\.0.*1\.1\.0.*вручную/);
  assert.match(await r.page.textContent('#um-now'), /Открыть страницу загрузки/);
  await r.page.screenshot({ path: path.join(shots, 'upd-1-popup.png') });
  await r.page.click('#um-later');
  assert.ok(await r.page.locator('#ov-update').isHidden(), 'после «Позже» окно скрыто');
  await r.page.click('#btn-settings');
  await r.page.click('.tab[data-tab=upd]');
  await r.page.waitForFunction(() => /Доступна версия 1\.2\.0/.test(document.querySelector('#upd-state').textContent));
  assert.equal(await r.page.inputValue('#upd-token'), 'ghp_ok');
  await r.page.screenshot({ path: path.join(shots, 'upd-2-settings.png') });
  await r.page.click('#upd-check');
  await r.page.waitForFunction(() => /Доступна версия/.test(document.querySelector('#upd-state').textContent));
  await r.app.close(); m.server.closeAllConnections(); m.server.close();

  // 2. установленная копия: обновление при запуске
  m = await mockGithub({ slowMs: 500 });
  r = await launch('startup', m, { VC_UPDATE_FORCE_INSTALLED: '1' });
  await r.page.waitForSelector('#ov-update:not([hidden])', { timeout: 15000 });
  assert.match(await r.page.textContent('#um-title'), /Обновление при запуске/);
  assert.match(await r.page.textContent('#um-text'), /Скачиваю версию 1\.2\.0/);
  assert.equal(await r.page.textContent('#um-later'), 'Пропустить');
  await r.page.waitForTimeout(700);
  await r.page.screenshot({ path: path.join(shots, 'upd-3-startup.png') });
  const t0 = Date.now();
  while (!fs.existsSync(r.fake)) { if (Date.now() - t0 > 20000) throw new Error('установщик не запущен'); await new Promise((x) => setTimeout(x, 200)); }
  assert.match(fs.readFileSync(r.fake, 'utf8'), /Video-Compressor-Setup-1\.2\.0\.exe$/);
  await r.app.close().catch(() => {}); m.server.closeAllConnections(); m.server.close();

  // 3. проверка по таймеру: окно с кнопками, «Обновить сейчас»
  m = await mockGithub({ latest: '1.1.0' });
  r = await launch('periodic', m, { VC_UPDATE_FORCE_INSTALLED: '1', VC_UPDATE_INTERVAL_MS: '1500' });
  await new Promise((x) => setTimeout(x, 2000));
  assert.ok(await r.page.locator('#ov-update').isHidden(), 'пока версия та же, окна нет');
  m.latest = '1.2.0';
  await r.page.waitForSelector('#ov-update:not([hidden])', { timeout: 15000 });
  assert.match(await r.page.textContent('#um-text'), /1\.2\.0.*скачает обновление/);
  assert.match(await r.page.textContent('#um-now'), /Обновить сейчас/);
  await r.page.screenshot({ path: path.join(shots, 'upd-4-periodic.png') });
  await r.page.click('#um-now');
  const t1 = Date.now();
  while (!fs.existsSync(r.fake)) { if (Date.now() - t1 > 20000) throw new Error('установщик не запущен'); await new Promise((x) => setTimeout(x, 200)); }
  await r.app.close().catch(() => {}); m.server.closeAllConnections(); m.server.close();
  console.log('UPDATE E2E OK, скриншоты:', shots);
})().catch((e) => { console.error('UPDATE E2E FAIL', e); process.exit(1); });
