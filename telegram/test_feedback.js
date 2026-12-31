'use strict';
// Unit test for feedback.js — fake Telegram (global fetch stub), temp data dir. node test_feedback.js
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const fb = require('./feedback');
const real = fb.DIR;
const calls = [];
global.fetch = async (url, o) => { calls.push({ m: url.split('/').pop(), b: JSON.parse(o.body) }); return { json: async () => ({ ok: true, result: [] }) }; };
fb._setCfg({ TELEGRAM_TOKEN: 'x', TELEGRAM_CHAT_ID: '42' });

(async () => {
  // keyboard
  const k1 = fb.keyboard('abc', 1), k2 = fb.keyboard('abc', 2, { 1: 'y' });
  assert.strictEqual(k1.inline_keyboard.length, 1); assert.strictEqual(k1.inline_keyboard[0][0].callback_data, 'fb|abc|0|y');
  assert.ok(k2.inline_keyboard[1][0].text.startsWith('• 2 ')); assert.ok(Buffer.byteLength(k2.inline_keyboard[1][2].callback_data) <= 64);
  const code = fb.newCode(1798740000000);
  assert.ok(/^[0-9a-z]+$/.test(code));
  // register + tap
  fb.register(code, 777, { strategy: 'PRICEGAP', id: '5', m: 'A v B', lg: 'Liga Leumit', ko: 1798740000000 + 5 * 3600000,
    bets: [{ mk: 'AH', side: 'home', line: -0.25, label: 'A −0.25', p: 2.05, mo: 2.0, ref: 'pin', a7: 15000 }] }, 1798740000000);
  await fb.handle({ callback_query: { id: 'q1', data: `fb|${code}|0|l`, message: { chat: { id: 42 }, message_id: 777 } } });
  assert.ok(calls.some(c => c.m === 'editMessageReplyMarkup' && c.b.reply_markup.inline_keyboard[0][1].text.startsWith('• ')));
  assert.ok(calls.some(c => c.m === 'answerCallbackQuery' && /Lower/.test(c.b.text)));
  // price reply
  await fb.handle({ message: { chat: { id: 42 }, message_id: 900, text: '1,88', reply_to_message: { message_id: 777 } } });
  // another chat is ignored
  const n = calls.length;
  await fb.handle({ callback_query: { id: 'q2', data: `fb|${code}|0|y`, message: { chat: { id: 99 }, message_id: 777 } } });
  assert.ok(!calls.slice(n).some(c => c.m === 'editMessageReplyMarkup'));
  const rep = fb.buildReport(real);
  assert.ok(/1 answered of/.test(rep) && /Lower/.test(rep) && /seen @1.88/.test(rep) && /Liga Leumit/.test(rep), rep);
  // clean the rows this test wrote
  const f = path.join(real, new Date(1798740000000).toISOString().slice(0, 10) + '.jsonl');
  const today = path.join(real, new Date().toISOString().slice(0, 10) + '.jsonl');
  for (const ff of new Set([f, today])) if (fs.existsSync(ff)) { const keep = fs.readFileSync(ff, 'utf8').split('\n').filter(l => l && !l.includes(code)); keep.length ? fs.writeFileSync(ff, keep.join('\n') + '\n') : fs.unlinkSync(ff); }
  console.log('ok test_feedback');
})().catch(e => { console.error(e); process.exit(1); });
