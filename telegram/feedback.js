'use strict';
/**
 * Alert feedback from Telegram (added 2026-12-31, user request: "can I send back on Telegram if I was able
 * to bet or not?"). PRICEGAP / OPENWATCH alerts carry one row of buttons per bet:
 *   ✅ Bet it   ❌ Lower   🚫 Not offered
 * and a reply to the alert with a number ("1.78") records the price seen on bet365.it. The bot long-polls
 * Telegram's getUpdates (one request held ≤ 50 s, so ~1 request a minute when idle) and only accepts
 * updates from TELEGRAM_CHAT_ID. Rows go to data/feedback/YYYY-MM-DD.jsonl:
 *   {ev:'sent', t, code, msg, strategy, id, m, lg, ko, bets:[{mk, side, line, label, p, mo, ref, a7, vD}]}
 *   {ev:'fb',   t, code, i, v: 'y'|'l'|'n'}          (last answer per bet wins)
 *   {ev:'price', t, code, p}                          (reply with a price)
 * GET <bot>/feedback/report (buildReport) — share bettable by strategy, league, hours to kick-off,
 * age of 7msport's price, reference book; plus the latest answers.
 */
const fs = require('fs'), path = require('path');

const DIR = path.join(__dirname, 'data', 'feedback');
const VERDICT = { y: '✅ Bet it', l: '❌ Lower', n: '🚫 Not offered' };
const _byCode = new Map(), _byMsg = new Map();
let _offset = 0, _running = false, _cfg = null, _warned = false;

function dayFile(t) { return path.join(DIR, new Date(t).toISOString().slice(0, 10) + '.jsonl'); }
function append(row) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.appendFileSync(dayFile(row.t), JSON.stringify(row) + '\n'); }
  catch (e) { console.error(`[FEEDBACK] write failed: ${e.message}`); }
}
function readAll(dir = DIR, days = 400) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().slice(-days))
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch {} }
  return out;
}

let _seq = 0;
function newCode(now = Date.now()) { return (now / 1000 | 0).toString(36) + (_seq++ % 1296).toString(36).padStart(2, '0'); }

// Inline keyboard: one row per bet; with several bets each button is prefixed by the bet number.
function keyboard(code, n, chosen = {}) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const pre = n > 1 ? `${i + 1} ` : '';
    rows.push(Object.keys(VERDICT).map(v => ({
      text: (chosen[i] === v ? '• ' : '') + pre + VERDICT[v],
      callback_data: `fb|${code}|${i}|${v}`,
    })));
  }
  return { inline_keyboard: rows };
}

// Called after the alert was sent (msg = Telegram message_id, or null if sending failed).
function register(code, msg, info, now = Date.now()) {
  const row = { ev: 'sent', t: now, code, msg, ...info };
  _byCode.set(code, { ...row, chosen: {} });
  if (msg != null) _byMsg.set(msg, code);
  append(row);
}

function load(now = Date.now()) {
  for (const r of readAll(DIR, 10)) {
    if (r.ev === 'sent') { _byCode.set(r.code, { ...r, chosen: {} }); if (r.msg != null) _byMsg.set(r.msg, r.code); }
    else if (r.ev === 'fb' && _byCode.has(r.code)) _byCode.get(r.code).chosen[r.i] = r.v;
  }
}

async function tg(method, body) {
  const res = await fetch(`https://api.telegram.org/bot${_cfg.TELEGRAM_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(65000),
  });
  return res.json();
}

async function handle(u) {
  const chatOk = c => c && String(c.id) === String(_cfg.TELEGRAM_CHAT_ID);
  if (u.callback_query) {
    const q = u.callback_query, m = /^fb\|([0-9a-z]+)\|(\d+)\|([yln])$/.exec(q.data || '');
    if (!m || !chatOk(q.message && q.message.chat)) { await tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {}); return; }
    const [, code, iS, v] = m, i = +iS, a = _byCode.get(code);
    append({ ev: 'fb', t: Date.now(), code, i, v });
    let text = `Saved: ${VERDICT[v]}`;
    if (a) {
      a.chosen[i] = v;
      const b = a.bets && a.bets[i];
      if (b) text = `Saved: ${VERDICT[v]} — ${b.label} @${b.p}`;
      await tg('editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: keyboard(code, (a.bets || []).length || 1, a.chosen) }).catch(() => {});
    }
    if (v === 'l') text += '. Reply to the alert with the price you saw (e.g. 1.78) if you like.';
    await tg('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => {});
    console.log(`[FEEDBACK] ${code} bet ${i + 1}: ${VERDICT[v]}`);
    return;
  }
  const msg = u.message;
  if (msg && chatOk(msg.chat) && msg.reply_to_message && _byMsg.has(msg.reply_to_message.message_id)) {
    const code = _byMsg.get(msg.reply_to_message.message_id), p = parseFloat(String(msg.text || '').replace(',', '.'));
    if (p > 1 && p < 100) {
      append({ ev: 'price', t: Date.now(), code, p });
      await tg('sendMessage', { chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: `Saved: price seen @${p}` }).catch(() => {});
      console.log(`[FEEDBACK] ${code}: price seen ${p}`);
    }
  }
}

async function pollLoop() {
  while (_running) {
    try {
      const r = await tg('getUpdates', { offset: _offset, timeout: 50, allowed_updates: ['callback_query', 'message'] });
      if (!r.ok) {
        if (!_warned) console.error(`[FEEDBACK] getUpdates refused: ${r.description || JSON.stringify(r)} (a webhook on the bot, or another process polling it)`);
        _warned = true;
        await new Promise(res => setTimeout(res, 60000));
        continue;
      }
      for (const u of r.result || []) { _offset = u.update_id + 1; await handle(u).catch(e => console.error(`[FEEDBACK] ${e.message}`)); }
    } catch (e) { await new Promise(res => setTimeout(res, 5000)); }
  }
}

function start(cfg) {
  if (_running) return;
  _cfg = cfg; _running = true; load();
  console.log(`[FEEDBACK] listening for ✅/❌/🚫 taps on alerts (${_byCode.size} recent alerts loaded)`);
  pollLoop();
}

// ── report ──
function buildReport(dir = DIR, opts = {}) {
  const rows = readAll(dir), sent = new Map(), fb = new Map(), price = new Map();
  for (const r of rows) {
    if (r.ev === 'sent') sent.set(r.code, r);
    else if (r.ev === 'fb') fb.set(`${r.code}|${r.i}`, r);
    else if (r.ev === 'price') price.set(r.code, r.p);
  }
  const items = [];
  for (const [k, f] of fb) {
    const [code, i] = k.split('|'), s = sent.get(code); if (!s) continue;
    const b = (s.bets || [])[+i] || {};
    items.push({ ...b, v: f.v, t: s.t, fbT: f.t, strategy: s.strategy, m: s.m, lg: s.lg, hrs: s.ko ? (s.ko - s.t) / 3600000 : null, seen: price.get(code) ?? null });
  }
  const nSent = [...sent.values()].reduce((t, s) => t + (s.bets || []).length, 0);
  const L = [`ALERT FEEDBACK — your ✅ / ❌ / 🚫 taps on Telegram · ${items.length} answered of ${nSent} bets alerted`, ''];
  const pct = (a, b) => b ? `${Math.round(100 * a / b)}%` : '—';
  const group = (title, keyOf) => {
    const g = new Map();
    for (const it of items) { const k = keyOf(it); if (k == null) continue; const c = g.get(k) || { y: 0, l: 0, n: 0 }; c[it.v]++; g.set(k, c); }
    if (!g.size) return;
    L.push(title);
    for (const [k, c] of [...g].sort((a, b) => (b[1].y + b[1].l + b[1].n) - (a[1].y + a[1].l + a[1].n))) {
      const n = c.y + c.l + c.n;
      L.push(`  ${String(k).padEnd(30).slice(0, 30)} ${String(n).padStart(4)} · bettable ${pct(c.y, n).padStart(4)} · lower ${c.l} · not offered ${c.n}`);
    }
    L.push('');
  };
  group('ALL', () => 'all');
  group('BY STRATEGY', it => it.strategy);
  group('BY MARKET', it => it.mk);
  group('BY REFERENCE', it => it.ref || 'predicted close');
  group('BY HOURS TO KICK-OFF', it => it.hrs == null ? null : it.hrs < 1 ? '< 1 h' : it.hrs < 6 ? '1-6 h' : it.hrs < 24 ? '6-24 h' : '≥ 24 h');
  group('BY AGE OF 7MSPORT\'S BET365 PRICE', it => it.a7 == null ? null : it.a7 < 600 ? '< 10 min' : it.a7 < 3600 ? '10-60 min' : it.a7 < 6 * 3600 ? '1-6 h' : '≥ 6 h');
  group('BY BET365.IT CHECK (DIRETTA)', it => ({ ok: 'bet365.it at our price', adj: 'bet365.it lower, ≥ min', nf: 'not found on Diretta', err: 'Diretta unreachable' })[it.vD] || (it.vD ? it.vD : 'not checked'));
  group('BY LEAGUE', it => it.lg);
  const fmt = t => new Date(t).toLocaleString('en-GB', { timeZone: opts.tz || 'UTC', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  L.push('LATEST ANSWERS:');
  for (const it of items.sort((a, b) => b.fbT - a.fbT).slice(0, 40))
    L.push(`  ${fmt(it.t)}  ${VERDICT[it.v]}  ${it.strategy} · ${it.m} · ${it.lg} · ${it.label} @${it.p} (min ${it.mo})${it.seen ? ` · seen @${it.seen}` : ''}${it.a7 != null ? ` · 7m price ${Math.round(it.a7 / 60)} min old` : ''}`);
  return L.join('\n');
}

module.exports = { start, register, newCode, keyboard, buildReport, handle, _byCode, _setCfg: c => { _cfg = c; }, DIR };
