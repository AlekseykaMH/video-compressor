'use strict';
const test = require('node:test');
const assert = require('node:assert');
const U = require('../src/renderer/util');

test('fmtTime', () => {
  assert.equal(U.fmtTime(83.4), '1:23.4');
  assert.equal(U.fmtTime(3723, false), '1:02:03');
  assert.equal(U.fmtTime(0), '0:00.0');
  assert.equal(U.fmtTime(59.96), '1:00.0');
});

test('parseTime', () => {
  assert.equal(U.parseTime('1:23.5'), 83.5);
  assert.equal(U.parseTime('83'), 83);
  assert.equal(U.parseTime('1:02:03'), 3723);
  assert.equal(U.parseTime('0,5'), 0.5);
  assert.equal(U.parseTime('abc'), null);
  assert.equal(U.parseTime(''), null);
});

test('fmtSize', () => {
  assert.equal(U.fmtSize(512), '512 Б');
  assert.equal(U.fmtSize(1536), '1,50 КБ');
  assert.equal(U.fmtSize(1.84 * 1024 ** 3), '1,84 ГБ');
});

test('fileUrl экранирует спецсимволы и кириллицу', () => {
  assert.equal(U.fileUrl('C:\\Видео\\a #1.mp4'), 'file:///C:/%D0%92%D0%B8%D0%B4%D0%B5%D0%BE/a%20%231.mp4');
  assert.equal(U.fileUrl('/tmp/x y.mp4'), 'file:///tmp/x%20y.mp4');
});

test('safeFileName делает из описания допустимое имя файла', () => {
  assert.equal(U.safeFileName('Крутой откат на Мираже'), 'Крутой откат на Мираже');
  assert.equal(U.safeFileName('a/b:c*d?"e<f>g|h'), 'abcdefgh');
  assert.equal(U.safeFileName('  ...точки...  '), 'точки');
  assert.equal(U.safeFileName('CON'), '_CON');
  assert.equal(U.safeFileName('???'), '');
  assert.equal(U.safeFileName(''), '');
  assert.equal(U.safeFileName(undefined), '');
  assert.equal(U.safeFileName('😀 финал'), '😀 финал');
  assert.ok(U.safeFileName('x'.repeat(300)).length <= 120);
});

test('estimate: качество влияет на размер, обрезка уменьшает', () => {
  const info = { vcodec: 'h264', vBitrate: 20e6, size: 100e6, duration: 40, hasAudio: true };
  const hi = U.estimate(info, 40, 'high').bytes;
  const mid = U.estimate(info, 40, 'normal').bytes;
  const lo = U.estimate(info, 40, 'min').bytes;
  assert.ok(hi > mid && mid > lo);
  assert.ok(U.estimate(info, 20, 'normal').bytes < mid);
  assert.ok(U.estimate(info, 40, 'normal').saving > 0.5);
});
