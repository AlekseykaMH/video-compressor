#!/usr/bin/env node
'use strict';
// Подделка telegram-bot-api для тестов: принимает те же аргументы, слушает порт и отвечает как Bot API.
const fs = require('fs');
const { mockTelegram } = require('./mock-telegram');

const arg = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; };
if (process.env.FAKE_ARGS_FILE) fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
if (process.env.FAKE_CRASH) { console.error('api-id is invalid'); process.exit(2); }
(async () => {
  const m = await mockTelegram({ port: Number(arg('http-port')) });
  if (process.env.FAKE_CALLS_FILE) setInterval(() => fs.writeFileSync(process.env.FAKE_CALLS_FILE, JSON.stringify(m.calls.map((c) => c.method))), 100);
})();
