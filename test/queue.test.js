'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const ffmpeg = require('../src/main/ffmpeg');
const { JobQueue } = require('../src/main/queue');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-test-'));
const src = path.join(tmp, 'тест видео.mp4'); // кириллица и пробел в имени
const outDir = path.join(tmp, 'out');

test.before(() => {
  execFileSync(ffmpeg.ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30:d=6',
    '-f', 'lavfi', '-i', 'sine=f=440:d=6', '-c:v', 'libx264', '-b:v', '6M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '320k', src]);
});
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function makeQueue(settings) {
  const removed = [];
  const q = new JobQueue({
    ffmpeg,
    getSettings: () => Object.assign({ outputDir: outDir, useGpu: false, concurrency: 2, trashMode: 'permanent' }, settings),
    removeFile: async (p) => { removed.push(p); fs.unlinkSync(p); },
  });
  const events = [];
  q.on('update', (u) => events.push(u));
  return { q, events, removed };
}
const waitDone = (q, id) => new Promise((res) => {
  q.on('update', (u) => { if (u.id === id && ['done', 'error', 'canceled'].includes(u.state)) res(u); });
});

test('probe читает параметры файла', async () => {
  const info = await ffmpeg.probe(src);
  assert.equal(info.width, 1280);
  assert.equal(info.height, 720);
  assert.ok(Math.abs(info.duration - 6) < 0.3);
  assert.equal(info.hasAudio, true);
  assert.equal(info.vcodec, 'h264');
});

test('buildArgs: NVENC и x265, обрезка, 10 бит, аудио', () => {
  const info = { duration: 100, tenBit: false, hasAudio: true, aCodec: 'aac', aBitrate: 128000, aChannels: 2 };
  const a = ffmpeg.buildArgs({ input: 'in.mp4', output: 'o', start: 5, end: 50, info, quality: 'high', encoder: 'nvenc' });
  assert.ok(a.join(' ').includes('-ss 5.000 -i in.mp4 -t 45.000'));
  assert.ok(a.join(' ').includes('-c:v hevc_nvenc'));
  assert.ok(a.join(' ').includes('-cq 23'));
  assert.ok(a.join(' ').includes('-c:a copy'));
  const b = ffmpeg.buildArgs({ input: 'in.mp4', output: 'o', start: 0, end: 100, info: { ...info, tenBit: true, aCodec: 'pcm_s16le', aBitrate: 1411000 }, quality: 'min', encoder: 'x265' });
  const s = b.join(' ');
  assert.ok(!s.includes('-ss') && !s.includes('-t '));
  assert.ok(s.includes('-c:v libx265') && s.includes('-crf 28') && s.includes('yuv420p10le'));
  assert.ok(s.includes('-c:a aac -b:a 128k'));
});

test('сжатие с обрезкой и удалением оригинала', async () => {
  const { q, removed } = makeQueue();
  const info = await ffmpeg.probe(src);
  const copy = path.join(tmp, 'копия.mp4');
  fs.copyFileSync(src, copy);
  const p = waitDone(q, 'a');
  q.add({ id: 'a', path: copy, start: 1, end: 4, quality: 'normal', deleteOriginal: true, info: { ...info, size: fs.statSync(copy).size } });
  const r = await p;
  assert.equal(r.state, 'done', r.error);
  assert.ok(fs.existsSync(r.outPath));
  assert.ok(r.outPath.startsWith(outDir));
  const outInfo = await ffmpeg.probe(r.outPath);
  assert.ok(Math.abs(outInfo.duration - 3) < 0.3, 'длительность ' + outInfo.duration);
  assert.equal(outInfo.vcodec, 'hevc');
  assert.ok(r.outSize < r.inSize);
  assert.equal(r.originalDeleted, true);
  assert.deepEqual(removed, [copy]);
  assert.ok(!fs.existsSync(copy));
  assert.ok(!fs.readdirSync(outDir).some((f) => f.endsWith('.part')));
});

test('описание становится именем файла результата', async () => {
  const { q } = makeQueue();
  const info = { ...(await ffmpeg.probe(src)), size: fs.statSync(src).size };
  const p = waitDone(q, 'named');
  q.add({ id: 'named', path: src, start: 0, end: info.duration, quality: 'min', deleteOriginal: false, title: 'Крутой/откат: тест?', info });
  const r = await p;
  assert.equal(r.state, 'done', r.error);
  assert.equal(path.basename(r.outPath), 'Крутойоткат тест.mp4');
  assert.equal(r.title, 'Крутой/откат: тест?');
  assert.ok(fs.existsSync(r.outPath));
});

test('без галочки оригинал остаётся, одинаковые имена не затираются', async () => {
  const { q } = makeQueue();
  const info = { ...(await ffmpeg.probe(src)), size: fs.statSync(src).size };
  const results = [];
  const ps = ['b1', 'b2'].map((id) => waitDone(q, id).then((r) => results.push(r)));
  q.add({ id: 'b1', path: src, start: 0, end: info.duration, quality: 'min', deleteOriginal: false, info });
  q.add({ id: 'b2', path: src, start: 0, end: info.duration, quality: 'min', deleteOriginal: false, info });
  await Promise.all(ps);
  assert.ok(results.every((r) => r.state === 'done' && !r.originalDeleted), JSON.stringify(results));
  assert.notEqual(results[0].outPath, results[1].outPath);
  assert.ok(fs.existsSync(src));
});

test('ошибка кодирования не трогает оригинал', async () => {
  const { q, removed } = makeQueue();
  const bad = path.join(tmp, 'битый.mp4');
  fs.writeFileSync(bad, 'not a video');
  const p = waitDone(q, 'c');
  q.add({ id: 'c', path: bad, start: 0, end: 5, quality: 'normal', deleteOriginal: true,
    info: { duration: 5, size: 11, tenBit: false, hasAudio: false } });
  const r = await p;
  assert.equal(r.state, 'error');
  assert.equal(removed.length, 0);
  assert.ok(fs.existsSync(bad));
});

test('отмена задания убирает частичный файл', async () => {
  const { q } = makeQueue({ concurrency: 1 });
  const long = path.join(tmp, 'long.mp4');
  execFileSync(ffmpeg.ffmpegPath, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=40', '-c:v', 'libx264', '-preset', 'ultrafast', long]);
  const info = { ...(await ffmpeg.probe(long)), size: fs.statSync(long).size };
  const p = waitDone(q, 'd');
  q.on('update', (u) => { if (u.id === 'd' && u.state === 'running' && u.percent > 0) q.cancel('d'); });
  q.add({ id: 'd', path: long, start: 0, end: info.duration, quality: 'high', deleteOriginal: true, info });
  const r = await p;
  assert.equal(r.state, 'canceled');
  assert.ok(fs.existsSync(long));
  assert.ok(!fs.readdirSync(outDir).some((f) => f.startsWith('long')));
});
