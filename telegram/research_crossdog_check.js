'use strict';
/**
 * Independent check of Strategy CROSSDOG (added 2026-12-31, user question "is CROSSDOG profitable?").
 * CrossBooks Bet365 + Sbobet (14 months), joined on date + teams. CROSSDOG backs Bet365's underdog on
 * the Asian handicap at Bet365's closing price when both books favour the same side and Sbobet's
 * favourite line is LOWER than Bet365's ("DOWN"). Its live gate (config.js): per (fav line, fav side,
 * tier) cell, the Wilson lower bound of the dog's cover rate on earlier data must imply a price below
 * Bet365's dog price. Here: blind DOWN bucket, and that gate walk-forward by month.
 *   node research_crossdog_check.js [--min-n 30]
 */
const fs = require('fs'), path = require('path');
const { classifyLeague } = require('./engine');
const MINN = process.argv.includes('--min-n') ? +process.argv[process.argv.indexOf('--min-n') + 1] : 30;
const DIR = path.join(__dirname, '..', 'CrossBooks');
const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };
function read(dir) {
  const out = new Map();
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(dir, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(','), ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) { const v = l.split(','); if (v.length !== H.length) continue; out.set(`${v[ix.Date]}|${v[ix['Home Team']]}|${v[ix['Away Team']]}`, Object.fromEntries(H.map((h, i) => [h, v[i]]))); }
  }
  return out;
}
const settle = (x, p) => (x > 0.001 ? p - 1 : x < -0.001 ? -1 : 0);
const ahRet = (line, d, p) => (Math.abs((line * 2) % 1) > 0.01 ? (settle(d + line - 0.25, p) + settle(d + line + 0.25, p)) / 2 : settle(d + line, p));
// cover "hit" for the Wilson gate: win = 1, half win = 0.5, push = 0.5 (stake back), half loss = 0.25… → use outcome share of the stake returned above 0
const hitOf = (line, d) => { const h = x => (x > 0.001 ? 1 : x < -0.001 ? 0 : 0.5); return Math.abs((line * 2) % 1) > 0.01 ? (h(d + line - 0.25) + h(d + line + 0.25)) / 2 : h(d + line); };
const wilsonLo = (p, n, z = 1.96) => (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);

const B = read(path.join(DIR, 'Bet365_Data_months')), S = read(path.join(DIR, 'Sbobet_Data_months'));
const rows = [];
for (const [k, b] of B) {
  const s = S.get(k); if (!s) continue;
  const ft = score(b['FT Result']); if (!ft) continue;
  const bl = num(b['Home AH Closing']), sl = num(s['Home AH Closing']), ho = num(b['Home Odds Closing']), ao = num(b['Away Odds Closing']);
  if (bl == null || sl == null || !(ho > 1) || !(ao > 1) || Math.abs(bl) < 0.01) continue;
  const favHome = bl < 0;
  if ((sl < 0) !== favHome && Math.abs(sl) > 0.01) continue; // books disagree on the favourite
  const bf = Math.abs(bl), sf = favHome ? -sl : sl; // Sbobet's favourite line (same side)
  const dir = sf < bf - 0.01 ? 'DOWN' : sf > bf + 0.01 ? 'UP' : 'SAME';
  const dLine = favHome ? -bl : bl; // dog's own handicap = +bf
  const d = favHome ? ft[1] - ft[0] : ft[0] - ft[1]; // dog goals − fav goals
  const price = favHome ? ao : ho;
  rows.push({ month: b.Date.slice(0, 7), dir, cell: `${bf}|${favHome ? 'H' : 'A'}|${classifyLeague(b.League || '')}`, bf, tier: classifyLeague(b.League || ''), price, ret: ahRet(bf, d, price), hit: hitOf(bf, d) });
}
const months = [...new Set(rows.map(r => r.month))].sort();
const st = L => { if (!L.length) return '    0'; const m = L.reduce((t, r) => t + r.ret, 0) / L.length, se = Math.sqrt(L.reduce((t, r) => t + (r.ret - m) ** 2, 0) / L.length / L.length); const pm = {}; for (const r of L) pm[r.month] = (pm[r.month] || 0) + r.ret; return `${String(L.length).padStart(6)} · ROI ${(m * 100).toFixed(1).padStart(5)}% ± ${(se * 100).toFixed(1)} · ${Object.values(pm).filter(v => v > 0).length}/${Object.keys(pm).length} months +`; };
console.log(`CROSSDOG CHECK — CrossBooks Bet365 + Sbobet, ${rows.length} matches (same favourite), ${months[0]}…${months.at(-1)}\n`);
console.log('Back Bet365\'s underdog on the AH at Bet365\'s closing price, blind:');
for (const d of ['DOWN', 'SAME', 'UP']) console.log(`  Sbobet's fav line ${d.padEnd(4)} vs Bet365: ${st(rows.filter(r => r.dir === d))}`);
console.log('\nDOWN bucket by favourite line:');
for (const l of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]) { const L = rows.filter(r => r.dir === 'DOWN' && Math.abs(r.bf - l) < 0.01); if (L.length >= 50) console.log(`  line ${String(l).padEnd(5)} ${st(L)}`); }
// walk-forward gate
const picks = [], rej = [];
for (let mi = 3; mi < months.length; mi++) {
  const train = rows.filter(r => r.dir === 'DOWN' && r.month < months[mi]), cells = new Map();
  for (const r of train) { const c = cells.get(r.cell) || { n: 0, h: 0 }; c.n++; c.h += r.hit; cells.set(r.cell, c); }
  for (const r of rows.filter(r => r.dir === 'DOWN' && r.month === months[mi])) {
    const c = cells.get(r.cell);
    if (c && c.n >= MINN && r.price >= 1 / wilsonLo(c.h / c.n, c.n)) picks.push(r); else rej.push(r);
  }
}
console.log(`\nWALK-FORWARD GATE (cells = fav line × side × tier, n ≥ ${MINN}, Wilson lower bound on earlier months, ${months.length - 3} test months):`);
console.log(`  passed   ${st(picks)}`);
console.log(`  rejected ${st(rej)}`);
for (const t of ['TOP', 'MAJOR', 'OTHER']) console.log(`  passed, ${t.padEnd(5)} ${st(picks.filter(r => r.tier === t))}`);
