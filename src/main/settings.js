'use strict';
const fs = require('fs');
const path = require('path');

const KEYS = ['outputDir', 'useGpu', 'concurrency', 'trashMode', 'deleteByDefault', 'notify', 'quality',
  'tgEnabled', 'tgToken', 'tgChat', 'tgCaption', 'tgAutostart', 'tgApiBase',
  'tgLocalServer', 'tgApiId', 'tgApiHash', 'updAuto', 'updToken'];

class Settings {
  constructor(file, defaults) {
    this.file = file;
    this.data = Object.assign({}, defaults);
    this.stats = { day: '', saved: 0 };
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const k of KEYS) if (j[k] !== undefined) this.data[k] = j[k];
      if (j.stats) this.stats = j.stats;
    } catch (_) { /* первый запуск */ }
  }

  get() { return Object.assign({}, this.data); }

  set(patch) {
    for (const k of KEYS) if (patch && patch[k] !== undefined) this.data[k] = patch[k];
    this.data.concurrency = Math.max(1, Math.min(4, parseInt(this.data.concurrency, 10) || 1));
    this._save();
    return this.get();
  }

  today() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  getStats() {
    if (this.stats.day !== this.today()) this.stats = { day: this.today(), saved: 0 };
    return { saved: this.stats.saved };
  }

  addSaved(bytes) {
    this.getStats();
    this.stats.saved += Math.max(0, bytes);
    this._save();
    return this.getStats();
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.assign({}, this.data, { stats: this.stats }), null, 2));
      fs.renameSync(tmp, this.file);
    } catch (_) { /* не критично */ }
  }
}

module.exports = { Settings };
