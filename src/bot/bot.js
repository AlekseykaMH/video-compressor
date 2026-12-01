'use strict';
// Telegram-бот Video Compressor.
// Работает без внешних библиотек. Запускается встроенным в программу Node (start-bot.bat)
// и отправляет в канал видео из папки outbox. Настройки читает из config.json рядом с собой.
//
// Папки рядом с ботом:  outbox (ждут отправки) · sending (отправляются) · sent (готово) · failed (не вышло)
// Если не получилось из-за настроек (токен, права в канале), задание остаётся в outbox,
// бот пробует снова каждые 30 секунд: исправь настройки, и всё уйдёт само.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const DEFAULT_API = 'https://api.telegram.org';
const CLOUD_LIMIT_MB = 50; // лимит обычного Bot API
const LOCAL_LIMIT_MB = 2000; // лимит локального сервера Bot API

class TgError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

// Приводит то, что вписал пользователь, к виду, понятному Telegram.
function normalizeChat(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const priv = /(?:t|telegram)\.me\/c\/(\d+)/i.exec(s);
  if (priv) return `-100${priv[1]}`;
  const link = /(?:t|telegram)\.me\/([A-Za-z0-9_]{4,})/i.exec(s);
  if (link) return `@${link[1]}`;
  if (/^-\d+$/.test(s)) return s;
  if (/^\d{7,}$/.test(s)) return `-100${s}`; // id канала без «-100»
  return `@${s.replace(/^@/, '')}`;
}

function classify(status, desc) {
  const d = String(desc || '');
  if (status === 413 || /too big|too large|file is too/i.test(d)) return 'toolarge';
  if (status === 429 || status >= 500) return 'retry';
  if (status === 401 || status === 403 || status === 404) return 'config';
  if (/chat not found|not enough rights|have no rights|not a member|was kicked|write_forbidden|need administrator|CHAT_ADMIN_REQUIRED/i.test(d)) return 'config';
  return 'permanent';
}

function friendly(err) {
  if (err.kind === 'network') return err.message;
  const d = String(err.description || err.message || '');
  if (err.status === 401 || err.status === 404 || /unauthorized/i.test(d)) return 'Неверный токен бота. Скопируй его у @BotFather ещё раз';
  if (/chat not found/i.test(d)) return 'Канал не найден. Проверь адрес канала и что бот добавлен в него администратором';
  if (err.status === 403 || /not enough rights|have no rights|not a member|was kicked|write_forbidden|need administrator|ADMIN_REQUIRED/i.test(d)) {
    return 'У бота нет права публиковать в канале. Сделай его администратором с правом «Публикация сообщений»';
  }
  if (err.kind === 'toolarge') return 'Файл слишком большой для Telegram';
  return d || 'Неизвестная ошибка Telegram';
}

async function call(cfg, method, { fields = {}, file = null, timeoutMs = 30000 } = {}) {
  const base = String(cfg.apiBase || DEFAULT_API).replace(/\/+$/, '');
  const url = `${base}/bot${cfg.token}/${method}`;
  let body;
  const headers = {};
  if (file) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
    fd.append(file.field, await fs.openAsBlob(file.path), file.name);
    body = fd;
  } else {
    body = JSON.stringify(fields);
    headers['content-type'] = 'application/json';
  }
  let res;
  try {
    res = await fetch(url, { method: 'POST', body, headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    const code = (e.cause && (e.cause.code || e.cause.message)) || e.message;
    throw new TgError(`Нет связи с Telegram (${code}). Проверь интернет`, { kind: 'network' });
  }
  let j = null;
  try { j = await res.json(); } catch (_) { /* не JSON */ }
  if (res.ok && j && j.ok) return j.result;
  const description = (j && j.description) || `HTTP ${res.status}`;
  throw new TgError(description, {
    status: res.status,
    description,
    retryAfter: j && j.parameters && j.parameters.retry_after,
    kind: classify(res.status, description),
  });
}

// Проверка подключения: токен, канал, права бота, тестовое сообщение.
async function checkConnection(cfg, { sendTest = true } = {}) {
  try {
    if (!cfg.token) return { ok: false, error: 'Не указан токен бота' };
    const chat = normalizeChat(cfg.chat);
    if (!chat) return { ok: false, error: 'Не указан канал' };
    const me = await call(cfg, 'getMe');
    const info = await call(cfg, 'getChat', { fields: { chat_id: chat } });
    const member = await call(cfg, 'getChatMember', { fields: { chat_id: chat, user_id: me.id } });
    const isAdmin = member.status === 'creator' || member.status === 'administrator';
    if (!isAdmin) return { ok: false, error: 'Бот добавлен в канал, но не как администратор. Дай ему права администратора' };
    if (member.status === 'administrator' && member.can_post_messages === false) {
      return { ok: false, error: 'У бота нет права «Публикация сообщений». Включи его в правах администратора' };
    }
    if (sendTest) {
      await call(cfg, 'sendMessage', { fields: { chat_id: chat, text: '✅ Video Compressor подключён. Готовые видео будут приходить сюда.' } });
    }
    return { ok: true, botName: me.username ? `@${me.username}` : me.first_name, chatTitle: info.title || info.username || String(chat) };
  } catch (e) {
    return { ok: false, error: friendly(e) };
  }
}

// ---------- локальный сервер Bot API (telegram-bot-api) ----------
// Нужен, чтобы слать видео до 2 ГБ: обычный Bot API принимает не больше 50 МБ.
// Программа telegram-bot-api вшита в установщик. Ей нужны api_id и api_hash с my.telegram.org.

const portOpen = (port, host = '127.0.0.1', timeout = 800) => new Promise((resolve) => {
  const s = net.connect({ port, host });
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(timeout, () => done(false));
  s.once('connect', () => done(true));
  s.once('error', () => done(false));
});

const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/**
 * Запускает локальный сервер или подключается к уже работающему на этом порту.
 * server: { exe, apiId, apiHash, port, dir, tempDir?, runner? } (runner: чем запускать exe, нужен только тестам)
 * Возвращает { apiBase, spawned, stop() }.
 */
async function startLocalServer(server) {
  const apiBase = `http://127.0.0.1:${server.port}`;
  if (await portOpen(server.port)) return { apiBase, spawned: false, stop() {} };
  if (!server.exe || !fs.existsSync(server.exe)) {
    throw new TgError('Не найден встроенный сервер Bot API (telegram-bot-api). Переустанови программу', { kind: 'config', own: true });
  }
  if (!/^\d+$/.test(String(server.apiId || '')) || !/^[0-9a-f]{32}$/i.test(String(server.apiHash || ''))) {
    throw new TgError('Неверные api_id / api_hash. Возьми их на my.telegram.org → API development tools', { kind: 'config', own: true });
  }
  const dir = server.dir;
  const tempDir = server.tempDir || path.join(os.tmpdir(), 'video-compressor-botapi');
  for (const d of [dir, path.join(dir, 'data'), tempDir]) fs.mkdirSync(d, { recursive: true });
  const logFile = path.join(dir, 'server.log');
  try { if (fs.statSync(logFile).size > 5 * 1024 * 1024) fs.writeFileSync(logFile, ''); } catch (_) { /* нет лога */ }

  const args = [
    '--local', `--api-id=${server.apiId}`, `--api-hash=${server.apiHash}`,
    '--http-ip-address=127.0.0.1', `--http-port=${server.port}`,
    `--dir=${path.join(dir, 'data')}`, `--temp-dir=${tempDir}`, `--log=${logFile}`, '--verbosity=1',
  ];
  let tail = '';
  let exited = false;
  const child = server.runner
    ? spawn(server.runner, [server.exe, ...args], { cwd: path.dirname(server.exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
    : spawn(server.exe, args, { cwd: path.dirname(server.exe), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (d) => { tail = (tail + d.toString()).slice(-500); });
  child.on('error', (e) => { exited = true; tail = e.message; });
  child.on('close', () => { exited = true; });
  const pidFile = path.join(dir, 'server.pid');
  if (child.pid) { try { fs.writeFileSync(pidFile, String(child.pid)); } catch (_) { /* не критично */ } }
  const stop = () => {
    try { child.kill(); } catch (_) { /* ignore */ }
    try { fs.unlinkSync(pidFile); } catch (_) { /* ignore */ }
  };

  const t0 = Date.now();
  while (!exited && Date.now() - t0 < (server.startTimeoutMs || 30000)) {
    if (await portOpen(server.port)) return { apiBase, spawned: true, stop, child };
    await new Promise((r) => setTimeout(r, 250));
  }
  stop();
  let why = tail.trim().split('\n').pop();
  if (!why) { try { why = fs.readFileSync(logFile, 'utf8').trim().split('\n').pop(); } catch (_) { /* нет лога */ } }
  throw new TgError(`Локальный сервер Bot API не запустился${why ? `: ${why}` : ''}`, { kind: 'config', own: true });
}

// Останавливает сервер, который запомнен в server.pid (если бота прибили, не дав ему прибрать за собой).
// Файл, оставшийся с прошлого включения компьютера, игнорируем: номер процесса мог достаться другой программе.
function killRememberedServer(server) {
  const pidFile = path.join(server.dir, 'server.pid');
  let pid = 0;
  let killed = false;
  try {
    pid = parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
    const bootedAt = Date.now() - os.uptime() * 1000;
    if (pid && fs.statSync(pidFile).mtimeMs >= bootedAt && pidAlive(pid)) { process.kill(pid); killed = true; }
  } catch (_) { /* нет файла или процесса */ }
  try { fs.unlinkSync(pidFile); } catch (_) { /* ignore */ }
  return killed;
}

// Бот, который раньше работал через обычный Bot API, надо один раз «выписать» оттуда (требование Telegram
// для перехода на локальный сервер). Помечаем, что это сделано, чтобы не повторять.
async function logOutCloudOnce(cfg, dir) {
  if (!cfg.token) return;
  const tag = crypto.createHash('sha256').update(cfg.token).digest('hex').slice(0, 16);
  const marker = path.join(dir, `loggedout-${tag}`);
  if (fs.existsSync(marker)) return;
  try {
    await call({ token: cfg.token, apiBase: cfg.cloudBase || DEFAULT_API }, 'logOut', { timeoutMs: 15000 });
  } catch (e) {
    if (e.kind === 'network' || e.status === 429 || e.status >= 500) return; // попробуем в следующий раз
    if (e.status === 401) return; // токен неверный, это покажет проверка подключения
  }
  try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(marker, new Date().toISOString()); } catch (_) { /* не критично */ }
}

async function sendVideo(cfg, task) {
  const chat = normalizeChat(cfg.chat);
  const caption = String(task.caption || '').slice(0, 1000);
  return call(cfg, 'sendVideo', {
    fields: {
      chat_id: chat, caption, supports_streaming: 'true',
      duration: task.duration ? Math.round(task.duration) : '', width: task.width || '', height: task.height || '',
    },
    file: { field: 'video', path: task.file, name: task.name || path.basename(task.file) },
    timeoutMs: 30 * 60 * 1000,
  });
}

module.exports = { normalizeChat, checkConnection, sendVideo, call, friendly, TgError, CLOUD_LIMIT_MB, LOCAL_LIMIT_MB, DEFAULT_API, startLocalServer, killRememberedServer, logOutCloudOnce, portOpen };

// ---------- сам бот (запускается, когда файл выполняют напрямую) ----------
if (require.main === module) {
  const DIR = __dirname;
  const D = { outbox: path.join(DIR, 'outbox'), sending: path.join(DIR, 'sending'), sent: path.join(DIR, 'sent'), failed: path.join(DIR, 'failed') };
  const CONFIG = path.join(DIR, 'config.json');
  const STATUS = path.join(DIR, 'status.json');
  const LOG = path.join(DIR, 'bot.log');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } };
  const writeJson = (f, o) => { const t = `${f}.tmp`; fs.writeFileSync(t, JSON.stringify(o, null, 2)); fs.renameSync(t, f); };
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  const mb = (b) => Math.round((b / 1048576) * 10) / 10;

  const log = (msg) => {
    const line = `[${new Date().toLocaleString('ru-RU')}] ${msg}`;
    console.log(line);
    try { fs.appendFileSync(LOG, line + '\n'); } catch (_) { /* не критично */ }
  };

  const state = { pid: process.pid, startedAt: Date.now(), beat: Date.now(), state: 'idle', error: null, api: 'cloud', username: null, sentTotal: 0, failedTotal: 0 };
  let pauseUntil = 0;
  let stopping = false;
  const beat = () => { state.beat = Date.now(); try { writeJson(STATUS, state); } catch (_) { /* ignore */ } };

  const listTasks = (dir) => { try { return fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (_) { return []; } };
  const move = (from, toDir, patch) => {
    const t = readJson(from);
    fs.mkdirSync(toDir, { recursive: true });
    const to = path.join(toDir, path.basename(from));
    writeJson(to, Object.assign(t || {}, patch || {}));
    try { fs.unlinkSync(from); } catch (_) { /* ignore */ }
    return to;
  };

  const main = async () => {
    Object.values(D).forEach((d) => fs.mkdirSync(d, { recursive: true }));
    try { if (fs.statSync(LOG).size > 2 * 1024 * 1024) fs.writeFileSync(LOG, ''); } catch (_) { /* нет лога */ }

    const prev = readJson(STATUS);
    if (prev && prev.pid && prev.pid !== process.pid && Date.now() - prev.beat < 10000 && alive(prev.pid)) {
      log(`Бот уже запущен (pid ${prev.pid}). Второй копии не нужно.`);
      process.exit(3);
    }
    // задания, которые не успели отправиться из-за закрытия, возвращаем в очередь
    for (const f of listTasks(D.sending)) move(path.join(D.sending, f), D.outbox);
    for (const f of listTasks(D.sent)) { // чистим старую историю
      const p = path.join(D.sent, f);
      try { if (Date.now() - fs.statSync(p).mtimeMs > 14 * 864e5) fs.unlinkSync(p); } catch (_) { /* ignore */ }
    }
    beat();
    const hb = setInterval(beat, 3000);
    let srv = null; // локальный сервер Bot API, запущенный этим ботом
    const shutdown = () => {
      stopping = true; clearInterval(hb); state.state = 'stopped'; state.beat = 0;
      if (srv) srv.stop();
      try { writeJson(STATUS, state); } catch (_) { /* ignore */ }
      process.exit(0);
    };
    process.on('exit', () => { if (srv) srv.stop(); });
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    log('Бот запущен. Жду видео в папке outbox.');

    while (!stopping) {
      const raw = readJson(CONFIG);
      if (!raw) { state.state = 'error'; state.error = 'Не найден config.json'; await sleep(5000); continue; }
      let cfg = raw;
      if (raw.server) {
        // локальный сервер Bot API: поднимаем (или переподнимаем, если он упал)
        if (srv && !(await portOpen(raw.server.port))) { log('Локальный сервер Bot API перестал отвечать.'); srv.stop(); srv = null; }
        if (!srv && Date.now() >= pauseUntil) {
          try {
            await logOutCloudOnce(Object.assign({}, raw, { cloudBase: raw.server.cloudBase }), raw.server.dir);
            srv = await startLocalServer(raw.server);
            state.state = 'idle'; state.error = null;
            log(`Локальный сервер Bot API запущен (${srv.apiBase}).`);
          } catch (e) {
            state.state = 'error'; state.error = e.message;
            pauseUntil = Date.now() + (raw.pauseMs || 30000);
            log(`${e.message}. Повторю через 30 секунд.`);
          }
        }
        if (!srv) { beat(); await sleep(1000); continue; }
        cfg = Object.assign({}, raw, { apiBase: srv.apiBase });
        state.api = 'local';
      } else {
        if (srv) { srv.stop(); srv = null; }
        state.api = raw.apiBase ? 'custom' : 'cloud';
      }
      if (!state.username && cfg.token) {
        try { const me = await call(cfg, 'getMe'); state.username = me.username ? `@${me.username}` : me.first_name; } catch (_) { /* выяснится при отправке */ }
      }
      if (Date.now() < pauseUntil) { await sleep(1000); continue; }

      const now = Date.now();
      const next = listTasks(D.outbox)
        .map((f) => ({ f, t: readJson(path.join(D.outbox, f)) }))
        .filter((x) => x.t && (x.t.nextTry || 0) <= now)
        .sort((a, b) => (a.t.createdAt || 0) - (b.t.createdAt || 0))[0];
      if (!next) { if (state.state !== 'error') state.state = 'idle'; await sleep(1500); continue; }

      const claimed = path.join(D.sending, next.f);
      try { fs.renameSync(path.join(D.outbox, next.f), claimed); } catch (_) { continue; }
      const task = next.t;
      const limit = (cfg.maxMB || (cfg.apiBase ? LOCAL_LIMIT_MB : CLOUD_LIMIT_MB));
      try {
        if (!cfg.token || !cfg.chat) throw new TgError('Не указан токен или канал', { kind: 'config', own: true });
        if (!fs.existsSync(task.file)) throw new TgError('Файл не найден (его удалили или переместили)', { kind: 'permanent', own: true });
        const size = fs.statSync(task.file).size;
        if (size > limit * 1048576) {
          throw new TgError(`Файл ${mb(size)} МБ больше лимита Telegram (${limit} МБ). Чтобы слать до ${LOCAL_LIMIT_MB} МБ, включи локальный сервер Bot API (Настройки → Telegram-бот)`, { kind: 'toolarge', own: true });
        }
        state.state = 'sending';
        state.error = null;
        log(`Отправляю: ${task.name} (${mb(size)} МБ)`);
        const t0 = Date.now();
        const res = await sendVideo(cfg, task);
        move(claimed, D.sent, { sentAt: Date.now(), messageId: res && res.message_id });
        state.sentTotal++;
        state.state = 'idle';
        log(`Готово: ${task.name} (${Math.round((Date.now() - t0) / 1000)} с)`);
      } catch (e) {
        const msg = e.own ? e.message : friendly(e);
        if (e.kind === 'config') {
          // проблема в настройках: ждём, пока их исправят
          move(claimed, D.outbox, { lastError: msg });
          state.state = 'error';
          state.error = msg;
          pauseUntil = Date.now() + (cfg.pauseMs || 30000);
          log(`Ошибка настроек: ${msg}. Повторю через 30 секунд.`);
        } else if (e.kind === 'retry' || e.kind === 'network') {
          const attempts = (task.attempts || 0) + 1;
          if (attempts >= 8) {
            move(claimed, D.failed, { error: msg, attempts });
            state.failedTotal++;
            log(`Не удалось отправить ${task.name}: ${msg}`);
          } else {
            const wait = e.retryAfter ? e.retryAfter * 1000 + 500 : Math.min(300000, (cfg.retryBaseMs || 5000) * 2 ** attempts);
            move(claimed, D.outbox, { attempts, nextTry: Date.now() + wait, lastError: msg });
            state.state = 'error';
            state.error = msg;
            log(`Временная ошибка: ${msg}. Повторю через ${Math.round(wait / 1000)} с (попытка ${attempts}).`);
          }
        } else {
          move(claimed, D.failed, { error: msg });
          state.failedTotal++;
          state.state = 'idle';
          log(`Не отправлено: ${task.name}: ${msg}`);
        }
      }
      beat();
    }
  };
  main().catch((e) => { log(`Бот остановился из-за ошибки: ${e.stack || e}`); process.exit(1); });
}
