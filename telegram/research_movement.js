'use strict';
/**
 * Asian odds-movement "setups" — do they pay? (research, added 2027-01-01, user question).
 *
 * The popular systems read how the Asian handicap moves from opening to closing:
 *   line up / down  (升盘 / 降盘: the favourite gives more / fewer goals at the close)
 *   water down / up (降水 / 升水: the favourite's price shortens / lengthens)
 * e.g. "line up + water down = genuine favourite, back it", "line up + water up =
 * trap, back the dog", "line down + water up = weak favourite, back the dog";
 * the Western versions are steam chasing (back whatever the market moved toward)
 * and fading it. Same idea on totals: goal line up / down × Over price.
 *
 * Data: static/data/Bet365 (opening + closing AH / goal line, FT score). Favourite
 * fixed at the OPENING. Every pattern is bet at Bet365's CLOSING line + price — the
 * first moment the whole move is known (quarter lines settled exactly). Also shown
 * at the opening price (not bettable — you don't know the move yet; it only says
 * where the information is). Stability: months positive, first half vs second half.
 *
 *   node research_movement.js [--tier TOP|MAJOR|OTHER]
 */
const fs = require('fs');
const path = require('path');
const { classifyLeague } = require('./engine');

const DIR = path.join(__dirname, '..', 'static', 'data', 'Bet365');
const TIER = process.argv.includes('--tier') ? process.argv[process.argv.indexOf('--tier') + 1] : null;
const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };
function asian(x, price) {
  const r = y => (y > 0.01 ? price - 1 : y < -0.01 ? -1 : 0);
  const fr = Math.round(x * 4) / 4;
  if (Math.abs(fr * 2 - Math.round(fr * 2)) > 1e-9) return (r(fr + 0.25) + r(fr - 0.25)) / 2;
  return r(fr);
}
const W = 0.03; // price change that counts as a water move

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
    const tlO = g('Total Line Opening'), ovO = g('Over Odds Opening'), unO = g('Under Odds Opening');
    const tlC = g('Total Line Closing'), ovC = g('Over Odds Closing'), unC = g('Under Odds Closing');
    if ([hO, hoO, aoO, hC, hoC, aoC, tlO, ovO, unO, tlC, ovC, unC].some(z => z == null) || ![hoO, aoO, hoC, aoC, ovO, unO, ovC, unC].every(z => z > 1)) continue;
    const tier = classifyLeague(v[ix.League] || '');
    if (TIER && tier !== TIER) continue;
    const favHome = hO < 0 || (Math.abs(hO) < 1e-9 && hoO <= aoO);
    const d = ft[0] - ft[1], tot = ft[0] + ft[1];
    // favourite's own handicap (negative = gives goals) at opening / closing
    const fO = favHome ? hO : -hO, fC = favHome ? hC : -hC;
    const line = fC < fO - 0.01 ? 'up' : fC > fO + 0.01 ? 'down' : 'same'; // up = gives more (升盘)
    const fpO = favHome ? hoO : aoO, fpC = favHome ? hoC : aoC;
    const water = fpC < fpO - W ? 'down' : fpC > fpO + W ? 'up' : 'same';
    const tline = tlC > tlO + 0.01 ? 'up' : tlC < tlO - 0.01 ? 'down' : 'same';
    const owater = ovC < ovO - W ? 'down' : ovC > ovO + W ? 'up' : 'same';
    const sgn = favHome ? 1 : -1;
    rows.push({
      month: v[ix.Date].slice(0, 7), tier, line, water, tline, owater, lineSize: Math.abs(fC - fO), favLineC: Math.abs(fC),
      r: {
        fav: [asian(sgn * d + fO, fpO), asian(sgn * d + fC, fpC)],
        dog: [asian(-sgn * d - fO, favHome ? aoO : hoO), asian(-sgn * d - fC, favHome ? aoC : hoC)],
        over: [asian(tot - tlO, ovO), asian(tot - tlC, ovC)],
        under: [asian(tlO - tot, unO), asian(tlC - tot, unC)],
      },
    });
  }
}
const months = [...new Set(rows.map(r => r.month))].sort(), half = months[Math.floor(months.length / 2)];

function stat(list, bet, at) {
  let n = 0, s = 0, s2 = 0; const bym = new Map();
  for (const r of list) { const x = r.r[bet][at]; n++; s += x; s2 += x * x; const m = bym.get(r.month) || [0, 0]; m[0] += x; m[1]++; bym.set(r.month, m); }
  if (!n) return null;
  const mean = s / n, se = Math.sqrt(Math.max(0, s2 / n - mean * mean) / n);
  const h1 = list.filter(r => r.month < half), h2 = list.filter(r => r.month >= half);
  const avg = L => (L.length ? L.reduce((t, r) => t + r.r[bet][at], 0) / L.length : NaN);
  return { n, roi: mean, se, pos: [...bym.values()].filter(([a]) => a > 0).length, mons: bym.size, h1: avg(h1), h2: avg(h2) };
}
const P = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
function line(label, list, bet) {
  const c = stat(list, bet, 1), o = stat(list, bet, 0);
  if (!c || c.n < 300) return;
  const z = c.roi / (c.se || 1);
  console.log(`  ${label.padEnd(44)} n ${String(c.n).padStart(6)} · at close ${P(c.roi).padStart(6)} ± ${(c.se * 100).toFixed(1)} (${c.pos}/${c.mons} mo, halves ${P(c.h1)} / ${P(c.h2)})${z >= 2 ? ' ◀' : ''} · at opening ${P(o.roi)}`);
}

console.log(`Bet365 dataset: ${rows.length} matches, ${months[0]} … ${months[months.length - 1]}${TIER ? `, tier ${TIER}` : ''}\n`);
console.log('BLIND (every match):');
for (const b of ['fav', 'dog', 'over', 'under']) line(b, rows, b);

const LN = { up: 'line UP (fav gives more)', down: 'line DOWN (fav gives less)', same: 'line SAME' };
const WN = { down: 'fav water DOWN', up: 'fav water UP', same: 'fav water SAME' };
console.log('\nASIAN HANDICAP — opening → closing pattern (favourite fixed at the opening):');
for (const l of ['up', 'same', 'down']) for (const w of ['down', 'same', 'up']) {
  const L = rows.filter(r => r.line === l && r.water === w);
  console.log(` ${LN[l]} + ${WN[w]}  (${(100 * L.length / rows.length).toFixed(1)}% of matches)`);
  line('back favourite', L, 'fav'); line('back underdog', L, 'dog');
}
console.log('\nBIG LINE MOVES (≥ 0.5 goal):');
for (const l of ['up', 'down']) { const L = rows.filter(r => r.line === l && r.lineSize >= 0.49); console.log(` ${LN[l]} by ≥ 0.5`); line('back favourite', L, 'fav'); line('back underdog', L, 'dog'); }

console.log('\nSTEAM / FADE (side the market moved toward = line up or water down for the fav, else the dog):');
const toward = r => (r.line === 'up' || (r.line === 'same' && r.water === 'down') ? 'fav' : r.line === 'down' || (r.line === 'same' && r.water === 'up') ? 'dog' : null);
const moved = rows.filter(r => toward(r));
const steamL = moved.map(r => ({ ...r, r: { s: r.r[toward(r)] } })), fadeL = moved.map(r => ({ ...r, r: { s: r.r[toward(r) === 'fav' ? 'dog' : 'fav'] } }));
line('follow the move (steam)', steamL, 's'); line('fade the move', fadeL, 's');

const TN = { up: 'goal line UP', down: 'goal line DOWN', same: 'goal line SAME' };
const ON = { down: 'over water DOWN', up: 'over water UP', same: 'over water SAME' };
console.log('\nGOALS — opening → closing pattern:');
for (const l of ['up', 'same', 'down']) for (const w of ['down', 'same', 'up']) {
  const L = rows.filter(r => r.tline === l && r.owater === w);
  console.log(` ${TN[l]} + ${ON[w]}  (${(100 * L.length / rows.length).toFixed(1)}%)`);
  line('back over', L, 'over'); line('back under', L, 'under');
}
console.log(`\n◀ = at least 2 standard errors above zero at the closing price. ${9 * 2 * 2 + 4 + 2} patterns × bets tested here, so ~1–2 ◀ are expected by chance alone.`);
