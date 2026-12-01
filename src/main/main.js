'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Notification, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const ffmpeg = require('./ffmpeg');
const { JobQueue } = require('./queue');
const { Settings } = require('./settings');
const { TelegramManager } = require('./telegram');
const { Updater } = require('./updater');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mts', '.m2ts', '.ts', '.3gp', '.mpg', '.mpeg', '.mxf', '.ogv']);
const isVideo = (p) => VIDEO_EXT.has(path.extname(p).toLowerCase());

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
nativeTheme.themeSource = 'dark';

let win = null;
let settings; let queue; let tg; let updater;
let updating = false; // идёт установка обновления: окно закрываем без вопросов
const cacheRoot = path.join(app.getPath('temp'), 'video-compressor-cache');
const send = (ch, payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };

function cacheDir(id) {
  const d = path.join(cacheRoot, String(id).replace(/[^\w-]/g, '_'));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

async function removeFile(p, mode) {
  if (mode === 'permanent') await fs.promises.unlink(p);
  else await shell.trashItem(p);
}

async function expand(paths, depth = 0) {
  const out = [];
  for (const p of paths) {
    let st;
    try { st = await fs.promises.stat(p); } catch (_) { continue; }
    if (st.isDirectory()) {
      if (depth > 4) continue;
      const names = await fs.promises.readdir(p).catch(() => []);
      out.push(...await expand(names.map((n) => path.join(p, n)), depth + 1));
    } else if (isVideo(p)) out.push(p);
  }
  return out;
}

function updateTaskbar() {
  if (!win || win.isDestroyed()) return;
  const c = queue.counts();
  if (c.running + c.queued === 0) { win.setProgressBar(-1); return; }
  const vals = [...queue.jobs.values()].filter((e) => e.state === 'running').map((e) => e.percent || 0);
  win.setProgressBar(vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length / 100 : 2);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 1020, minHeight: 700,
    backgroundColor: '#1b1c1f', title: 'Video Compressor', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', '..', 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    const files = process.argv.slice(1).filter((a) => !a.startsWith('-') && isVideo(a) && fs.existsSync(a));
    if (files.length) send('files:open', files);
  });
  win.on('close', (e) => {
    if (updating) return;
    const sending = tg && tg.status().running && tg.status().pending > 0;
    if (!queue.isBusy() && !sending) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Продолжить работу', 'Закрыть и прервать'], defaultId: 0, cancelId: 0,
      title: queue.isBusy() ? 'Идёт сжатие' : 'Идёт отправка в Telegram',
      message: queue.isBusy() ? 'Сжатие ещё не закончено.' : 'Видео ещё отправляются в Telegram.',
      detail: queue.isBusy() ? 'Если закрыть программу, текущие видео не будут досжаты. Оригиналы останутся на месте.' : 'Если закрыть программу, отправка прервётся и продолжится при следующем запуске бота.',
    });
    if (choice === 0) e.preventDefault();
    else queue.cancelAll();
  });
  win.on('closed', () => { win = null; });
}

app.on('second-instance', (_e, argv) => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  const files = argv.slice(1).filter((a) => !a.startsWith('-') && isVideo(a) && fs.existsSync(a));
  if (files.length) send('files:open', files);
});

app.whenReady().then(async () => {
  settings = new Settings(path.join(app.getPath('userData'), 'settings.json'), {
    outputDir: path.join(app.getPath('videos'), 'Сжатые'),
    useGpu: true, concurrency: 2, trashMode: 'trash', deleteByDefault: true, notify: true, quality: 'normal',
    tgEnabled: false, tgToken: '', tgChat: '', tgCaption: '{name}', tgAutostart: true, tgApiBase: '',
    tgLocalServer: true, tgApiId: '', tgApiHash: '', updAuto: true, updToken: '',
  });
  fs.rmSync(cacheRoot, { recursive: true, force: true });

  queue = new JobQueue({ ffmpeg, getSettings: () => settings.get(), removeFile });
  // Telegram-бот живёт в папке telegram-bot рядом с программой (если туда нельзя писать, то в папке данных)
  const appRoot = process.env.VC_BOT_ROOT || (app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, '..', '..'));
  tg = new TelegramManager({
    getSettings: () => settings.get(),
    roots: [appRoot, app.getPath('userData')],
    botSource: path.join(__dirname, '..', 'bot', 'bot.js'),
    execPath: process.execPath,
    // локальный сервер Bot API (telegram-bot-api) вшит в программу: resources/telegram-bot-api
    serverExe: process.env.VC_BOT_API_EXE || path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', '..', 'vendor'), 'telegram-bot-api', process.platform === 'win32' ? 'telegram-bot-api.exe' : 'telegram-bot-api'),
  });
  tg.on('job', (p) => send('tg:job', p));
  tg.on('status', (s) => send('tg:status', s));
  setInterval(() => tg.poll(), 2500);
  if (settings.get().tgEnabled) { try { tg.applySettings(); } catch (_) { /* покажем в настройках */ } }

  // Обновления: проверка при запуске и каждые 5 минут. Автоустановка возможна, только если программу поставил установщик.
  const installed = process.platform === 'win32' && app.isPackaged && fs.existsSync(path.join(path.dirname(process.execPath), 'Uninstall Video Compressor.exe'));
  updater = new Updater({
    version: app.getVersion(),
    repo: process.env.VC_UPDATE_REPO || 'AlekseykaMH/video-compressor',
    apiBase: process.env.VC_UPDATE_API || 'https://api.github.com',
    getSettings: () => settings.get(),
    installed: installed || process.env.VC_UPDATE_FORCE_INSTALLED === '1',
    tmpDir: process.env.VC_UPDATE_TMP,
    intervalMs: Number(process.env.VC_UPDATE_INTERVAL_MS) || undefined,
    startupDelayMs: process.env.VC_UPDATE_DELAY_MS ? Number(process.env.VC_UPDATE_DELAY_MS) : undefined,
    launch: process.env.VC_UPDATE_FAKE_LAUNCH ? (f) => fs.writeFileSync(process.env.VC_UPDATE_FAKE_LAUNCH, f) : undefined,
    prepare: async () => {
      if (queue.isBusy()) {
        const r = await dialog.showMessageBox(win, {
          type: 'question', buttons: ['Подождать', 'Обновить и прервать'], defaultId: 0, cancelId: 0, title: 'Идёт сжатие',
          message: 'Сейчас идёт сжатие видео.', detail: 'Если обновиться сейчас, текущие видео не будут досжаты (оригиналы останутся на месте). Можно подождать и обновиться позже.',
        });
        if (r.response === 0) return false;
        queue.cancelAll();
      }
      updating = true;
      tg.stop(); // бот и его сервер держат файлы программы, установщику нужно их освободить
      return true;
    },
  });
  updater.on('state', (st) => send('upd:state', st));
  updater.on('popup', (st) => send('upd:popup', st));
  updater.on('quit', () => setTimeout(() => app.quit(), 300));
  updater.start();

  const nvencPromise = ffmpeg.detectNvenc().then((ok) => { queue.setNvenc(ok); return ok; });

  let finished = 0; // сколько заданий завершено с прошлого простоя очереди
  queue.on('update', (u) => {
    const e = queue.jobs.get(u.id);
    if (e && u.percent !== undefined) e.percent = u.percent;
    send('job:update', u);
    if (u.state === 'done') finished++;
    if (u.state === 'done' && u.outPath) {
      const s = settings.get();
      const job = e && e.job;
      if (s.tgEnabled && job && job.sendTelegram !== false) {
        if (!s.tgToken || !s.tgChat) send('tg:job', { id: u.id, state: 'failed', error: 'Не заполнены токен бота и канал (Настройки → Telegram-бот)' });
        else {
          try { tg.enqueue({ jobId: u.id, file: u.outPath, info: u.outInfo, title: u.title }); } catch (err) { send('tg:job', { id: u.id, state: 'failed', error: err.message }); }
        }
      }
    }
    if (u.state === 'done' && u.saved > 0) {
      send('stats', settings.addSaved(u.saved));
    }
    updateTaskbar();
    send('counts', queue.counts());
  });
  queue.on('settled', (c) => {
    updateTaskbar();
    send('counts', c);
    if (c.running + c.queued === 0) {
      const had = finished;
      finished = 0;
      if (had > 0 && settings.get().notify && win && !win.isFocused() && Notification.isSupported()) {
        new Notification({ title: 'Video Compressor', body: 'Очередь сжатия готова' }).show();
      }
    }
  });

  ipcMain.handle('settings:get', () => settings.get());
  ipcMain.handle('settings:set', (_e, patch) => {
    const s = settings.set(patch);
    try { tg.applySettings(); } catch (_) { /* ошибка покажется кнопками во вкладке Telegram */ }
    return s;
  });
  ipcMain.handle('tg:status', () => tg.status());
  ipcMain.handle('tg:start', () => { try { return { ok: true, status: tg.start() }; } catch (err) { return { ok: false, error: err.message }; } });
  ipcMain.handle('tg:stop', () => tg.stop());
  ipcMain.handle('tg:retry', () => { try { return tg.retryFailed(); } catch (_) { return 0; } });
  ipcMain.handle('tg:openFolder', async () => { try { return await shell.openPath(tg.ensureFiles()); } catch (err) { return err.message; } });
  ipcMain.handle('tg:test', (_e, cfg) => tg.testConnection(cfg));
  ipcMain.handle('upd:state', () => ({ ...updater.state(), version: app.getVersion() }));
  ipcMain.handle('upd:check', () => updater.check());
  ipcMain.handle('upd:install', async () => {
    const r = await updater.install();
    if (r.manual && r.url) shell.openExternal(r.url);
    return r;
  });
  ipcMain.handle('upd:cancel', () => updater.cancel());
  ipcMain.handle('upd:dismiss', () => updater.dismiss());
  ipcMain.handle('stats:get', () => settings.getStats());
  ipcMain.handle('system:info', async () => ({ nvenc: await nvencPromise, counts: queue.counts() }));
  ipcMain.handle('dialog:folder', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: settings.get().outputDir });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('dialog:files', async () => {
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Видео', extensions: [...VIDEO_EXT].map((x) => x.slice(1)) }, { name: 'Все файлы', extensions: ['*'] }],
    });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('files:expand', (_e, paths) => expand(paths));
  ipcMain.handle('file:probe', async (_e, p) => {
    try { return { ok: true, info: await ffmpeg.probe(p) }; } catch (err) { return { ok: false, error: err.message }; }
  });

  ipcMain.handle('file:poster', async (_e, id, p, duration) => {
    const out = path.join(cacheDir(id), 'poster.jpg');
    return (await ffmpeg.extractFrame(p, Math.min(duration * 0.1, 5), out, 240)) ? out : null;
  });
  ipcMain.handle('file:strip', async (_e, id, p, duration, count) => {
    const dir = cacheDir(id);
    const n = Math.max(4, Math.min(40, count || 16));
    const result = new Array(n).fill(null);
    let next = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const out = path.join(dir, `s${i}.jpg`);
        const ok = await ffmpeg.extractFrame(p, ((i + 0.5) * duration) / n, out, 200);
        if (ok) result[i] = out;
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return result;
  });

  const proxies = new Map();
  ipcMain.handle('preview:proxy', async (_e, id, p, duration) => {
    const out = path.join(cacheDir(id), 'preview.mp4');
    if (fs.existsSync(out) && !proxies.has(id)) return out;
    const h = ffmpeg.makeProxy(p, out + '.part', duration, (pr) => send('proxy:progress', { id, percent: pr.percent }));
    proxies.set(id, h);
    const r = await h.promise;
    proxies.delete(id);
    if (r.code !== 0) { try { fs.unlinkSync(out + '.part'); } catch (_) { /* ignore */ } return null; }
    fs.renameSync(out + '.part', out);
    return out;
  });
  ipcMain.handle('preview:stop', (_e, id) => { const h = proxies.get(id); if (h) h.cancel(); });
  ipcMain.handle('cache:clear', (_e, id) => {
    const h = proxies.get(id); if (h) h.cancel();
    fs.rm(path.join(cacheRoot, String(id).replace(/[^\w-]/g, '_')), { recursive: true, force: true }, () => {});
  });

  ipcMain.handle('queue:add', (_e, job) => { queue.add(job); });
  ipcMain.handle('queue:cancel', (_e, id) => { queue.cancel(id); });
  ipcMain.handle('file:remove', async (_e, p) => {
    try { await removeFile(p, settings.get().trashMode); return { ok: true }; } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('shell:show', (_e, p) => { if (fs.existsSync(p)) shell.showItemInFolder(p); else shell.openPath(path.dirname(p)); });
  ipcMain.handle('shell:openFolder', async (_e, p) => { fs.mkdirSync(p, { recursive: true }); return shell.openPath(p); });

  createWindow();
});

app.on('before-quit', () => { if (tg) tg.shutdown(); });

app.on('window-all-closed', () => {
  fs.rmSync(cacheRoot, { recursive: true, force: true });
  app.quit();
});
