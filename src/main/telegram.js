'use strict';
// Управление Telegram-ботом: создаёт папку бота рядом с программой, кладёт туда скрипт и настройки,
// запускает бота (встроенным в программу Node), передаёт ему готовые видео через папку outbox.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');
const Util = require('../renderer/util');

const BOT_FOLDER = 'telegram-bot';

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
const writeJson = (f, o) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(o, null, 2)); fs.renameSync(t, f); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const countJson = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).length; } catch (_) { return 0; } };

class TelegramManager extends EventEmitter {
  /**
   * getSettings — () => настройки приложения
   * roots       — где пробовать создать папку бота: сначала рядом с программой, потом запасной вариант
   * botSource   — путь к src/bot/bot.js
   * execPath    — чем запускать бота (в программе это сам exe, работающий как Node)
   */
  constructor({ getSettings, roots, botSource, execPath }) {
    super();
    this.getSettings = getSettings;
    this.roots = roots;
    this.botSource = botSource;
    this.execPath = execPath;
    this.dir = null;
    this.child = null;
    this.startError = '';
    this.tracked = new Map(); // id задания в боте -> id видео в программе
    this.lastJson = '';
    this.userStopped = false; // пользователь сам остановил бота: сам не включаем до явного запуска
  }

  isRunning() { return !!this.child || this.status().running; }

  autoStartIfNeeded() {
    if (this.getSettings().tgAutostart && !this.userStopped && !this.isRunning()) this.start();
  }

  // Ищет уже созданную папку бота, ничего не создавая.
  findExisting() {
    if (this.dir && fs.existsSync(this.dir)) return this.dir;
    for (const root of this.roots) {
      const dir = path.join(root, BOT_FOLDER);
      if (fs.existsSync(dir)) { this.dir = dir; return dir; }
    }
    return null;
  }

  // Папка бота: <папка программы>/telegram-bot. Если туда писать нельзя (например, Program Files), берём запасную.
  resolveDir() {
    if (this.dir && fs.existsSync(this.dir)) return this.dir;
    let lastErr;
    for (const root of this.roots) {
      const dir = path.join(root, BOT_FOLDER);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.accessSync(dir, fs.constants.W_OK);
        this.dir = dir;
        return dir;
      } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error('Не удалось создать папку бота');
  }

  // Создаёт папку и всё нужное внутри. Токен и канал берёт из настроек программы.
  ensureFiles() {
    const dir = this.resolveDir();
    for (const d of ['outbox', 'sending', 'sent', 'failed']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.copyFileSync(this.botSource, path.join(dir, 'bot.js'));
    this.writeConfig();

    const exeInside = path.dirname(dir) === path.dirname(this.execPath);
    const exe = exeInside ? `%~dp0..\\${path.basename(this.execPath)}` : this.execPath;
    const bat = [
      '@echo off',
      'chcp 65001 >nul',
      'title Telegram-бот Video Compressor',
      'cd /d "%~dp0"',
      'set ELECTRON_RUN_AS_NODE=1',
      `"${exe}" bot.js`,
      'echo.',
      'echo Бот остановлен. Нажми любую клавишу, чтобы закрыть окно.',
      'pause >nul',
      '',
    ].join('\r\n');
    fs.writeFileSync(path.join(dir, 'start-bot.bat'), bat, 'utf8');
    fs.writeFileSync(path.join(dir, 'README.txt'), [
      'Telegram-бот Video Compressor',
      '',
      'Эта папка создана программой. Бот отправляет готовые видео в Telegram-канал.',
      'Токен и канал вписываются в настройках программы (вкладка «Telegram-бот»), а не здесь.',
      '',
      'bot.js         сам бот (обновляется программой)',
      'config.json    токен и канал (не показывай этот файл другим)',
      'start-bot.bat  запуск бота без программы, например из автозагрузки',
      'outbox         видео, которые ждут отправки',
      'sent / failed  отправлено / не отправилось',
      'bot.log        журнал работы бота',
      '',
    ].join('\r\n'), 'utf8');
    return dir;
  }

  writeConfig() {
    const s = this.getSettings();
    const dir = this.resolveDir();
    writeJson(path.join(dir, 'config.json'), { token: s.tgToken || '', chat: s.tgChat || '', apiBase: s.tgApiBase || '' });
  }

  status() {
    const s = this.getSettings();
    const dir = this.findExisting();
    const st = dir ? readJson(path.join(dir, 'status.json')) : null;
    const running = !!(st && st.pid && Date.now() - st.beat < 10000 && alive(st.pid));
    return {
      enabled: !!s.tgEnabled,
      dir,
      running,
      username: running ? st.username : null,
      state: running ? st.state : 'stopped',
      error: running ? st.error : null,
      sent: st ? st.sentTotal || 0 : 0,
      pending: dir ? countJson(path.join(dir, 'outbox')) + countJson(path.join(dir, 'sending')) : 0,
      failed: dir ? countJson(path.join(dir, 'failed')) : 0,
      startError: this.startError,
    };
  }

  start() {
    this.userStopped = false;
    this.ensureFiles();
    if (this.isRunning()) return this.status();
    this.startError = '';
    let tail = '';
    const child = spawn(this.execPath, [path.join(this.dir, 'bot.js')], {
      cwd: this.dir,
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const t0 = Date.now();
    const keep = (d) => { tail = (tail + d.toString()).slice(-600); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => { this.startError = `Не удалось запустить бота: ${e.message}`; this.child = null; });
    child.on('close', (code) => {
      if (this.child === child) this.child = null;
      if (code && code !== 3 && Date.now() - t0 < 15000) this.startError = `Бот сразу остановился: ${tail.trim().split('\n').pop() || `код ${code}`}`;
      if (code === 3) this.startError = 'Бот уже запущен в другом окне (start-bot.bat). Закрой его или пользуйся им.';
    });
    this.child = child;
    return this.status();
  }

  stop() {
    this.userStopped = true;
    const st = this.dir ? readJson(path.join(this.dir, 'status.json')) : null;
    if (this.child) { try { this.child.kill(); } catch (_) { /* ignore */ } this.child = null; }
    else if (st && st.pid && alive(st.pid)) { try { process.kill(st.pid); } catch (_) { /* ignore */ } }
    if (this.dir) { try { fs.unlinkSync(path.join(this.dir, 'status.json')); } catch (_) { /* ignore */ } }
    return this.status();
  }

  // Вызывается при выходе из программы: останавливаем только бота, запущенного самой программой.
  shutdown() { if (this.child) { try { this.child.kill(); } catch (_) { /* ignore */ } } }

  // Вызывается после смены настроек.
  applySettings() {
    const s = this.getSettings();
    if (s.tgEnabled) {
      this.ensureFiles();
      this.autoStartIfNeeded();
    } else if (this.child) {
      this.stop();
    }
  }

  caption(name, info) {
    const tpl = this.getSettings().tgCaption || '{name}';
    return tpl
      .replace(/\{name\}/g, name)
      .replace(/\{size\}/g, Util.fmtSize(info.size))
      .replace(/\{duration\}/g, Util.fmtTime(info.duration, false));
  }

  /** Ставит готовое видео в очередь отправки. Возвращает id задания. */
  enqueue({ jobId, file, info, title }) {
    const dir = this.ensureFiles();
    const name = path.basename(file);
    // {name} в подписи — описание, которое ввёл пользователь, а если его нет, то название файла
    const base = (title && title.trim()) || path.parse(file).name;
    const id = `${Date.now()}-${String(jobId).replace(/[^\w-]/g, '_')}`;
    const task = {
      id, jobId, file, name,
      caption: this.caption(base, info),
      width: info.width, height: info.height, duration: info.duration,
      createdAt: Date.now(),
    };
    const tmp = path.join(dir, 'outbox', `${id}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(task, null, 2));
    fs.renameSync(tmp, path.join(dir, 'outbox', `${id}.json`));
    this.tracked.set(id, jobId);
    this.emit('job', { id: jobId, state: 'pending' });
    this.autoStartIfNeeded();
    return id;
  }

  // Смотрим, что стало с заданиями: ушли в канал или нет.
  poll() {
    if (!this.findExisting()) return;
    for (const [id, jobId] of [...this.tracked]) {
      const sent = readJson(path.join(this.dir, 'sent', `${id}.json`));
      if (sent) { this.tracked.delete(id); this.emit('job', { id: jobId, state: 'sent' }); continue; }
      const failed = readJson(path.join(this.dir, 'failed', `${id}.json`));
      if (failed) { this.tracked.delete(id); this.emit('job', { id: jobId, state: 'failed', error: failed.error || 'Не отправлено' }); continue; }
      const waiting = readJson(path.join(this.dir, 'outbox', `${id}.json`));
      if (waiting && waiting.lastError) this.emit('job', { id: jobId, state: 'pending', error: waiting.lastError });
    }
    const status = this.status();
    const json = JSON.stringify(status);
    if (json !== this.lastJson) { this.lastJson = json; this.emit('status', status); }
  }

  // Возвращает в очередь то, что не удалось отправить (например, после исправления настроек).
  retryFailed() {
    const dir = this.ensureFiles();
    let n = 0;
    for (const f of fs.readdirSync(path.join(dir, 'failed')).filter((x) => x.endsWith('.json'))) {
      const from = path.join(dir, 'failed', f);
      const t = readJson(from);
      if (!t) continue;
      delete t.error; delete t.attempts; delete t.nextTry; delete t.lastError;
      writeJson(path.join(dir, 'outbox', f), t);
      fs.unlinkSync(from);
      if (t.jobId) this.tracked.set(t.id, t.jobId);
      n++;
    }
    if (n) this.autoStartIfNeeded();
    return n;
  }
}

module.exports = { TelegramManager, BOT_FOLDER };
