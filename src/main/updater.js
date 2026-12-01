'use strict';
// Обновление программы через релизы GitHub.
// Проверка: GET /repos/<repo>/releases/latest. Если версия новее, скачиваем Video-Compressor-Setup-*.exe
// и запускаем его тихо (/S): установщик закроет программу, заменит файлы и сам её откроет.
// Репозиторий закрытый, поэтому для чтения релизов нужен токен GitHub (Настройки → Обновления).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');

const CHECK_EVERY_MS = 5 * 60 * 1000;
const STARTUP_DELAY_MS = 3000;

const parseVersion = (v) => String(v || '').trim().replace(/^v/i, '').split('-')[0].split('.').map((x) => parseInt(x, 10) || 0);
function compareVersions(a, b) {
  const x = parseVersion(a); const y = parseVersion(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

class Updater extends EventEmitter {
  /**
   * version      — версия запущенной программы
   * repo         — 'владелец/репозиторий' на GitHub
   * getSettings  — () => настройки (updAuto, updToken)
   * installed    — true, если программа поставлена установщиком (иначе обновляем вручную)
   * apiBase      — адрес API GitHub (в тестах подменяется)
   * tmpDir       — куда скачивать установщик
   * launch       — (файл) => запустить установщик (в тестах подменяется)
   * prepare      — async () => bool: остановить лишнее и подтвердить выход; false отменяет установку
   */
  constructor({ version, repo, getSettings, installed, apiBase = 'https://api.github.com', tmpDir, launch, prepare, intervalMs = CHECK_EVERY_MS, startupDelayMs = STARTUP_DELAY_MS }) {
    super();
    this.version = version;
    this.repo = repo;
    this.getSettings = getSettings;
    this.installed = !!installed;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.tmpDir = tmpDir || path.join(os.tmpdir(), 'video-compressor-update');
    this.launch = launch || ((file) => {
      const child = spawn(file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore' });
      child.unref();
    });
    this.prepare = prepare || (async () => true);
    this.intervalMs = intervalMs;
    this.startupDelayMs = startupDelayMs;
    this.timer = null;
    this.abort = null;
    this.dismissed = new Set(); // версии, о которых уже спросили
    this.s = { phase: 'idle', current: version, latest: null, percent: 0, error: '', checkedAt: 0, canInstall: this.installed, page: '', auto: false };
  }

  state() { return Object.assign({}, this.s); }
  _set(patch) { Object.assign(this.s, patch); this.emit('state', this.state()); }

  _headers(accept) {
    const h = { Accept: accept, 'User-Agent': 'video-compressor-updater', 'X-GitHub-Api-Version': '2022-11-28' };
    const token = String(this.getSettings().updToken || '').trim();
    if (token) {
      if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('В токене GitHub лишние символы. Скопируй его заново, целиком');
      h.Authorization = `Bearer ${token}`;
    }
    return h;
  }

  _explain(status) {
    const hasToken = !!String(this.getSettings().updToken || '').trim();
    if (status === 401) return 'GitHub не принял токен. Создай новый токен и вставь его в настройках';
    if (status === 404) return hasToken ? 'Релиз не найден. У токена должен быть доступ на чтение к репозиторию (Contents: Read-only)' : 'Релизы не видны без токена: репозиторий закрытый. Вставь токен GitHub в настройках обновлений';
    if (status === 403 || status === 429) return 'GitHub временно отказал (лимит запросов). Попробуй позже';
    return `GitHub ответил ошибкой ${status}`;
  }

  /** Спрашивает GitHub, есть ли версия новее. background=true: проверка по таймеру (может показать окно). */
  async check({ background = false } = {}) {
    if (['checking', 'downloading'].includes(this.s.phase)) return this.state();
    if (this.s.phase === 'ready') return this.state();
    if (background && this.s.phase === 'available') return this.state(); // уже знаем про новую версию
    this._set({ phase: 'checking', error: '' });
    try {
      let res;
      const headers = this._headers('application/vnd.github+json');
      try {
        res = await fetch(`${this.apiBase}/repos/${this.repo}/releases/latest`, { headers, signal: AbortSignal.timeout(20000) });
      } catch (e) { throw new Error('Нет связи с GitHub. Проверь интернет'); }
      if (!res.ok) throw new Error(this._explain(res.status));
      const rel = await res.json();
      const latest = String(rel.tag_name || '').replace(/^v/i, '');
      const asset = (rel.assets || []).find((a) => /setup.*\.exe$/i.test(a.name));
      const newer = latest && compareVersions(latest, this.version) > 0;
      if (newer && !asset) throw new Error(`В релизе ${latest} нет установщика (Video-Compressor-Setup-*.exe)`);
      if (!newer) {
        this._set({ phase: 'uptodate', latest: latest || this.version, checkedAt: Date.now(), page: rel.html_url || '', asset: null });
        return this.state();
      }
      this._asset = { id: asset.id, name: asset.name, size: asset.size };
      this._set({ phase: 'available', latest, checkedAt: Date.now(), page: rel.html_url || '', percent: 0 });
      if (background && !this.dismissed.has(latest) && this.getSettings().updAuto !== false) {
        this.dismissed.add(latest);
        this.emit('popup', this.state());
      }
    } catch (e) {
      this._set({ phase: 'error', error: e.message, checkedAt: Date.now() });
    }
    return this.state();
  }

  /** Скачивает установщик и запускает его. Возвращает { ok, manual?, error? }. */
  async install({ auto = false } = {}) {
    if (this.s.phase === 'downloading') return { ok: true };
    if (!['available', 'ready'].includes(this.s.phase) && !(this.s.phase === 'error' && this._asset)) return { ok: false, error: 'Нет версии для установки' };
    if (!this.installed) return { ok: false, manual: true, url: this.s.page };
    const asset = this._asset;
    const target = path.join(this.tmpDir, asset.name);
    this._set({ phase: 'downloading', percent: 0, error: '', auto });
    try {
      let have = false;
      try { have = fs.statSync(target).size === asset.size; } catch (_) { /* нет файла */ }
      if (!have) await this._download(asset, target);
      this._set({ phase: 'ready', percent: 100 });
      if (!(await this.prepare())) { this._set({ phase: 'ready' }); return { ok: false, cancelled: true }; }
      this.launch(target);
      this.emit('quit');
      return { ok: true };
    } catch (e) {
      const cancelled = e.name === 'AbortError';
      this._set({ phase: cancelled ? 'available' : 'error', error: cancelled ? '' : (e.message || String(e)) });
      return { ok: false, error: cancelled ? '' : this.s.error, cancelled };
    }
  }

  async _download(asset, target) {
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.abort = new AbortController();
    const part = `${target}.part`;
    try {
      let res;
      const headers = this._headers('application/octet-stream');
      try {
        res = await fetch(`${this.apiBase}/repos/${this.repo}/releases/assets/${asset.id}`, { headers, signal: this.abort.signal });
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        throw new Error('Нет связи с GitHub. Проверь интернет');
      }
      if (!res.ok || !res.body) throw new Error(this._explain(res.status));
      const total = asset.size || Number(res.headers.get('content-length')) || 0;
      let got = 0; let lastPct = -1;
      const self = this;
      await pipeline(
        Readable.fromWeb(res.body),
        async function* count(source) {
          for await (const chunk of source) {
            got += chunk.length;
            const pct = total ? Math.min(99, Math.floor((got / total) * 100)) : 0;
            if (pct !== lastPct) { lastPct = pct; self._set({ percent: pct }); }
            yield chunk;
          }
        },
        fs.createWriteStream(part),
        { signal: this.abort.signal },
      ).catch((e) => {
        if (e.name === 'AbortError') throw e;
        throw new Error('Скачивание прервалось. Проверь интернет и попробуй ещё раз');
      });
      if (asset.size && got !== asset.size) throw new Error('Файл скачался не полностью. Попробуй ещё раз');
      fs.renameSync(part, target);
    } catch (e) {
      try { fs.unlinkSync(part); } catch (_) { /* нет файла */ }
      throw e;
    } finally { this.abort = null; }
  }

  /** Отмена скачивания (кнопка «Пропустить» или «Отмена»). */
  cancel() { if (this.abort) this.abort.abort(); }

  /** Пользователь закрыл окно «Доступна версия»: до следующей версии не беспокоим. */
  dismiss() { if (this.s.latest) this.dismissed.add(this.s.latest); }

  /** Запуск: проверка при старте (с установкой, если включено автообновление) и затем каждые 5 минут. */
  start() {
    const startup = setTimeout(async () => {
      if (this.getSettings().updAuto === false) return;
      await this.check({ background: false });
      if (this.s.phase === 'available' && this.installed) {
        this.dismissed.add(this.s.latest);
        this.install({ auto: true });
      } else if (this.s.phase === 'available') {
        this.dismissed.add(this.s.latest);
        this.emit('popup', this.state());
      }
    }, this.startupDelayMs);
    startup.unref();
    this.timer = setInterval(() => { if (this.getSettings().updAuto !== false) this.check({ background: true }); }, this.intervalMs);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.cancel(); }
}

module.exports = { Updater, compareVersions, CHECK_EVERY_MS };
