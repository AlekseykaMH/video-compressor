'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, Notification, nativeTheme } = require('electron');
const fs = require('fs');
const path = require('path');
const ffmpeg = require('./ffmpeg');
const { JobQueue } = require('./queue');
const { Settings } = require('./settings');

const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv', '.flv', '.mts', '.m2ts', '.ts', '.3gp', '.mpg', '.mpeg', '.mxf', '.ogv']);
const isVideo = (p) => VIDEO_EXT.has(path.extname(p).toLowerCase());

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
nativeTheme.themeSource = 'dark';

let win = null;
let settings; let queue;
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
    webPreferences: { preload: path.join(__dirname, '..', 'preload.js'), contextIsolation: true, sandbox: true },
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    const files = process.argv.slice(1).filter((a) => !a.startsWith('-') && isVideo(a) && fs.existsSync(a));
    if (files.length) send('files:open', files);
  });
  win.on('close', (e) => {
    if (!queue.isBusy()) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question', buttons: ['Продолжить работу', 'Закрыть и прервать'], defaultId: 0, cancelId: 0,
      title: 'Идёт сжатие', message: 'Сжатие ещё не закончено.',
      detail: 'Если закрыть программу, текущие видео не будут досжаты. Оригиналы останутся на месте.',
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
  });
  fs.rmSync(cacheRoot, { recursive: true, force: true });

  queue = new JobQueue({ ffmpeg, getSettings: () => settings.get(), removeFile });
  const nvencPromise = ffmpeg.detectNvenc().then((ok) => { queue.setNvenc(ok); return ok; });

  let finished = 0; // сколько заданий завершено с прошлого простоя очереди
  queue.on('update', (u) => {
    const e = queue.jobs.get(u.id);
    if (e && u.percent !== undefined) e.percent = u.percent;
    send('job:update', u);
    if (u.state === 'done') finished++;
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
  ipcMain.handle('settings:set', (_e, patch) => settings.set(patch));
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

app.on('window-all-closed', () => {
  fs.rmSync(cacheRoot, { recursive: true, force: true });
  app.quit();
});
