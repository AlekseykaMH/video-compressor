'use strict';
// Фоновая очередь сжатия. Не зависит от Electron: всё внешнее передаётся через deps.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { safeFileName } = require('../renderer/util');

class JobQueue extends EventEmitter {
  /**
   * deps.ffmpeg      — модуль ./ffmpeg
   * deps.getSettings — () => настройки
   * deps.removeFile  — async (path, mode) => void; mode: 'trash' | 'permanent'
   */
  constructor(deps) {
    super();
    this.d = deps;
    this.jobs = new Map(); // id -> { job, state, handle, canceled }
    this.reserved = new Set();
    this.nvenc = false;
  }

  setNvenc(v) { this.nvenc = !!v; }

  add(job) {
    const prev = this.jobs.get(job.id);
    if (prev && (prev.state === 'running' || prev.state === 'queued')) return;
    this.jobs.set(job.id, { job, state: 'queued', handle: null, canceled: false });
    this._emit(job.id, { state: 'queued', percent: 0 });
    this._pump();
  }

  cancel(id) {
    const e = this.jobs.get(id);
    if (!e) return;
    e.canceled = true;
    if (e.state === 'queued') {
      e.state = 'canceled';
      this._emit(id, { state: 'canceled' });
    } else if (e.state === 'running' && e.handle) {
      e.handle.cancel();
    }
  }

  counts() {
    let running = 0, queued = 0;
    for (const e of this.jobs.values()) {
      if (e.state === 'running') running++;
      else if (e.state === 'queued') queued++;
    }
    return { running, queued };
  }

  isBusy() { const c = this.counts(); return c.running + c.queued > 0; }

  cancelAll() { for (const id of this.jobs.keys()) this.cancel(id); }

  _emit(id, patch) { this.emit('update', Object.assign({ id }, patch)); }

  _pump() {
    const limit = Math.max(1, this.d.getSettings().concurrency || 1);
    let { running } = this.counts();
    for (const e of this.jobs.values()) {
      if (running >= limit) break;
      if (e.state !== 'queued') continue;
      e.state = 'running';
      running++;
      this._run(e).catch((err) => {
        e.state = 'error';
        this._emit(e.job.id, { state: 'error', error: String(err && err.message || err) });
      }).finally(() => {
        this.emit('settled', this.counts());
        this._pump();
      });
    }
  }

  _uniqueOutput(dir, base) {
    let p = path.join(dir, base + '.mp4');
    let i = 1;
    while (fs.existsSync(p) || fs.existsSync(p + '.part') || this.reserved.has(p)) {
      p = path.join(dir, `${base} (${i++}).mp4`);
    }
    this.reserved.add(p);
    return p;
  }

  async _encode(e, encoder, part, outDur) {
    const { job } = e;
    const args = this.d.ffmpeg.buildArgs({
      input: job.path, output: part, start: job.start, end: job.end,
      info: job.info, quality: job.quality, encoder,
    });
    e.handle = this.d.ffmpeg.runFfmpeg(args, outDur, (p) => this._emit(job.id, { state: 'running', ...p, encoder }));
    return e.handle.promise;
  }

  async _run(e) {
    const { job } = e;
    const settings = this.d.getSettings();
    const outDur = Math.max(0.1, job.end - job.start);
    const dir = settings.outputDir;
    fs.mkdirSync(dir, { recursive: true });
    // если ввели описание, оно становится именем файла; иначе остаётся прежнее название
    const base = safeFileName(job.title) || path.parse(job.path).name;
    const out = this._uniqueOutput(dir, base);
    const part = out + '.part';
    const cleanup = () => { try { fs.unlinkSync(part); } catch (_) { /* нет файла */ } this.reserved.delete(out); };

    try {
      if (!fs.existsSync(job.path)) throw new Error('Исходный файл не найден');
      let encoder = settings.useGpu && this.nvenc ? 'nvenc' : 'x265';
      this._emit(job.id, { state: 'running', percent: 0, encoder });
      let r = await this._encode(e, encoder, part, outDur);
      let note = '';
      if (r.canceled) { cleanup(); e.state = 'canceled'; this._emit(job.id, { state: 'canceled' }); return; }
      if (r.code !== 0 && encoder === 'nvenc') {
        // Видеокарта не справилась (лимит сессий, особенный формат) — пробуем процессором
        cleanup();
        encoder = 'x265';
        note = 'Видеокарта не смогла, сжато процессором';
        this._emit(job.id, { state: 'running', percent: 0, encoder, note });
        r = await this._encode(e, encoder, part, outDur);
        if (r.canceled) { cleanup(); e.state = 'canceled'; this._emit(job.id, { state: 'canceled' }); return; }
      }
      if (r.code !== 0) {
        cleanup();
        const lines = r.stderr.split('\n').filter(Boolean);
        throw new Error(lines.slice(-2).join(' ') || `ffmpeg завершился с кодом ${r.code}`);
      }

      // Проверяем результат, прежде чем трогать оригинал
      const outSize = fs.statSync(part).size;
      if (!outSize) throw new Error('Получился пустой файл');
      const outInfo = await this.d.ffmpeg.probe(part).catch(() => null);
      if (!outInfo) throw new Error('Результат не читается, оригинал не тронут');
      const tol = Math.max(1.5, outDur * 0.02);
      if (Math.abs(outInfo.duration - outDur) > tol) {
        throw new Error(`Длительность результата не совпала (${outInfo.duration.toFixed(1)} с вместо ${outDur.toFixed(1)} с), оригинал не тронут`);
      }

      const inSize = job.info.size || fs.statSync(job.path).size;
      const trimmed = job.start > 0.05 || job.end < job.info.duration - 0.05;
      if (!trimmed && outSize >= inSize && !safeFileName(job.title)) {
        // Сжатие не помогло — оставляем оригинал как есть
        cleanup();
        e.state = 'done';
        this._emit(job.id, { state: 'done', percent: 100, inSize, outSize: inSize, kept: true,
          note: 'Не уменьшилось, оригинал оставлен без изменений' });
        return;
      }

      fs.renameSync(part, out);
      this.reserved.delete(out);

      let originalDeleted = false;
      let delError = '';
      if (job.deleteOriginal) {
        try {
          await this.d.removeFile(job.path, settings.trashMode);
          originalDeleted = true;
        } catch (err) {
          delError = 'Не удалось удалить оригинал: ' + (err.message || err);
        }
      }
      e.state = 'done';
      this._emit(job.id, {
        state: 'done', percent: 100, outPath: out, inSize, outSize,
        title: job.title || '',
        outInfo: { width: outInfo.width, height: outInfo.height, duration: outInfo.duration, size: outSize },
        saved: originalDeleted ? Math.max(0, inSize - outSize) : 0, originalDeleted,
        trashMode: settings.trashMode, note: [note, delError].filter(Boolean).join('. '),
      });
    } catch (err) {
      cleanup();
      throw err;
    }
  }
}

module.exports = { JobQueue };
