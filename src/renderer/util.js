'use strict';
// Общие функции интерфейса. Работают и в браузере (window.Util), и в Node (для тестов).
(function (root) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');

  // 83.4 -> "1:23.4", 3723 -> "1:02:03.0"
  function fmtTime(t, tenths = true) {
    t = Math.max(0, t || 0);
    let whole = Math.floor(t);
    let d = Math.round((t - whole) * 10);
    if (d === 10) { whole += 1; d = 0; }
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = whole % 60;
    const base = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
    return tenths ? `${base}.${d}` : base;
  }

  // "1:23.5" | "83" | "1:02:03" -> секунды; null, если не разобрать
  function parseTime(str) {
    const s = String(str).trim().replace(',', '.');
    if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s)) return null;
    const parts = s.split(':').map(Number);
    let sec = 0;
    for (const p of parts) sec = sec * 60 + p;
    return sec;
  }

  function fmtSize(bytes) {
    if (!isFinite(bytes)) return '—';
    const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let i = 0;
    let v = bytes;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    const txt = v >= 100 || i === 0 ? Math.round(v).toString() : v.toFixed(v >= 10 ? 1 : 2).replace('.', ',');
    return `${txt} ${u[i]}`;
  }

  // Примерный размер результата. Это оценка по битрейту, настоящий размер зависит от картинки.
  const RATIO = {
    h264: { high: 0.5, normal: 0.32, min: 0.2 },
    heavy: { high: 0.85, normal: 0.65, min: 0.45 }, // hevc/av1/vp9: выигрыш от перекодирования мал
  };
  function estimate(info, outDur, quality) {
    const set = ['hevc', 'av1', 'vp9'].includes(info.vcodec) ? RATIO.heavy : RATIO.h264;
    const video = (info.vBitrate || (info.size * 8) / info.duration) * set[quality];
    const audio = info.hasAudio ? 128000 : 0;
    const bytes = ((video + audio) / 8) * outDur;
    // экономия считается от всего файла: обрезка тоже освобождает место
    return { bytes, source: info.size, saving: info.size > 0 ? Math.max(0, 1 - bytes / info.size) : 0 };
  }

  function fileUrl(p) {
    let s = String(p).replace(/\\/g, '/');
    if (!s.startsWith('/')) s = '/' + s;
    return 'file://' + encodeURI(s).replace(/[#?]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  }

  // Описание -> имя файла, допустимое в Windows. Пустая строка, если из описания имени не получилось.
  function safeFileName(title) {
    let s = String(title || '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .replace(/[<>:"/\\|?*]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    if (s.length > 120) s = s.slice(0, 120);
    s = s.trim().replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s.split('.')[0])) s = `_${s}`;
    return s;
  }

  const api = { fmtTime, parseTime, fmtSize, estimate, fileUrl, safeFileName };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Util = api;
})(typeof window !== 'undefined' ? window : globalThis);
