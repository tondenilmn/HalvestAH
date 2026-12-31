'use strict';
/**
 * BTTS No in high-scoring leagues (research, added 2026-12-31, user question about
 * a Tipstrr tipster who bet BTTS No in leagues that score a lot).
 *
 * The dataset has no BTTS prices, so BTTS is priced from Bet365's own AH + goal
 * line (opening and closing) → μ / s (market_fit) → scoreline model, recalibrated
 * by probability bin on earlier months. Leagues are described by earlier months
 * only (walk-forward): goals per match, BTTS rate, and BTTS rate minus the model.
 * Test: BTTS No in each group vs that price, and after an assumed 7% margin.
 *
 *   node research_btts_league.js [--train 6] [--min-league 80]
 */
const fs = require('fs');
const path = require('path');
const MF = require('./market_fit');
const FM = require('./fair_model.js');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d);
const TRAIN = arg('--train', 6), MINL = arg('--min-league', 80), MARGIN = 0.07;
const DIR = path.join(__dirname, '..', 'static', 'data', 'Bet365');

const memo = new Map();
function pBtts(mu, s) {
  const k = `${(mu / 0.02 | 0)}|${(s / 0.02 | 0)}`; let v = memo.get(k);
  if (v === undefined) { const [lh, la] = MF.lam(mu, s), P = FM.scoreGrid(lh, la); let b = 0, t = 0;
    for (let i = 0; i < P.length; i++) for (let j = 0; j < P[i].length; j++) { t += P[i][j]; if (i && j) b += P[i][j]; } v = b / t; memo.set(k, v); }
  return v;
}
const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };

function load() {
  const rows = [];
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(','), ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) {
      const v = l.split(','); if (v.length !== H.length) continue;
      const g = k => num(v[ix[k]]), ft = score(v[ix['FT Result']]); if (!ft) continue;
      const P = {};
      for (const w of ['Opening', 'Closing']) {
        const fit = MF.fitPrices({ ah: g('Home AH ' + w), ho: g('Home Odds ' + w), ao: g('Away Odds ' + w), tl: g('Total Line ' + w), ov: g('Over Odds ' + w), un: g('Under Odds ' + w) });
        if (!fit) break; P[w] = pBtts(fit.mu, fit.s);
      }
      if (P.Closing == null || P.Opening == null) continue;
      rows.push({ month: v[ix.Date].slice(0, 7), lg: v[ix.League], tier: classifyLeague(v[ix.League] || ''), tl: g('Total Line Closing'),
        goals: ft[0] + ft[1], btts: ft[0] > 0 && ft[1] > 0 ? 1 : 0, po: P.Opening, pc: P.Closing });
    }
  }
  return rows;
}

const NB = 20, bin = p => Math.min(NB - 1, Math.floor(p * NB));
const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

function main() {
  const t0 = Date.now(), rows = load(), months = [...new Set(rows.map(r => r.month))].sort();
  const byM = new Map(); for (const r of rows) { if (!byM.has(r.month)) byM.set(r.month, []); byM.get(r.month).push(r); }
  console.log(`BTTS NO BY LEAGUE SCORING — ${rows.length} matches, ${months[0]}…${months.at(-1)}, ${months.length - TRAIN} test months`);
  let a = 0, mo = 0, mc = 0; for (const r of rows) { a += r.btts; mo += r.po; mc += r.pc; }
  console.log(`BTTS yes all matches: actual ${(a / rows.length * 100).toFixed(1)}%, model from opening ${(mo / rows.length * 100).toFixed(1)}%, from closing ${(mc / rows.length * 100).toFixed(1)}%\n`);

  // cumulative: league → [n, goals, btts, Σpc] ; calibration bins per price moment
  const LG = new Map(), CAL = { po: new Float64Array(NB * 2), pc: new Float64Array(NB * 2) };
  const add = r => {
    const e = LG.get(r.lg) || [0, 0, 0, 0]; e[0]++; e[1] += r.goals; e[2] += r.btts; e[3] += r.pc; LG.set(r.lg, e);
    for (const k of ['po', 'pc']) { CAL[k][bin(r[k]) * 2] += r[k]; CAL[k][bin(r[k]) * 2 + 1] += r.btts; }
  };
  for (let i = 0; i < TRAIN; i++) byM.get(months[i]).forEach(add);

  const bets = [];
  for (let mi = TRAIN; mi < months.length; mi++) {
    const calNo = (k, p) => { const b = bin(p), s = CAL[k][b * 2]; const py = s > 30 ? Math.min(0.99, p * CAL[k][b * 2 + 1] / s) : p; return 1 - py; };
    for (const r of byM.get(months[mi])) {
      const e = LG.get(r.lg); if (!e || e[0] < MINL) continue;
      const no = 1 - r.btts;
      bets.push({ month: r.month, lg: r.lg, tier: r.tier, tl: r.tl, gpm: e[1] / e[0], br: e[2] / e[0], res: (e[2] - e[3]) / e[0], ln: e[0],
        ro: no / calNo('po', r.po) - 1, rc: no / calNo('pc', r.pc) - 1, no, qc: calNo('pc', r.pc) });
    }
    byM.get(months[mi]).forEach(add);
  }

  const line = (L, label) => {
    if (L.length < 30) return `  ${label.padEnd(30)} ${String(L.length).padStart(6)}`;
    const avg = k => L.reduce((t, b) => t + b[k], 0) / L.length, o = avg('rc'), se = Math.sqrt(L.reduce((t, b) => t + (b.rc - o) ** 2, 0)) / L.length;
    const pm = {}; for (const b of L) pm[b.month] = (pm[b.month] || 0) + b.rc;
    return `  ${label.padEnd(30)} ${String(L.length).padStart(6)} · BTTS No ${(avg('no') * 100).toFixed(1)}% vs price ${(avg('qc') * 100).toFixed(1)}% · ROI at fair: closing ${pct(o).padStart(6)} ± ${(se * 100).toFixed(1)} (${Object.values(pm).filter(v => v > 0).length}/${Object.keys(pm).length} mo), opening ${pct(avg('ro')).padStart(6)} · after ${Math.round(MARGIN * 100)}% margin ${pct((1 + o) / (1 + MARGIN) - 1).padStart(6)}`;
  };
  const group = (title, key, cuts, labels) => {
    console.log(title);
    labels.forEach((lb, i) => console.log(line(bets.filter(b => { const v = key(b); return (i === 0 || v >= cuts[i - 1]) && (i === cuts.length || v < cuts[i]); }), lb)));
    console.log('');
  };
  console.log(`Leagues with ≥ ${MINL} earlier matches; league stats from earlier months only. "price" = model BTTS No from Bet365's AH + goal line, recalibrated.`);
  console.log(line(bets, 'every match') + '\n');
  group('BY LEAGUE GOALS PER MATCH (earlier months):', b => b.gpm, [2.3, 2.5, 2.7, 2.9, 3.1], ['< 2.3', '2.3-2.5', '2.5-2.7', '2.7-2.9', '2.9-3.1', '≥ 3.1']);
  group('BY LEAGUE BTTS RATE (earlier months):', b => b.br, [0.42, 0.47, 0.52, 0.57], ['< 42%', '42-47%', '47-52%', '52-57%', '≥ 57%']);
  group('BY LEAGUE BTTS RATE MINUS PRICE (earlier months — did the league beat the price?):', b => b.res, [-0.04, -0.015, 0.015, 0.04], ['BTTS < price by 4+ pp', '-4…-1.5 pp', '±1.5 pp', '+1.5…+4 pp', 'BTTS > price by 4+ pp']);
  group('BY THE MATCH\'S CLOSING GOAL LINE:', b => b.tl, [2.25, 2.5, 2.75, 3, 3.25], ['< 2.25', '2.25', '2.5', '2.75', '3', '≥ 3.25']);
  console.log('HIGH-SCORING LEAGUES (≥ 2.9 goals / match earlier) × tier:');
  for (const t of ['TOP', 'MAJOR', 'OTHER']) console.log(line(bets.filter(b => b.gpm >= 2.9 && b.tier === t), t));
  console.log('\nHIGH-SCORING LEAGUES × closing goal line:');
  for (const [lo, hi, lb] of [[0, 2.75, '< 2.75'], [2.75, 3.25, '2.75-3'], [3.25, 9, '≥ 3.25']]) console.log(line(bets.filter(b => b.gpm >= 2.9 && b.tl >= lo && b.tl < hi), lb));

  const per = new Map(); for (const b of bets) { if (!per.has(b.lg)) per.set(b.lg, []); per.get(b.lg).push(b); }
  const hi = [...per.entries()].filter(([, L]) => L.length >= 150 && L.at(-1).gpm >= 2.9).sort((x, y) => y[1].at(-1).gpm - x[1].at(-1).gpm);
  console.log(`\nLEAGUES AVERAGING ≥ 2.9 GOALS (≥ 150 test matches), BTTS No in test months:`);
  for (const [lg, L] of hi.slice(0, 40)) console.log(line(L, `${lg.slice(0, 24)} ${L.at(-1).gpm.toFixed(2)}g`));
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
main();
