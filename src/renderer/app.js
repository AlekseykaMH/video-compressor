'use strict';
const { fmtTime, parseTime, fmtSize, estimate, fileUrl, safeFileName } = window.Util;
// api (window.api) приходит из preload.js
const $ = (s, r = document) => r.querySelector(s);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const MIN_CLIP = 0.5; // минимальная длина фрагмента, сек

const S = { items: [], selId: null, settings: null, nvenc: false, saved: 0, counts: { running: 0, queued: 0 }, dragDepth: 0 };
let ed = null; // открытый редактор
let seq = 0;
const byId = (id) => S.items.find((i) => i.id === id);
const baseName = (p) => p.split(/[\\/]/).pop();

const QUALITIES = [
  ['high', 'Высокое', 'Почти не отличить от оригинала'],
  ['normal', 'Обычное', 'Хорошая картинка, лучший баланс'],
  ['min', 'Минимум', 'Заметно мягче, для архива'],
];

// ---------- добавление файлов ----------
const probeQueue = [];
let probing = 0;
function probeLater(fn) {
  probeQueue.push(fn);
  const next = () => {
    while (probing < 3 && probeQueue.length) {
      probing++;
      probeQueue.shift()().finally(() => { probing--; next(); });
    }
  };
  next();
}

async function addPaths(paths) {
  const files = await api.expand(paths);
  for (const p of files) {
    if (S.items.some((i) => i.path === p && i.state !== 'done' && i.state !== 'error')) continue;
    const item = { id: `v${++seq}-${Date.now().toString(36)}`, path: p, name: baseName(p), state: 'loading', percent: 0 };
    S.items.push(item);
    probeLater(() => loadItem(item));
  }
  renderList();
  renderRight();
  renderStatus();
}

async function loadItem(item) {
  const r = await api.probe(item.path);
  if (!byId(item.id)) return;
  if (!r.ok) {
    item.state = 'error';
    item.error = 'Не удалось прочитать файл: ' + r.error;
    item.unreadable = true;
  } else {
    item.info = r.info;
    item.start = 0;
    item.end = r.info.duration;
    item.quality = S.settings.quality || 'normal';
    item.deleteOriginal = !!S.settings.deleteByDefault;
    item.state = 'draft';
  }
  updateListEl(item);
  const cur = byId(S.selId);
  const earlier = cur && S.autoSel === S.selId && item.state === 'draft' && S.items.indexOf(item) < S.items.indexOf(cur);
  if (!S.selId || S.selId === item.id || earlier) select(item.id, true);
  else renderStatus();
  if (item.state === 'draft') {
    api.poster(item.id, item.path, item.info.duration).then((p) => {
      if (p && byId(item.id)) { item.poster = p; updateListEl(item); }
    });
  }
}

// ---------- список ----------
const listEls = new Map();

function savingPct(item) {
  const r = item.result;
  if (!r || !r.outSize || !r.inSize) return 0;
  return Math.round((1 - r.outSize / r.inSize) * 100); // от всего оригинала, вместе с обрезкой
}

function createListEl(item) {
  const el = document.createElement('div');
  el.className = 'it';
  el.tabIndex = 0;
  el.innerHTML = '<div class="th"><img alt="" hidden><em></em></div><div class="meta"><div class="nm"></div><div class="sub"><span class="sz"></span><span class="pill"></span></div><div class="bar" hidden><i></i></div></div><button class="rm" title="Убрать из списка">✕</button>';
  el.addEventListener('click', () => select(item.id, false));
  el.addEventListener('keydown', (e) => { if (e.key === 'Enter') select(item.id); });
  $('.rm', el).addEventListener('click', (e) => { e.stopPropagation(); removeItem(item.id); });
  return el;
}

function updateListEl(item) {
  let el = listEls.get(item.id);
  if (!el) { el = createListEl(item); listEls.set(item.id, el); }
  el.classList.toggle('sel', item.id === S.selId);
  $('.nm', el).textContent = (item.title && item.title.trim()) || item.name;
  $('.nm', el).title = item.path;
  const img = $('img', el);
  if (item.poster) { img.src = fileUrl(item.poster); img.hidden = false; } else img.hidden = true;
  $('em', el).textContent = item.info ? fmtTime(item.info.duration, false) : '';
  $('em', el).hidden = !item.info;
  $('.sz', el).textContent = item.info ? fmtSize(item.info.size) : '';
  const pill = $('.pill', el);
  pill.className = 'pill';
  let txt = '';
  switch (item.state) {
    case 'loading': txt = 'Читаю файл…'; break;
    case 'draft': txt = item.id === S.selId ? 'Редактируется' : 'Не отправлено'; break;
    case 'queued': txt = 'В очереди'; break;
    case 'running': txt = `Сжатие ${Math.floor(item.percent || 0)}%`; pill.classList.add('run'); break;
    case 'done': {
      if (item.result && item.result.kept) txt = 'Без изменений';
      else { const s = savingPct(item); txt = s > 0 ? `Готово −${s}%` : 'Готово'; }
      if (item.tg && item.tg.state === 'sent') txt += ' · ✈';
      pill.classList.add('ok');
      break;
    }
    case 'error': txt = 'Ошибка'; pill.classList.add('bad'); break;
    default: txt = '';
  }
  pill.textContent = txt;
  const bar = $('.bar', el);
  bar.hidden = item.state !== 'running';
  $('i', bar).style.width = `${item.percent || 0}%`;
  $('.rm', el).title = item.state === 'running' || item.state === 'queued' ? 'Отменить' : 'Убрать из списка';
}

function renderList() {
  const list = $('#list');
  const ids = new Set(S.items.map((i) => i.id));
  for (const [id, el] of listEls) if (!ids.has(id)) { el.remove(); listEls.delete(id); }
  S.items.forEach((item, idx) => {
    updateListEl(item);
    const el = listEls.get(item.id);
    if (list.children[idx] !== el) list.insertBefore(el, list.children[idx] || null);
  });
  const n = S.items.length;
  $('#count').textContent = n ? `· ${n} ${plural(n, 'файл', 'файла', 'файлов')}` : '';
}

function plural(n, a, b, c) {
  const m = n % 100;
  if (m >= 11 && m <= 14) return c;
  const d = n % 10;
  return d === 1 ? a : d >= 2 && d <= 4 ? b : c;
}

function select(id, auto = false) {
  const cur = byId(id);
  if (S.selId === id && cur && cur.state === 'draft' && ed && ed.item === cur) return;
  S.selId = id;
  S.autoSel = auto ? id : null; // выбрано программой, а не пользователем
  S.items.forEach(updateListEl);
  renderRight();
  renderStatus();
}

function nextDraftAfter(id) {
  const idx = S.items.findIndex((i) => i.id === id);
  const order = [...S.items.slice(idx + 1), ...S.items.slice(0, Math.max(0, idx))];
  return order.find((i) => i.state === 'draft' || i.state === 'loading') || null;
}

function removeItem(id) {
  const item = byId(id);
  if (!item) return;
  if (item.state === 'queued' || item.state === 'running') api.queueCancel(id);
  api.clearCache(id);
  const wasSel = S.selId === id;
  const next = wasSel ? nextDraftAfter(id) : null;
  S.items = S.items.filter((i) => i.id !== id);
  if (wasSel) S.selId = next ? next.id : null;
  renderList();
  renderRight();
  renderStatus();
}

// ---------- правая панель ----------
function renderRight() {
  teardownEditor();
  const right = $('#right');
  right.innerHTML = '';
  const item = byId(S.selId);
  if (!item) { renderEmpty(right); return; }
  if (item.state === 'draft') buildEditor(item, right);
  else buildCard(item, right);
}

function renderEmpty(right) {
  const frag = $('#tpl-empty').content.cloneNode(true);
  right.appendChild(frag);
  if (S.items.length) {
    $('.empty h1', right).textContent = 'Всё отправлено в работу';
    $('.empty p', right).textContent = 'Видео сжимаются в фоне. Перетащи ещё, чтобы добавить в очередь, или выбери видео слева.';
  }
  $('#empty-pick', right).addEventListener('click', pickFiles);
}

function buildCard(item, right) {
  const card = document.createElement('div');
  card.className = 'card';
  const h = document.createElement('h1');
  const nm = document.createElement('div');
  nm.className = 'nmx';
  nm.textContent = item.state === 'done' ? item.name : item.path;
  card.append(h, nm);
  const btns = document.createElement('div');
  btns.className = 'btns';
  const mk = (text, cls, fn) => { const b = document.createElement('button'); b.className = 'btn ' + cls; b.textContent = text; b.addEventListener('click', fn); return b; };
  const kv = (label, value, cls = '') => {
    const d = document.createElement('div'); d.className = 'kv';
    const s = document.createElement('small'); s.textContent = label;
    const b = document.createElement('b'); b.textContent = value; if (cls) b.className = cls;
    d.append(s, b); return d;
  };
  const note = (text, cls = 'note') => { const p = document.createElement('div'); p.className = cls; p.textContent = text; return p; };
  const backToEditor = () => { if (item.unreadable) return; api.queueCancel(item.id); item.state = 'draft'; updateListEl(item); renderRight(); };

  if (item.state === 'loading') {
    h.textContent = 'Читаю файл…';
    card.append(note('Определяю длительность, кодек и разрешение.'));
  } else if (item.state === 'queued') {
    h.textContent = 'Ждёт своей очереди';
    card.append(note(`Качество: ${QUALITIES.find((q) => q[0] === item.job.quality)[1]} · фрагмент ${fmtTime(item.job.start, false)} – ${fmtTime(item.job.end, false)}`));
    btns.append(mk('Вернуть в редактор', '', backToEditor), mk('Убрать', 'danger', () => removeItem(item.id)));
    card.append(btns);
  } else if (item.state === 'running') {
    h.textContent = 'Сжимается';
    const bar = document.createElement('div'); bar.className = 'bar';
    const i = document.createElement('i'); i.style.width = `${item.percent || 0}%`; bar.append(i);
    const row = document.createElement('div'); row.className = 'row2';
    row.append(kv('Готово', `${Math.floor(item.percent || 0)}%`),
      kv('Скорость', item.speed ? `${item.speed.toFixed(1).replace('.', ',')}×` : '—'),
      kv('Осталось', item.eta != null ? '~' + fmtTime(item.eta, false) : '—'),
      kv('Чем жмём', item.encoder === 'nvenc' ? 'Видеокарта NVIDIA' : 'Процессор'));
    card.append(bar, row);
    if (item.note) card.append(note(item.note));
    btns.append(mk('Отменить и вернуть в редактор', '', backToEditor));
    card.append(btns);
  } else if (item.state === 'done') {
    const r = item.result || {};
    h.textContent = r.kept ? 'Оригинал оставлен' : 'Готово';
    const row = document.createElement('div'); row.className = 'row2';
    row.append(kv('Было', fmtSize(r.inSize)), kv('Стало', fmtSize(r.outSize)));
    const s = savingPct(item);
    if (!r.kept && s > 0) row.append(kv('Экономия', `${s}%`, 'ok'));
    card.append(row);
    if (r.outPath) card.append(note(`Сохранено: ${r.outPath}`));
    if (!r.kept) card.append(note(r.originalDeleted ? (r.trashMode === 'permanent' ? 'Оригинал удалён.' : 'Оригинал перемещён в корзину.') : 'Оригинал не тронут.'));
    if (r.note) card.append(note(r.note));
    if (item.tg) {
      const t = item.tg;
      const text = t.state === 'sent' ? '✈ Отправлено в Telegram'
        : t.state === 'failed' ? `✈ Не отправлено в Telegram: ${t.error}`
          : `✈ Отправляется в Telegram…${t.error ? ' (' + t.error + ')' : ''}`;
      card.append(note(text, `tgline ${t.state === 'sent' ? 'ok' : t.state === 'failed' ? 'bad' : 'wait'}`));
    }
    if (r.outPath) btns.append(mk('Показать в папке', 'primary', () => api.showInFolder(r.outPath)));
    btns.append(mk('Убрать из списка', '', () => removeItem(item.id)));
    card.append(btns);
  } else if (item.state === 'error') {
    h.textContent = 'Не получилось';
    card.append(note(item.error || 'Неизвестная ошибка', 'err'));
    card.append(note(item.unreadable ? 'Файл не тронут.' : 'Оригинал не тронут.'));
    if (!item.unreadable) {
      btns.append(mk('Повторить', 'primary', () => { if (item.job) { item.state = 'queued'; item.percent = 0; api.queueAdd(item.job); updateListEl(item); renderRight(); } }));
      btns.append(mk('Вернуть в редактор', '', backToEditor));
    }
    btns.append(mk('Убрать из списка', '', () => removeItem(item.id)));
    card.append(btns);
  }
  right.appendChild(card);
}

// ---------- редактор ----------
function teardownEditor() {
  if (!ed) return;
  cancelAnimationFrame(ed.raf);
  if (ed.teardown) ed.teardown();
  const old = ed;
  ed = null;
  try { old.f.video.pause(); old.f.video.removeAttribute('src'); old.f.video.load(); } catch (_) { /* ignore */ }
  if (old.proxyBusy) api.stopProxy(old.item.id);
}

function buildEditor(item, right) {
  right.appendChild($('#tpl-editor').content.cloneNode(true));
  const f = {};
  right.querySelectorAll('[data-f]').forEach((n) => { f[n.dataset.f] = n; });
  const E = { item, f, dur: item.info.duration, raf: 0, drag: null, proxyBusy: false, proxyTried: false };
  ed = E;
  const info = item.info;

  f.name.textContent = item.name;
  f.name.title = item.path;
  f.meta.textContent = [`${info.width}×${info.height}`, info.fps ? `${Math.round(info.fps * 10) / 10} fps` : null,
    (info.vcodec || '').toUpperCase(), fmtSize(info.size), fmtTime(info.duration, false)].filter(Boolean).join(' · ');
  f.qnote.textContent = S.nvenc && S.settings.useGpu ? 'видеокарта NVIDIA · H.265 (NVENC)' : 'процессор · H.265';

  // качество
  QUALITIES.forEach(([key, title, desc]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'qc'; b.dataset.q = key;
    b.innerHTML = '<b></b><em></em><small></small>';
    $('b', b).textContent = title;
    b.dataset.desc = desc;
    b.addEventListener('click', () => { item.quality = key; api.setSettings({ quality: key }); S.settings.quality = key; update(); });
    f.qs.appendChild(b);
  });

  if (item.sendTelegram === undefined) item.sendTelegram = true;
  f.tgBox.hidden = !S.settings.tgEnabled;
  f.tgChk.checked = item.sendTelegram;
  f.tgChk.addEventListener('change', () => { item.sendTelegram = f.tgChk.checked; updateTitleHint(); });
  function updateTitleHint() {
    const safe = safeFileName(item.title);
    if (!item.title || !item.title.trim()) f.titleHint.textContent = 'Если оставить пустым, файл сохранится под прежним названием.';
    else if (!safe) f.titleHint.textContent = 'Из этого текста не получается имя файла, останется прежнее название. В Telegram текст уйдёт как есть.';
    else f.titleHint.textContent = `Файл: «${safe}.mp4»${S.settings.tgEnabled && item.sendTelegram !== false ? ' · этот же текст уйдёт в Telegram' : ''}`;
  }
  f.title.value = item.title || '';
  f.title.addEventListener('input', () => { item.title = f.title.value; updateTitleHint(); updateListEl(item); });
  updateTitleHint();
  f.del.checked = item.deleteOriginal;
  f.del.addEventListener('change', () => { item.deleteOriginal = f.del.checked; });

  const video = f.video;
  const pos = (t) => (t / E.dur) * f.tl.clientWidth;
  const outDur = () => item.end - item.start;

  function update() {
    const W = f.tl.clientWidth;
    const a = pos(item.start), b = pos(item.end);
    f.hdL.style.left = `${a}px`; f.hdR.style.left = `${b}px`;
    f.dimL.style.left = '0'; f.dimL.style.width = `${a}px`;
    f.dimR.style.left = `${b}px`; f.dimR.style.width = `${Math.max(0, W - b)}px`;
    f.selBox.style.left = `${a}px`; f.selBox.style.width = `${Math.max(0, b - a)}px`;
    f.lblL.textContent = fmtTime(item.start); f.lblR.textContent = fmtTime(item.end);
    f.lblL.style.left = '-4px';
    f.lblR.style.left = 'auto'; f.lblR.style.right = '-4px';
    if (document.activeElement !== f.inStart) f.inStart.value = fmtTime(item.start);
    if (document.activeElement !== f.inEnd) f.inEnd.value = fmtTime(item.end);
    const cut = E.dur - outDur();
    f.res.innerHTML = cut < 0.05
      ? `Без обрезки · <b>${fmtTime(E.dur, false)}</b>`
      : `Останется <b>${fmtTime(outDur(), false)}</b> из ${fmtTime(E.dur, false)} · обрезано ${fmtTime(cut, false)}`;
    f.qs.querySelectorAll('.qc').forEach((c) => {
      const est = estimate(info, outDur(), c.dataset.q);
      c.classList.toggle('on', c.dataset.q === item.quality);
      $('em', c).textContent = `~ ${fmtSize(est.bytes)}`;
      const pct = Math.round(est.saving * 100);
      $('small', c).textContent = `${c.dataset.desc}. ${pct >= 3 ? `Экономия ~${pct}%` : 'Почти не уменьшится'}`;
    });
    drawPlayhead();
  }

  function drawPlayhead() {
    f.ph.style.left = `${pos(clamp(video.currentTime || 0, 0, E.dur))}px`;
    f.time.textContent = `${fmtTime(video.currentTime || 0)} / ${fmtTime(E.dur, false)}`;
  }

  function seek(t) {
    t = clamp(t, 0, E.dur);
    try { video.currentTime = t; } catch (_) { /* ещё не готово */ }
    f.ph.style.left = `${pos(t)}px`;
    f.time.textContent = `${fmtTime(t)} / ${fmtTime(E.dur, false)}`;
  }
  E.seek = seek;

  // плеер
  function loop() {
    if (!video.paused) {
      if (video.currentTime >= item.end - 0.03) { video.pause(); seek(item.end); }
      drawPlayhead();
      E.raf = requestAnimationFrame(loop);
    }
  }
  function togglePlay() {
    if (video.paused) {
      if (video.currentTime < item.start - 0.05 || video.currentTime >= item.end - 0.1) seek(item.start);
      video.play().catch(() => {});
    } else video.pause();
  }
  E.togglePlay = togglePlay;
  video.addEventListener('play', () => { f.play.textContent = '⏸'; f.player.classList.remove('paused'); cancelAnimationFrame(E.raf); E.raf = requestAnimationFrame(loop); });
  video.addEventListener('pause', () => { f.play.textContent = '▶'; f.player.classList.add('paused'); drawPlayhead(); });
  video.addEventListener('seeked', drawPlayhead);
  video.addEventListener('click', togglePlay);
  video.addEventListener('dblclick', (e) => e.preventDefault());
  f.play.addEventListener('click', togglePlay);
  f.toStart.addEventListener('click', () => seek(item.start));
  f.toEnd.addEventListener('click', () => seek(item.end));
  f.speed.addEventListener('change', () => { video.playbackRate = parseFloat(f.speed.value); });
  f.mute.addEventListener('click', () => { video.muted = !video.muted; f.mute.textContent = video.muted ? '🔇' : '🔊'; });
  f.player.classList.add('paused');
  f.play.textContent = '▶';

  // формат не поддерживается плеером -> делаем лёгкую копию для просмотра
  function showMsg(text) { f.pmsg.hidden = !text; f.pmsg.textContent = text || ''; }
  E.showMsg = showMsg;
  async function startProxy() {
    if (E.proxyTried) return;
    E.proxyTried = true;
    if (item.proxyPath) { useProxy(item.proxyPath); return; }
    E.proxyBusy = true;
    showMsg('Плеер не открывает этот формат напрямую. Готовлю превью: 0%');
    const out = await api.proxy(item.id, item.path, E.dur);
    E.proxyBusy = false;
    if (ed !== E) return;
    if (out) { item.proxyPath = out; useProxy(out); }
    else showMsg('Превью подготовить не удалось. Обрезать можно по ленте кадров и по времени.');
  }
  function useProxy(p) {
    const t = video.currentTime || item.start;
    showMsg('');
    video.src = fileUrl(p);
    video.addEventListener('loadedmetadata', () => seek(t), { once: true });
  }
  E.proxyProgress = (pct) => { if (E.proxyBusy) showMsg(`Плеер не открывает этот формат напрямую. Готовлю превью: ${Math.floor(pct)}%`); };
  video.addEventListener('error', () => {
    if (ed !== E) return; // событие от очистки src при закрытии редактора
    if (!E.proxyTried) startProxy();
    else if (!E.proxyBusy) showMsg('Превью не воспроизводится. Обрезать можно по ленте кадров и по времени.');
  });
  video.addEventListener('loadedmetadata', () => { if (!E.proxyTried && video.videoWidth === 0) startProxy(); else seek(item.start); }, { once: true });
  if (item.proxyPath) { E.proxyTried = true; video.src = fileUrl(item.proxyPath); } else video.src = fileUrl(item.path);

  // лента кадров
  function renderStrip(arr) {
    f.strip.innerHTML = '';
    (arr || new Array(16).fill(null)).forEach((p) => {
      const i = document.createElement('i');
      if (p) i.style.backgroundImage = `url("${fileUrl(p)}")`;
      f.strip.appendChild(i);
    });
  }
  renderStrip(item.strip);
  if (!item.strip) {
    api.strip(item.id, item.path, E.dur, 16).then((arr) => { item.strip = arr; if (ed === E) renderStrip(arr); });
  }

  // перетаскивание ползунков и маркера
  const tFromX = (x) => { const r = f.tl.getBoundingClientRect(); return clamp((x - r.left) / r.width, 0, 1) * E.dur; };
  function bindDrag(el, kind) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      E.drag = kind;
      if (!video.paused) video.pause();
      move(e);
    });
    el.addEventListener('pointermove', (e) => { if (E.drag === kind) move(e); });
    const end = () => { if (E.drag === kind) E.drag = null; };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    function move(e) {
      const t = tFromX(e.clientX);
      if (kind === 'start') { item.start = clamp(t, 0, item.end - MIN_CLIP); seek(item.start); }
      else if (kind === 'end') { item.end = clamp(t, item.start + MIN_CLIP, E.dur); seek(item.end); }
      else seek(t);
      update();
    }
  }
  bindDrag(f.hdL, 'start');
  bindDrag(f.hdR, 'end');
  bindDrag(f.strip, 'seek');

  // кнопки и поля времени
  const setStart = (t) => { item.start = clamp(t, 0, item.end - MIN_CLIP); update(); };
  const setEnd = (t) => { item.end = clamp(t, item.start + MIN_CLIP, E.dur); update(); };
  E.markIn = () => setStart(video.currentTime);
  E.markOut = () => setEnd(video.currentTime);
  f.setIn.addEventListener('click', E.markIn);
  f.setOut.addEventListener('click', E.markOut);
  const bindInput = (inp, isStart) => {
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); if (e.key === 'Escape') { inp.value = fmtTime(isStart ? item.start : item.end); inp.blur(); } });
    inp.addEventListener('change', () => {
      const t = parseTime(inp.value);
      inp.classList.toggle('bad', t === null);
      if (t === null) { setTimeout(() => { inp.classList.remove('bad'); inp.value = fmtTime(isStart ? item.start : item.end); }, 700); return; }
      if (isStart) { setStart(t); seek(item.start); } else { setEnd(t); seek(item.end); }
    });
    inp.addEventListener('blur', update);
  };
  bindInput(f.inStart, true);
  bindInput(f.inEnd, false);

  // удалить без сохранения
  function resetDeleteBox() {
    f.delBox.innerHTML = '';
    const b = document.createElement('button');
    b.className = 'btn danger'; b.textContent = '🗑 Удалить без сохранения';
    b.addEventListener('click', askDelete);
    f.delBox.appendChild(b);
  }
  function askDelete() {
    f.delBox.innerHTML = '';
    const q = document.createElement('span');
    q.className = 'q';
    q.textContent = S.settings.trashMode === 'permanent' ? 'Удалить файл насовсем?' : 'Переместить файл в корзину?';
    const yes = document.createElement('button'); yes.className = 'btn danger'; yes.textContent = 'Да, удалить';
    const no = document.createElement('button'); no.className = 'btn'; no.textContent = 'Отмена';
    no.addEventListener('click', resetDeleteBox);
    yes.addEventListener('click', async () => {
      yes.disabled = true;
      const r = await api.removeFile(item.path);
      if (r.ok) removeItem(item.id);
      else { q.textContent = 'Не удалось удалить: ' + r.error; yes.hidden = true; }
    });
    f.delBox.append(q, yes, no);
    yes.focus();
  }
  E.resetDeleteBox = resetDeleteBox;
  resetDeleteBox();

  // сохранить
  f.save.addEventListener('click', () => {
    const job = {
      id: item.id, path: item.path, start: item.start, end: item.end, duration: E.dur,
      quality: item.quality, deleteOriginal: item.deleteOriginal, sendTelegram: item.sendTelegram !== false, title: (item.title || '').trim(), info: Object.assign({}, info),
    };
    item.job = job;
    item.state = 'queued';
    item.percent = 0;
    api.queueAdd(job);
    const next = nextDraftAfter(item.id);
    S.selId = next ? next.id : null;
    S.items.forEach(updateListEl);
    renderRight();
    renderStatus();
  });

  update();
  window.addEventListener('resize', update, { passive: true });
  E.teardown = () => window.removeEventListener('resize', update);
}

// ---------- настройки ----------
function toggle(el, v) { el.setAttribute('aria-checked', v ? 'true' : 'false'); }
function isOn(el) { return el.getAttribute('aria-checked') === 'true'; }

function openSettings() {
  const s = S.settings;
  $('#set-dir').textContent = s.outputDir;
  $('#set-dir').title = s.outputDir;
  $('#set-dir').dataset.value = s.outputDir;
  toggle($('#set-gpu'), S.nvenc && s.useGpu);
  $('#set-gpu').disabled = !S.nvenc;
  $('#set-gpu-note').textContent = S.nvenc
    ? 'Видеокарта NVIDIA найдена, NVENC HEVC в разы быстрее процессора'
    : 'Видеокарта NVIDIA с NVENC не найдена, будет использоваться процессор';
  $('#set-conc').value = String(s.concurrency);
  $('#set-trash').value = s.trashMode;
  toggle($('#set-del'), s.deleteByDefault);
  toggle($('#set-notify'), s.notify);
  setTgEnabledUi(!!s.tgEnabled);
  $('#tg-token').value = s.tgToken || '';
  $('#tg-token').type = 'password';
  $('#tg-eye').textContent = 'Показать';
  $('#tg-chat').value = s.tgChat || '';
  $('#tg-caption').value = s.tgCaption || '{name}';
  toggle($('#tg-auto'), s.tgAutostart !== false);
  $('#tg-api').value = s.tgApiBase || '';
  toggle($('#tg-local'), s.tgLocalServer !== false);
  $('#tg-apiid').value = s.tgApiId || '';
  $('#tg-apihash').value = s.tgApiHash || '';
  $('#tg-adv').open = !(s.tgApiId && s.tgApiHash) && !!s.tgEnabled;
  toggle($('#upd-auto'), s.updAuto !== false);
  $('#upd-token').value = s.updToken || '';
  $('#upd-token').type = 'password';
  $('#upd-eye').textContent = 'Показать';
  showTgMsg('');
  selectTab('general');
  refreshTg();
  $('#ov-settings').hidden = false;
  $('#set-ok').focus();
}
function closeSettings() { $('#ov-settings').hidden = true; }

// ---------- Telegram ----------
function tgFields() {
  return {
    tgEnabled: isOn($('#tg-enabled')), tgToken: $('#tg-token').value.trim(), tgChat: $('#tg-chat').value.trim(),
    tgCaption: $('#tg-caption').value || '{name}', tgAutostart: isOn($('#tg-auto')), tgApiBase: $('#tg-api').value.trim(),
    tgLocalServer: isOn($('#tg-local')), tgApiId: $('#tg-apiid').value.trim(), tgApiHash: $('#tg-apihash').value.trim(),
  };
}
function showTgMsg(text, kind) {
  const m = $('#tg-msg');
  m.hidden = !text;
  m.textContent = text || '';
  m.className = `tgmsg ${kind || ''}`;
}
function setTgEnabledUi(on) { toggle($('#tg-enabled'), on); $('#tg-fields').classList.toggle('off', !on); }
async function refreshTg() { S.tg = await api.tgStatus(); renderTg(); renderStatus(); }

function renderTg() {
  const t = S.tg;
  if (!t) return;
  let cls = '';
  let txt;
  if (t.running) {
    if (t.state === 'error') { cls = 'warn'; txt = `Бот работает, но не может отправить: ${t.error || 'ошибка'}`; }
    else {
      cls = 'on';
      const api = t.api === 'local' ? 'локальный сервер, до 2 ГБ' : t.api === 'custom' ? 'свой сервер' : 'обычный Bot API, до 50 МБ';
      txt = ['Бот работает', t.username, api, t.pending ? `в очереди: ${t.pending}` : null, `отправлено: ${t.sent}`].filter(Boolean).join(' · ');
    }
  } else {
    txt = `Бот остановлен${t.startError ? ` · ${t.startError}` : ''}`;
    if (t.startError) cls = 'warn';
  }
  $('#tg-dot').className = `dot ${cls}`;
  $('#tg-state').textContent = txt;
  $('#tg-start').textContent = t.running ? 'Остановить бота' : 'Запустить бота';
  $('#tg-start').classList.toggle('primary', !t.running);
  const r = $('#tg-retry');
  r.hidden = !t.failed;
  r.textContent = `Повторить неотправленные (${t.failed})`;
  $('#tg-dir').textContent = t.dir ? `Бот создан в папке: ${t.dir}` : 'Папка бота (telegram-bot) появится внутри папки программы, когда включишь отправку и нажмёшь «Готово».';
}

function renderTgBar() {
  const sb = $('#st-tg');
  const t = S.tg;
  if (!S.settings || !S.settings.tgEnabled || !t) { sb.textContent = ''; sb.className = ''; return; }
  if (t.running) {
    sb.className = t.state === 'error' ? 'warn' : 'on';
    sb.textContent = t.state === 'error' ? '✈ Бот: ошибка отправки' : `✈ Бот работает${t.pending ? ` · в очереди: ${t.pending}` : ''}`;
  } else { sb.className = ''; sb.textContent = '✈ Бот остановлен'; }
}

function selectTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== name; });
  if (name === 'tg') refreshTg();
  if (name === 'upd') { renderUpd(); api.updState().then((st) => { S.upd = st; renderUpd(); }); }
}

async function applySettings() {
  S.settings = await api.setSettings({
    outputDir: $('#set-dir').dataset.value,
    useGpu: S.nvenc ? isOn($('#set-gpu')) : S.settings.useGpu,
    concurrency: parseInt($('#set-conc').value, 10),
    trashMode: $('#set-trash').value,
    deleteByDefault: isOn($('#set-del')),
    notify: isOn($('#set-notify')),
    updAuto: isOn($('#upd-auto')),
    updToken: $('#upd-token').value.trim(),
    ...tgFields(),
  });
  closeSettings();
  if (ed) ed.f.tgBox.hidden = !S.settings.tgEnabled;
  refreshTg();
  renderStatus();
  if (ed) ed.f.qnote.textContent = S.nvenc && S.settings.useGpu ? 'видеокарта NVIDIA · H.265 (NVENC)' : 'процессор · H.265';
}

// ---------- статус ----------
function renderStatus() {
  const c = S.counts;
  $('#st-counts').innerHTML = `Сжимается: <b>${c.running}</b> · в очереди: <b>${c.queued}</b>`;
  const dir = S.settings ? S.settings.outputDir : '';
  $('#st-folder').textContent = `Папка: ${dir}`;
  const g = $('#st-gpu');
  if (S.nvenc && S.settings && S.settings.useGpu) { g.className = 'on'; g.textContent = 'NVIDIA NVENC HEVC активен'; }
  else if (S.nvenc) { g.className = ''; g.textContent = 'Кодирование на процессоре'; }
  else { g.className = 'off'; g.textContent = 'Видеокарта NVIDIA не найдена, кодирование на процессоре'; }
  $('#saved').textContent = fmtSize(S.saved);
  renderTgBar();
}

async function pickFiles() {
  const files = await api.pickFiles();
  if (files.length) addPaths(files);
}

// ---------- события ----------
api.on('job:update', (u) => {
  const item = byId(u.id);
  if (!item) return;
  if (u.state === 'canceled') {
    if (item.state !== 'draft') { item.state = 'draft'; }
    updateListEl(item);
    if (S.selId === item.id || !S.selId) { S.selId = item.id; renderRight(); }
    renderStatus();
    return;
  }
  item.state = u.state;
  for (const k of ['percent', 'speed', 'eta', 'encoder', 'note', 'error']) if (u[k] !== undefined) item[k] = u[k];
  if (u.state === 'queued') { item.note = ''; item.error = ''; }
  if (u.state === 'done') item.result = { inSize: u.inSize, outSize: u.outSize, outPath: u.outPath, kept: u.kept, originalDeleted: u.originalDeleted, trashMode: u.trashMode, note: u.note };
  updateListEl(item);
  if (S.selId === item.id) renderRight();
});
api.on('counts', (c) => { S.counts = c; renderStatus(); });
api.on('stats', (s) => { S.saved = s.saved; renderStatus(); });
api.on('proxy:progress', ({ id, percent }) => { if (ed && ed.item.id === id) ed.proxyProgress(percent); });
api.on('files:open', (paths) => addPaths(paths));
api.on('tg:status', (t) => { S.tg = t; renderTg(); renderStatus(); });
api.on('tg:job', (p) => {
  const it = byId(p.id);
  if (!it) return;
  it.tg = p;
  updateListEl(it);
  if (it.state === 'done' && S.selId === it.id) renderRight();
});

// перетаскивание файлов в окно
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); S.dragDepth++; $('#app').classList.add('drag'); });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; S.dragDepth = Math.max(0, S.dragDepth - 1); if (!S.dragDepth) $('#app').classList.remove('drag'); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  S.dragDepth = 0;
  $('#app').classList.remove('drag');
  const paths = [...e.dataTransfer.files].map((f) => api.pathForFile(f)).filter(Boolean);
  if (paths.length) addPaths(paths);
});

// горячие клавиши
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!$('#ov-update').hidden && S.upd && S.upd.phase !== 'ready') { updLater(); return; }
    if (!$('#ov-settings').hidden) { closeSettings(); return; }
    if (ed) ed.resetDeleteBox();
    return;
  }
  const t = e.target;
  if (!ed || !$('#ov-settings').hidden || (t && ['INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName) && t.type !== 'checkbox')) return;
  const v = ed.f.video;
  const step = e.shiftKey ? 5 : 1;
  switch (e.code) {
    case 'Space': e.preventDefault(); ed.togglePlay(); break;
    case 'KeyI': ed.markIn(); break;
    case 'KeyO': ed.markOut(); break;
    case 'ArrowLeft': e.preventDefault(); ed.seek(v.currentTime - step); break;
    case 'ArrowRight': e.preventDefault(); ed.seek(v.currentTime + step); break;
    case 'Comma': ed.seek(v.currentTime - 1 / (ed.item.info.fps || 30)); break;
    case 'Period': ed.seek(v.currentTime + 1 / (ed.item.info.fps || 30)); break;
    default:
  }
});

// кнопки
$('#btn-add').addEventListener('click', pickFiles);
$('#drop-mini').addEventListener('click', pickFiles);
$('#btn-settings').addEventListener('click', openSettings);
$('#st-folder').addEventListener('click', () => api.openFolder(S.settings.outputDir));
$('#set-x').addEventListener('click', closeSettings);
$('#set-cancel').addEventListener('click', closeSettings);
$('#set-ok').addEventListener('click', applySettings);
$('#set-pick').addEventListener('click', async () => {
  const d = await api.pickFolder();
  if (d) { $('#set-dir').textContent = d; $('#set-dir').title = d; $('#set-dir').dataset.value = d; }
});
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => selectTab(b.dataset.tab)));
$('#tg-enabled').addEventListener('click', () => setTgEnabledUi(!isOn($('#tg-enabled'))));
$('#tg-auto').addEventListener('click', () => toggle($('#tg-auto'), !isOn($('#tg-auto'))));
$('#tg-eye').addEventListener('click', () => {
  const show = $('#tg-token').type === 'password';
  $('#tg-token').type = show ? 'text' : 'password';
  $('#tg-eye').textContent = show ? 'Скрыть' : 'Показать';
});
$('#tg-test').addEventListener('click', async () => {
  const f = tgFields();
  const btn = $('#tg-test');
  btn.disabled = true;
  showTgMsg(f.tgLocalServer && f.tgApiId && f.tgApiHash && !f.tgApiBase ? 'Проверяю подключение (запускаю локальный сервер Bot API, это может занять несколько секунд)…' : 'Проверяю подключение…');
  const r = await api.tgTest({ token: f.tgToken, chat: f.tgChat, apiBase: f.tgApiBase, localServer: f.tgLocalServer, apiId: f.tgApiId, apiHash: f.tgApiHash });
  btn.disabled = false;
  if (r.ok) showTgMsg(`Всё в порядке: бот ${r.botName}, канал «${r.chatTitle}». В канал отправлено тестовое сообщение.`, 'ok');
  else showTgMsg(r.error, 'bad');
});
$('#tg-start').addEventListener('click', async () => {
  const btn = $('#tg-start');
  btn.disabled = true;
  try {
    if (S.tg && S.tg.running) { await api.tgStop(); showTgMsg('Бот остановлен. Видео будут ждать в очереди до следующего запуска.', ''); }
    else {
      setTgEnabledUi(true);
      S.settings = await api.setSettings({ ...tgFields(), tgEnabled: true });
      const r = await api.tgStart();
      if (!r.ok) showTgMsg(`Не удалось запустить бота: ${r.error}`, 'bad');
      else showTgMsg('Запускаю бота…', '');
      setTimeout(refreshTg, 1500);
    }
    await refreshTg();
  } finally { btn.disabled = false; }
});
$('#tg-folder').addEventListener('click', async () => {
  S.settings = await api.setSettings(tgFields());
  const err = await api.tgOpenFolder();
  if (err) showTgMsg(`Не удалось открыть папку: ${err}`, 'bad');
  refreshTg();
});
$('#tg-retry').addEventListener('click', async () => {
  const n = await api.tgRetry();
  showTgMsg(n ? `Отправляю заново: ${n}` : 'Нечего повторять', n ? 'ok' : '');
  refreshTg();
});

['#set-gpu', '#set-del', '#set-notify'].forEach((sel) => $(sel).addEventListener('click', () => toggle($(sel), !isOn($(sel)))));
$('#ov-settings').addEventListener('mousedown', (e) => { if (e.target === $('#ov-settings')) closeSettings(); });

// ---------- обновления ----------
const UPD_TEXT = {
  idle: 'Ещё не проверялось', checking: 'Проверяю…', uptodate: 'У тебя последняя версия',
};
function updBusyWarning() { return S.counts.running + S.counts.queued > 0 ? ' Сейчас идёт сжатие: если обновиться, оно прервётся (оригиналы останутся на месте).' : ''; }

function renderUpd() {
  const u = S.upd;
  if (!u) return;
  // вкладка в настройках
  $('#upd-ver').textContent = `Версия ${u.current || ''}${u.checkedAt ? ` · проверено в ${new Date(u.checkedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}` : ''}`;
  let cls = ''; let txt = UPD_TEXT[u.phase] || '';
  if (u.phase === 'available') { cls = 'warn'; txt = `Доступна версия ${u.latest}`; }
  else if (u.phase === 'downloading') { cls = 'warn'; txt = `Скачиваю версию ${u.latest}… ${u.percent || 0}%`; }
  else if (u.phase === 'ready') { cls = 'warn'; txt = `Устанавливаю версию ${u.latest}…`; }
  else if (u.phase === 'error') { cls = 'warn'; txt = u.error || 'Ошибка проверки'; }
  else if (u.phase === 'uptodate') cls = 'on';
  $('#upd-dot').className = `dot ${cls}`;
  $('#upd-state').textContent = txt;
  const ib = $('#upd-install');
  ib.hidden = !(u.phase === 'available' || (u.phase === 'error' && u.latest && u.current !== u.latest));
  ib.textContent = u.canInstall ? `Обновить до ${u.latest}` : 'Открыть страницу загрузки';
  $('#upd-check').disabled = ['checking', 'downloading', 'ready'].includes(u.phase);

  // всплывающее окно
  const ov = $('#ov-update');
  const downloading = u.phase === 'downloading' || u.phase === 'ready';
  if (downloading) S.updModal = true;
  ov.hidden = !S.updModal;
  if (!S.updModal) return;
  const later = $('#um-later'); const now = $('#um-now');
  $('#um-pbar').hidden = !downloading;
  $('#um-err').hidden = u.phase !== 'error';
  now.hidden = false; later.hidden = false; now.disabled = false;
  if (downloading) {
    $('#um-title').textContent = u.auto ? 'Обновление при запуске' : 'Обновление';
    $('#um-text').textContent = u.phase === 'ready' ? `Устанавливаю версию ${u.latest}. Программа перезапустится сама.` : `Скачиваю версию ${u.latest}… ${u.percent || 0}%`;
    $('#um-bar').style.width = `${u.percent || 0}%`;
    now.hidden = true;
    later.textContent = u.auto ? 'Пропустить' : 'Отмена';
    later.hidden = u.phase === 'ready';
  } else if (u.phase === 'error') {
    $('#um-title').textContent = 'Не удалось обновиться';
    $('#um-text').textContent = '';
    $('#um-err').textContent = u.error;
    later.textContent = 'Закрыть';
    now.textContent = 'Повторить';
    now.hidden = !u.latest;
  } else {
    $('#um-title').textContent = 'Доступна новая версия';
    $('#um-text').textContent = `Вышла версия ${u.latest} (у тебя ${u.current}). ${u.canInstall ? 'Программа скачает обновление, установит его и сама перезапустится.' : 'Эта копия запущена без установщика, поэтому обновить её нужно вручную: скачай новую версию на странице релиза.'}${updBusyWarning()}`;
    later.textContent = 'Позже';
    now.textContent = u.canInstall ? 'Обновить сейчас' : 'Открыть страницу загрузки';
  }
}
async function updInstall() {
  const r = await api.updInstall();
  if (r && r.manual) S.updModal = false;
  renderUpd();
}
function updLater() {
  const u = S.upd || {};
  if (u.phase === 'downloading') api.updCancel(); else api.updDismiss();
  S.updModal = false;
  renderUpd();
}
api.on('upd:state', (st) => { S.upd = st; renderUpd(); });
api.on('upd:popup', (st) => { S.upd = st; S.updModal = true; renderUpd(); });
$('#um-now').addEventListener('click', updInstall);
$('#um-later').addEventListener('click', updLater);
$('#upd-install').addEventListener('click', () => { S.updModal = true; updInstall(); });
$('#upd-check').addEventListener('click', async () => {
  S.settings = await api.setSettings({ updToken: $('#upd-token').value.trim(), updAuto: isOn($('#upd-auto')) });
  S.upd = await api.updCheck();
  renderUpd();
});
$('#upd-auto').addEventListener('click', () => toggle($('#upd-auto'), !isOn($('#upd-auto'))));
$('#tg-local').addEventListener('click', () => toggle($('#tg-local'), !isOn($('#tg-local'))));
$('#upd-eye').addEventListener('click', () => {
  const show = $('#upd-token').type === 'password';
  $('#upd-token').type = show ? 'text' : 'password';
  $('#upd-eye').textContent = show ? 'Скрыть' : 'Показать';
});

(async function init() {
  S.settings = await api.getSettings();
  const sys = await api.systemInfo();
  S.nvenc = sys.nvenc;
  S.counts = sys.counts;
  S.saved = (await api.getStats()).saved;
  S.tg = await api.tgStatus();
  S.upd = await api.updState();
  renderUpd();
  renderList();
  renderRight();
  renderStatus();
})();
