'use strict';
/**
 * Odds-movement setups on the 1X2 market (research, added 2027-01-01, user follow-up
 * to research_movement.js / research_movement_derived.js).
 *
 * Patterns known at the close: the Asian handicap move (line up / same / down ×
 * favourite's water down / same / up), the goal-line move (line × Over water), big
 * AH moves (≥ 0.5 goal) and the 1X2's own move (favourite's 1X2 price shortened /
 * drifted ≥ 5%, draw price shortened / drifted ≥ 5%, AH and 1X2 moving opposite
 * ways). Each pattern bets favourite / draw / underdog (favourite = side shorter
 * at the Asian opening) at Bet365's CLOSING 1X2 price — the first moment the move
 * is known. The dataset's 1X2 OPENING is recorded at a different (earlier) moment
 * from the AH / goal line (see research_openwatch_1x2.js), so "at opening" is shown
 * only as where the information sits, never as bettable.
 *
 * 1X2 margins aren't flat (favourite–longshot bias: blind loses far more on long
 * prices), so every pattern is also shown vs blind at the same side + closing price
 * band — a pattern only helps if it beats that, and it only pays if its own ROI > 0.
 * Walk-forward: pattern × side pairs chosen on earlier months (n, ROI, z), bet next month.
 *
 *   node research_movement_1x2.js [--tier TOP|MAJOR|OTHER] [--min-n 400] [--min-z 3] [--min-roi 2]
 */
const fs = require('fs');
const path = require('path');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d);
const TIER = process.argv.includes('--tier') ? process.argv[process.argv.indexOf('--tier') + 1] : null;
const MIN_N = arg('--min-n', 400), MIN_Z = arg('--min-z', 3), MIN_ROI = arg('--min-roi', 2) / 100, TRAIN = 6;
const DIR = path.join(__dirname, '..', 'static', 'data', 'Bet365');
const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };
const W = 0.03, R = 0.05;
const BANDS = [1.5, 1.8, 2.1, 2.5, 3.0, 3.6, 4.5, 6, 9];
const bandOf = p => { let i = 0; while (i < BANDS.length && p >= BANDS[i]) i++; return i; };
const SIDES = ['fav', 'draw', 'dog'];

const rows = [];
for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
  const L = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(',');
  const ix = Object.fromEntries(H.map((h, i) => [h, i]));
  for (const l of L.slice(1)) {
    const v = l.split(','); if (v.length !== H.length) continue;
    const g = k => num(v[ix[k]]);
    const ft = score(v[ix['FT Result']]); if (!ft) continue;
    const hO = g('Home AH Opening'), hoO = g('Home Odds Opening'), aoO = g('Away Odds Opening');
    const hC = g('Home AH Closing'), hoC = g('Home Odds Closing'), aoC = g('Away Odds Closing');
    const tlO = g('Total Line Opening'), ovO = g('Over Odds Opening'), tlC = g('Total Line Closing'), ovC = g('Over Odds Closing');
    const xo = ['Home', 'Draw', 'Away'].map(s => g(`1X2 ${s} Opening`)), xc = ['Home', 'Draw', 'Away'].map(s => g(`1X2 ${s} Closing`));
    if ([hO, hoO, aoO, hC, hoC, aoC, tlO, ovO, tlC, ovC].some(z => z == null) || ![...xo, ...xc].every(z => z > 1)) continue;
    const tier = classifyLeague(v[ix.League] || '');
    if (TIER && tier !== TIER) continue;
    const favHome = hO < 0 || (Math.abs(hO) < 1e-9 && hoO <= aoO);
    const fO = favHome ? hO : -hO, fC = favHome ? hC : -hC;
    const line = fC < fO - 0.01 ? 'UP' : fC > fO + 0.01 ? 'DOWN' : 'SAME';
    const fpO = favHome ? hoO : aoO, fpC = favHome ? hoC : aoC;
    const water = fpC < fpO - W ? 'DOWN' : fpC > fpO + W ? 'UP' : 'SAME';
    const tline = tlC > tlO + 0.01 ? 'UP' : tlC < tlO - 0.01 ? 'DOWN' : 'SAME';
    const owater = ovC < ovO - W ? 'DOWN' : ovC > ovO + W ? 'UP' : 'SAME';
    const fi = favHome ? 0 : 2, di = favHome ? 2 : 0;
    const price = { fav: [xo[fi], xc[fi]], draw: [xo[1], xc[1]], dog: [xo[di], xc[di]] };
    const mv = s => price[s][1] / price[s][0] - 1;
    const favX = mv('fav') < -R ? 'shortened' : mv('fav') > R ? 'drifted' : 'steady';
    const drawX = mv('draw') < -R ? 'shortened' : mv('draw') > R ? 'drifted' : 'steady';
    const ahToward = line === 'UP' || (line === 'SAME' && water === 'DOWN') ? 'fav' : line === 'DOWN' || (line === 'SAME' && water === 'UP') ? 'dog' : null;
    const pats = [`AH line ${line} + fav water ${water}`, `goal line ${tline} + over water ${owater}`, `1X2 fav price ${favX}`, `1X2 draw price ${drawX}`, `1X2 fav ${favX} + draw ${drawX}`];
    if (Math.abs(fC - fO) >= 0.49) pats.push(`AH line ${line} ≥ 0.5`);
    if (ahToward === 'fav' && favX === 'drifted') pats.push('AH toward fav but 1X2 fav drifted');
    if (ahToward === 'dog' && favX === 'shortened') pats.push('AH toward dog but 1X2 fav shortened');
    const d = ft[0] - ft[1], res = d > 0 ? 0 : d === 0 ? 1 : 2;
    const won = { fav: res === fi, draw: res === 1, dog: res === di };
    const r = {}, band = {};
    for (const s of SIDES) { r[s] = [won[s] ? price[s][0] - 1 : -1, won[s] ? price[s][1] - 1 : -1]; band[s] = bandOf(price[s][1]); }
    rows.push({ month: v[ix.Date].slice(0, 7), pats, r, band });
  }
}
const months = [...new Set(rows.map(x => x.month))].sort();

// blind ROI at the closing price by side + price band → expected return of any bet there
const blind = {};
for (const x of rows) for (const s of SIDES) { const k = `${s}|${x.band[s]}`; const b = blind[k] || (blind[k] = [0, 0]); b[0] += x.r[s][1]; b[1]++; }
const blindOf = (x, s) => { const b = blind[`${s}|${x.band[s]}`]; return b[0] / b[1]; };

const P = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
function stat(L, s) {
  let n = 0, sum = 0, s2 = 0, vb = 0, op = 0; const bym = {};
  for (const x of L) { const y = x.r[s][1]; n++; sum += y; s2 += y * y; vb += y - blindOf(x, s); op += x.r[s][0]; bym[x.month] = (bym[x.month] || 0) + y; }
  const m = sum / n, se = Math.sqrt(Math.max(0, s2 / n - m * m) / n);
  return { n, roi: m, se, vb: vb / n, op: op / n, pos: Object.values(bym).filter(y => y > 0).length, mons: Object.keys(bym).length };
}
const show = (label, L, s) => {
  if (L.length < 300) return null;
  const t = stat(L, s);
  console.log(`  ${(label + ' → ' + s).padEnd(58)} n ${String(t.n).padStart(6)} · at close ${P(t.roi).padStart(6)} ± ${(t.se * 100).toFixed(1)} (${t.pos}/${t.mons} mo) · vs blind same price ${P(t.vb).padStart(6)}${(t.roi / (t.se || 1)) >= 2 ? ' ◀' : ''} · at 1X2 opening ${P(t.op)}`);
  return t;
};

console.log(`1X2 MOVEMENT SETUPS — Bet365 dataset, ${rows.length} matches, ${months[0]} … ${months.at(-1)}${TIER ? `, tier ${TIER}` : ''}`);
console.log('Bets at Bet365\'s CLOSING 1X2 price; favourite = shorter side at the Asian opening.\n');
console.log('BLIND:'); for (const s of SIDES) show('every match', rows, s);
const PATS = [...new Set(rows.flatMap(x => x.pats))].sort();
const all = [];
for (const p of PATS) {
  const L = rows.filter(x => x.pats.includes(p));
  console.log(`\n${p}  (${(100 * L.length / rows.length).toFixed(1)}% of matches)`);
  for (const s of SIDES) { const t = show(p, L, s); if (t) all.push({ p, s, ...t }); }
}
const zs = all.map(t => t.roi / t.se), vbz = all.map(t => t.vb / t.se);
console.log(`\nSUMMARY: ${all.length} pattern × side pairs. Positive at the closing price: ${all.filter(t => t.roi > 0).length} (${all.filter(t => t.roi / t.se >= 2).length} at ≥ 2 s.e.). Beat blind at the same price by ≥ 2 s.e.: ${vbz.filter(z => z >= 2).length}, worse by ≥ 2 s.e.: ${vbz.filter(z => z <= -2).length} (~${Math.round(all.length * 0.023)} each way expected by chance).`);
console.log(' best 8 at the closing price:');
for (const t of all.sort((a, b) => b.roi - a.roi).slice(0, 8)) console.log(`  ${P(t.roi).padStart(6)} ± ${(t.se * 100).toFixed(1)} · vs blind ${P(t.vb)} · ${t.pos}/${t.mons} mo · n ${t.n} · ${t.p} → ${t.s}`);

// walk-forward: choose pattern × side on earlier months (ROI at close ≥ MIN_ROI, z ≥ MIN_Z, n ≥ MIN_N)
const picks = [];
for (let mi = TRAIN; mi < months.length; mi++) {
  const train = rows.filter(x => x.month < months[mi]), test = rows.filter(x => x.month === months[mi]);
  const sel = [];
  for (const p of PATS) { const L = train.filter(x => x.pats.includes(p)); for (const s of SIDES) { if (L.length < MIN_N) continue; const t = stat(L, s); if (t.roi >= MIN_ROI && t.roi / t.se >= MIN_Z) sel.push(`${p}|${s}`); } }
  for (const x of test) { const used = new Set(); for (const k of sel) { const [p, s] = k.split('|'); if (x.pats.includes(p) && !used.has(s)) { used.add(s); picks.push({ month: x.month, y: x.r[s][1], vb: x.r[s][1] - blindOf(x, s) }); } } }
  console.log(`  walk-forward ${months[mi]}: ${sel.length} pairs chosen${sel.length ? ' — ' + sel.slice(0, 3).join(', ') + (sel.length > 3 ? ' …' : '') : ''}`);
}
if (picks.length) {
  const m = picks.reduce((a, b) => a + b.y, 0) / picks.length, se = Math.sqrt(picks.reduce((a, b) => a + (b.y - m) ** 2, 0) / picks.length / picks.length);
  const bym = {}; for (const b of picks) bym[b.month] = (bym[b.month] || 0) + b.y;
  console.log(`WALK-FORWARD RESULT: ${picks.length} bets, ${P(m)} ± ${(se * 100).toFixed(1)} at the closing price, vs blind ${P(picks.reduce((a, b) => a + b.vb, 0) / picks.length)}, ${Object.values(bym).filter(y => y > 0).length}/${Object.keys(bym).length} months positive`);
} else console.log('WALK-FORWARD RESULT: no pattern × side ever qualified on earlier months');
