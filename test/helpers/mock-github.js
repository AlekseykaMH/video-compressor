'use strict';
const http = require('http');

const INSTALLER = Buffer.alloc(300 * 1024, 9);

// Имитация GitHub: /repos/o/r/releases/latest и скачивание файла. Репозиторий «закрытый»: нужен токен.
function mockGithub({ latest = '1.2.0', needToken = true, token = 'ghp_ok', withAsset = true, cut = false, slowMs = 0 } = {}) {
  const m = { hits: [], latest, server: null, url: '' };
  m.server = http.createServer((req, res) => {
    m.hits.push({ url: req.url, auth: req.headers.authorization, accept: req.headers.accept });
    const authed = req.headers.authorization === `Bearer ${token}`;
    if (needToken && !req.headers.authorization) { res.writeHead(404); return res.end('{}'); }
    if (needToken && !authed) { res.writeHead(401); return res.end('{}'); }
    if (req.url === '/repos/o/r/releases/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ tag_name: `v${m.latest}`, html_url: 'https://example.test/release', assets: withAsset ? [
        { id: 1, name: `Video-Compressor-${m.latest}-portable.zip`, size: 10 },
        { id: 2, name: `Video-Compressor-Setup-${m.latest}.exe`, size: INSTALLER.length },
      ] : [] }));
    }
    if (req.url === '/repos/o/r/releases/assets/2') {
      if (req.headers.accept !== 'application/octet-stream') { res.writeHead(415); return res.end(); }
      res.writeHead(200, { 'content-length': INSTALLER.length });
      if (!slowMs) return res.end(cut ? INSTALLER.subarray(0, 1000) : INSTALLER);
      // медленная отдача: 6 кусков с паузой, чтобы в окне было видно прогресс
      const step = Math.ceil(INSTALLER.length / 6);
      let pos = 0;
      const tick = () => {
        if (res.destroyed) return;
        res.write(INSTALLER.subarray(pos, pos + step)); pos += step;
        if (pos >= INSTALLER.length) return res.end();
        setTimeout(tick, slowMs);
      };
      return tick();
    }
    res.writeHead(404); return res.end('{}');
  });
  return new Promise((resolve) => m.server.listen(0, '127.0.0.1', () => { m.url = `http://127.0.0.1:${m.server.address().port}`; resolve(m); }));
}

module.exports = { mockGithub, INSTALLER };
