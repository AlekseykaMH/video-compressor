'use strict';
const http = require('http');

// Имитация Telegram Bot API для тестов. Токен GOOD:TOKEN считается верным.
function mockTelegram({ port = 0 } = {}) {
  const m = { calls: [], mode: {}, server: null, url: '' };
  m.server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const method = req.url.split('/').pop();
      const token = req.url.split('/')[1].replace(/^bot/, '');
      const text = body.toString('latin1');
      m.calls.push({ method, token, body, text });
      const reply = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (token !== 'GOOD:TOKEN') return reply(401, { ok: false, description: 'Unauthorized' });
      const forced = m.mode[method] && m.mode[method].shift();
      if (forced) return reply(forced.status, forced.body);
      if (method === 'logOut') return reply(200, { ok: true, result: true });
      if (method === 'getMe') return reply(200, { ok: true, result: { id: 777, username: 'my_test_bot', first_name: 'Test' } });
      if (method === 'getChat') {
        if (m.mode.chatMissing) return reply(400, { ok: false, description: 'Bad Request: chat not found' });
        return reply(200, { ok: true, result: { id: -1001, title: 'Мой канал', type: 'channel' } });
      }
      if (method === 'getChatMember') return reply(200, { ok: true, result: { status: m.mode.memberStatus || 'administrator', can_post_messages: m.mode.canPost !== false } });
      if (method === 'sendMessage' || method === 'sendVideo') return reply(200, { ok: true, result: { message_id: m.calls.length } });
      return reply(404, { ok: false, description: 'Not Found' });
    });
  });
  return new Promise((resolve) => m.server.listen(port, '127.0.0.1', () => { m.url = `http://127.0.0.1:${m.server.address().port}`; resolve(m); }));
}


module.exports = { mockTelegram };
