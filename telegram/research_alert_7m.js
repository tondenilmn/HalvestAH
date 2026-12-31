'use strict';
/**
 * What Bet365 really showed when a PRICEGAP / OPENWATCH alert went out, and in
 * the minutes after (research, added 2026-12-31, user report: "when the alert
 * arrives the price has often already gone below the minimum").
 *
 * Our alert prices come from asianbetsoccer's feed, which can run behind
 * Bet365. 7msport keeps every Bet365 pre-match price change per match with a
 * timestamp, so for each alert this replays Bet365's own line + price at the
 * alert and 1 / 3 / 5 / 10 / 30 min later: same line and ≥ the minimum odds →
 * bettable (and settled at that price); lower / other line / locked → missed.
 * Grouped by strategy, tier, time to KO, market, edge, our feed's 7msport check.
 *
 *   node research_alert_7m.js --pg <pricegap_bets dir> --ow <openwatch dir> [--cache dir]
 * (the dirs: gunzipped downloads of GET <bot>/data/pricegap_bets/ and /data/openwatch/)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { payout } = require('./livegap_report');
const { classifyLeague } = require('./engine');
const { findMatch, norm } = require('./sevenm');
const { kindOf } = require('./pinngap');

const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const PG = arg('--pg'), OW = arg('--ow'), CACHE = arg('--cache', path.join(__dirname, 'data', '7m_alerts'));
fs.mkdirSync(CACHE, { recursive: true });
const OFFS = [0, 1, 3, 5, 10, 30];

async function getText(url) {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) }); if (r.status === 404) return ''; if (r.ok) return await r.text(); } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } })); }
async function cached(name, url) {
  const f = path.join(CACHE, name + '.gz');
  if (fs.existsSync(f)) return zlib.gunzipSync(fs.readFileSync(f)).toString();
  const t = await getText(url); if (t == null) return null;
  fs.writeFileSync(f, zlib.gzipSync(t)); return t;
}

function readDir(dir, fn) {
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort())
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) { if (!l.trim()) continue; let o; try { o = JSON.parse(l); } catch { continue; } fn(o); }
}
function loadAlerts() {
  const A = [], fin = new Map();
  for (const [dir, strat] of [[PG, 'PRICEGAP'], [OW, 'OPENWATCH']]) if (dir) readDir(dir, o => {
    if (o.res !== undefined) fin.set(o.id, o.et ? o.reg : o.res);
    else if (o.ev === 'alert' && (o.mk === 'AH' || o.mk === 'OU')) A.push({ ...o, strat });
  });
  for (const a of A) { a.fin = fin.get(a.id); a.tier = classifyLeague(a.lg || ''); }
  return A.filter(a => a.fin != null && payout(a, a.fin, a.p) != null);
}

const arrOf = (txt, n) => { const m = txt.match(new RegExp(`var ${n}\\s*=\\s*(\\[[\\s\\S]*?\\]);`)); try { return m ? Function(`return ${m[1]}`)() : []; } catch { return []; } };
async function dayIndex(day) {
  const txt = await cached(`day_${day}`, `https://data.7msport.com/result/${day}/index_en.js`);
  if (!txt) return [];
  const ids = arrOf(txt, 'live_bh_Arr'), st = arrOf(txt, 'Start_time_Arr'), H = arrOf(txt, 'Team_A_Arr'), W = arrOf(txt, 'Team_B_Arr');
  return ids.map((id, i) => { const p = String(st[i] || '').split(',').map(Number); return { id: String(id), home: norm(H[i]), away: norm(W[i]), kind: [kindOf(H[i], ''), kindOf(W[i], '')], ko: p.length >= 5 ? Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]) - 8 * 3600e3 : null }; });
}
async function bet365Rows(id, mk) {
  const txt = await cached(`h_${id}_${mk}`, `https://static-data-expansion.7mdt.com/football/luck/type/${mk === 'AH' ? 2 : 3}/sdt/${id}.json`);
  let d; try { d = JSON.parse(txt); } catch { return null; }
  return (d['2']?.data || []).filter(r => !r.time && r.p_1 > 1 && r.p_3 > 1).map(r => [r.updateTime * 1000, +r.p_1, +r.p_2, +r.p_3, r.is_lock ? 1 : 0]).sort((x, y) => x[0] - y[0]);
}
const stateAt = (rows, t) => { let r = null; for (const x of rows) { if (x[0] <= t) r = x; else break; } return r; };

// Bet365 at time t for this alert → { st: 'ok'|'lower'|'line'|'lock'|'none', price }
function check(a, rows, t) {
  const r = stateAt(rows, t); if (!r) return { st: 'none' };
  if (r[4]) return { st: 'lock' };
  const homeLine = a.mk === 'AH' && a.side === 'away' ? -a.line : a.line;
  if (Math.abs(r[2] - homeLine) > 1e-6) return { st: 'line' };
  const price = (a.side === 'home' || a.side === 'over') ? r[1] : r[3];
  return { st: price >= a.mo - 1e-9 ? 'ok' : 'lower', price };
}

const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const band = (v, cuts, labels) => { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels.at(-1); };

function row(label, L) {
  const n = L.length; if (!n) return `  ${label.padEnd(26)}     0`;
  const parts = OFFS.map(d => {
    const ok = L.filter(a => a.at[d].st === 'ok');
    const roi = ok.length ? ok.reduce((t, a) => t + payout(a, a.fin, a.at[d].price) - 1, 0) / ok.length : NaN;
    return `${String(Math.round(ok.length / n * 100)).padStart(3)}% ${isNaN(roi) ? '   —  ' : pct(roi).padStart(6)}`;
  });
  const shown = L.reduce((t, a) => t + payout(a, a.fin, a.p) - 1, 0) / n;
  return `  ${label.padEnd(26)} ${String(n).padStart(5)} │ shown ${pct(shown).padStart(6)} │ ${parts.join(' │ ')}`;
}
function table(title, A, f) {
  console.log(`\n${title}`);
  const g = new Map(); for (const a of A) { const k = f(a); if (!g.has(k)) g.set(k, []); g.get(k).push(a); }
  for (const [k, L] of [...g].sort((x, y) => y[1].length - x[1].length)) if (L.length >= 20) console.log(row(String(k), L));
}

async function main() {
  const A = loadAlerts();
  const days = [...new Set(A.flatMap(a => [0, -1, 1].map(s => new Date(a.ko + 8 * 3600e3 + s * 86400e3).toISOString().slice(0, 10))))].sort();
  console.error(`${A.length} settled AH/OU alerts · ${days.length} 7msport days`);
  const idx = new Map(); await pool(days, 6, async d => { idx.set(d, await dayIndex(d)); });
  let found = 0;
  const need = [];
  for (const a of A) {
    const d = new Date(a.ko + 8 * 3600e3).toISOString().slice(0, 10);
    const cand = [-1, 0, 1].flatMap(s => idx.get(new Date(a.ko + 8 * 3600e3 + s * 86400e3).toISOString().slice(0, 10)) || []);
    const [h, w] = a.m.split(' v ');
    const e = findMatch(cand, h, w, a.ko);
    if (e) { a.id7 = e.id; found++; need.push(`${e.id}|${a.mk}`); }
    void d;
  }
  const uniq = [...new Set(need)]; console.error(`matched ${found} of ${A.length} alerts · ${uniq.length} histories to read`);
  const H = new Map(); let done = 0;
  await pool(uniq, 8, async k => { const [id, mk] = k.split('|'); H.set(k, await bet365Rows(id, mk)); if (++done % 500 === 0) console.error(`  ${done}/${uniq.length}`); });

  const M = [];
  for (const a of A) {
    if (!a.id7) continue; const rows = H.get(`${a.id7}|${a.mk}`); if (!rows || !rows.length) continue;
    a.at = Object.fromEntries(OFFS.map(d => [d, check(a, rows, a.t + d * 60000)]));
    a.nChanges = rows.filter(r => r[0] < a.ko).length;
    const r0 = stateAt(rows, a.t); a.age7 = r0 ? (a.t - r0[0]) / 60000 : null;
    M.push(a);
  }
  console.log(`ALERTS vs BET365'S REAL PRICE (7msport history) — ${M.length} of ${A.length} settled AH / goal-line alerts found with Bet365 history`);
  console.log(`Each column: share of alerts where Bet365 was on the alert's line at ≥ the minimum odds at that moment, and ROI betting those at Bet365's price then.`);
  console.log(`  ${''.padEnd(26)} alerts │ at shown │ ${OFFS.map(d => `+${d} min`.padEnd(11)).join(' │ ')}`);
  console.log(row('ALL', M));
  const st0 = {}; for (const a of M) st0[a.at[0].st] = (st0[a.at[0].st] || 0) + 1;
  console.log(`  At the alert moment Bet365 was: ${Object.entries(st0).map(([k, v]) => `${{ ok: 'at/above the minimum', lower: 'below the minimum (same line)', line: 'on another line', lock: 'locked', none: 'no price yet' }[k]} ${(v / M.length * 100).toFixed(0)}%`).join(' · ')}`);
  table('BY STRATEGY', M, a => a.strat);
  table('BY TIER', M, a => a.tier);
  table('BY MARKET', M, a => a.mk);
  table('BY TIME TO KICK-OFF', M, a => band(a.kmin, [60, 360, 1440, 4320], ['< 1 h', '1-6 h', '6-24 h', '1-3 days', '3+ days']));
  table('BY EDGE', M, a => band(a.e, [6, 8, 10], ['5-6%', '6-8%', '8-10%', '10%+']));
  table("BY OUR 7MSPORT CHECK AT SEND", M, a => a.v7 || 'none');
  table('BY BET365 CHANGES RECORDED ON 7MSPORT (how followed)', M, a => band(a.nChanges, [6, 15, 30], ['≤ 5', '6-14', '15-29', '30+']));
  table('BY HOW LONG BET365 HAD HELD THAT PRICE AT THE ALERT', M, a => a.age7 == null ? '?' : band(a.age7, [2, 10, 60], ['< 2 min (just moved)', '2-10 min', '10-60 min', '> 1 h']));
  table('TIER × TIME', M, a => `${a.tier} ${band(a.kmin, [60, 360, 1440], ['< 1 h', '1-6 h', '6-24 h', '1 day+'])}`);
}
main();
