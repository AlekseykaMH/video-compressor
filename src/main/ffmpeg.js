'use strict';
// Работа с ffmpeg/ffprobe: анализ файла, аргументы кодирования, прогресс, кадры для ленты.
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

// В собранном приложении бинарники лежат в app.asar.unpacked
const unpacked = (p) => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const ffmpegPath = unpacked(require('ffmpeg-static'));
const ffprobePath = unpacked(require('ffprobe-static').path);

// Пресеты качества. cq — для NVENC (видеокарта NVIDIA), crf — для x265 (процессор).
const QUALITY = {
  high: { cq: 23, crf: 20 },
  normal: { cq: 27, crf: 24 },
  min: { cq: 31, crf: 28 },
};

const sec = (n) => Number(n).toFixed(3);

function probe(file) {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
      { maxBuffer: 1 << 26, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim().split('\n').pop()));
        let j;
        try { j = JSON.parse(stdout); } catch (e) { return reject(e); }
        const streams = j.streams || [];
        const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
        if (!v) return reject(new Error('В файле нет видео'));
        const audio = streams.filter((s) => s.codec_type === 'audio');
        const fmt = j.format || {};
        const duration = parseFloat(fmt.duration) || parseFloat(v.duration);
        if (!isFinite(duration) || duration <= 0) return reject(new Error('Не удалось определить длительность'));

        let rot = 0;
        const sd = (v.side_data_list || []).find((d) => d.rotation !== undefined);
        if (sd) rot = Number(sd.rotation);
        else if (v.tags && v.tags.rotate) rot = Number(v.tags.rotate);
        rot = ((rot % 360) + 360) % 360;
        const swap = rot === 90 || rot === 270;

        let fps = 0;
        const m = /^(\d+)\/(\d+)$/.exec(v.avg_frame_rate || '');
        if (m && +m[2] > 0) fps = +m[1] / +m[2];

        let size = parseInt(fmt.size, 10);
        if (!size) { try { size = fs.statSync(file).size; } catch (_) { size = 0; } }
        const aBitrateSum = audio.reduce((a, s) => a + (parseInt(s.bit_rate, 10) || 0), 0);
        let vBitrate = parseInt(v.bit_rate, 10);
        if (!vBitrate) {
          const total = parseInt(fmt.bit_rate, 10) || (size * 8) / duration;
          vBitrate = Math.max(0, total - aBitrateSum);
        }
        const pixFmt = v.pix_fmt || 'yuv420p';
        const tenBit = /(10|12|14|16)(le|be)/.test(pixFmt) || parseInt(v.bits_per_raw_sample, 10) > 8;

        resolve({
          duration,
          width: swap ? v.height : v.width,
          height: swap ? v.width : v.height,
          fps,
          vcodec: v.codec_name,
          pixFmt,
          tenBit,
          vBitrate,
          hasAudio: audio.length > 0,
          aCodec: audio[0] ? audio[0].codec_name : null,
          aBitrate: audio[0] ? parseInt(audio[0].bit_rate, 10) || 0 : 0,
          aChannels: audio[0] ? audio[0].channels || 2 : 0,
          size,
        });
      }
    );
  });
}

// Проверяем, умеет ли эта видеокарта кодировать HEVC через NVENC.
let nvencCache = null;
function detectNvenc() {
  if (nvencCache) return nvencCache;
  nvencCache = new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:d=0.2:r=25',
        '-frames:v', '4', '-c:v', 'hevc_nvenc', '-f', 'null', '-'],
      { windowsHide: true, timeout: 20000 },
      (err) => resolve(!err)
    );
  });
  return nvencCache;
}

/**
 * Аргументы ffmpeg для сжатия.
 * encoder: 'nvenc' | 'x265'
 */
function buildArgs({ input, output, start, end, info, quality, encoder }) {
  const q = QUALITY[quality] || QUALITY.normal;
  const duration = info.duration;
  const trimStart = start > 0.05;
  const trimEnd = end < duration - 0.05;
  const args = ['-y', '-hide_banner', '-nostdin', '-progress', 'pipe:1', '-nostats'];
  if (trimStart) args.push('-ss', sec(start));
  args.push('-i', input);
  if (trimStart || trimEnd) args.push('-t', sec(end - start));
  args.push('-map', '0:v:0', '-map', '0:a?', '-sn', '-dn', '-map_metadata', '0');

  const pix = info.tenBit ? (encoder === 'nvenc' ? 'p010le' : 'yuv420p10le') : 'yuv420p';
  if (encoder === 'nvenc') {
    args.push('-c:v', 'hevc_nvenc', '-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', String(q.cq),
      '-b:v', '0', '-spatial-aq', '1', '-temporal-aq', '1');
    if (info.tenBit) args.push('-profile:v', 'main10');
  } else {
    args.push('-c:v', 'libx265', '-preset', 'medium', '-crf', String(q.crf), '-x265-params', 'log-level=error');
  }
  args.push('-pix_fmt', pix, '-tag:v', 'hvc1');

  if (info.hasAudio) {
    if (info.aCodec === 'aac' && info.aBitrate > 0 && info.aBitrate <= 192000) args.push('-c:a', 'copy');
    else args.push('-c:a', 'aac', '-b:a', info.aChannels > 2 ? '256k' : '128k');
  }
  args.push('-movflags', '+faststart', '-f', 'mp4', output);
  return args;
}

// Запуск ffmpeg с разбором прогресса. totalSec — длительность результата.
function runFfmpeg(args, totalSec, onProgress) {
  let child;
  let canceled = false;
  const promise = new Promise((resolve) => {
    child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    let tail = '';
    let cur = {};
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const eq = line.indexOf('=');
        if (eq < 0) continue;
        const k = line.slice(0, eq);
        const val = line.slice(eq + 1);
        cur[k] = val;
        if (k === 'progress') {
          const us = parseFloat(cur.out_time_us || cur.out_time_ms);
          const done = isFinite(us) ? us / 1e6 : 0;
          const speed = parseFloat(String(cur.speed || '').replace('x', '')) || 0;
          if (onProgress) {
            onProgress({
              percent: totalSec > 0 ? Math.max(0, Math.min(99.9, (done / totalSec) * 100)) : 0,
              speed,
              eta: speed > 0 ? Math.max(0, (totalSec - done) / speed) : null,
            });
          }
          cur = {};
        }
      }
    });
    child.stderr.on('data', (d) => { tail = (tail + d.toString()).slice(-4000); });
    child.on('error', (e) => resolve({ code: -1, canceled, stderr: e.message }));
    child.on('close', (code) => resolve({ code, canceled, stderr: tail.trim() }));
  });
  return {
    promise,
    cancel() { canceled = true; try { child.kill(); } catch (_) { /* ignore */ } },
  };
}

// Один кадр для превью (миниатюры в списке и на ленте)
function extractFrame(input, t, outFile, width = 240) {
  return new Promise((resolve) => {
    execFile(
      ffmpegPath,
      ['-hide_banner', '-v', 'error', '-y', '-ss', sec(Math.max(0, t)), '-i', input, '-an', '-sn', '-dn',
        '-frames:v', '1', '-vf', `scale=${width}:-2`, '-q:v', '5', outFile],
      { windowsHide: true, timeout: 60000 },
      (err) => resolve(!err && fs.existsSync(outFile))
    );
  });
}

// Лёгкая копия для плеера, если формат исходника не воспроизводится
function makeProxy(input, output, duration, onProgress) {
  const args = ['-y', '-hide_banner', '-nostdin', '-progress', 'pipe:1', '-nostats', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
    '-vf', 'scale=-2:540', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '30', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', '-f', 'mp4', output];
  return runFfmpeg(args, duration, onProgress);
}

module.exports = { ffmpegPath, ffprobePath, QUALITY, probe, detectNvenc, buildArgs, runFfmpeg, extractFrame, makeProxy };
