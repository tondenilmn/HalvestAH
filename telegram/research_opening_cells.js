'use strict';
/**
 * Can any combination of Bet365 OPENING odds pick bets that pay? (research, added
 * 2026-12-31, user question).
 *
 * Data: static/data/Bet365 (opening + closing AH / goal line / 1X2, HT + FT).
 * Every match is described only by what is known at the opening: tier, favourite
 * side, |AH line| , favourite's AH price band, goal line, Over price band, 1X2 draw
 * price band. A "cell" = one value of 1, 2 or 3 of those features. Each cell is
 * tried with 7 bets, all at Bet365's OPENING line and price: AH favourite / dog,
 * Over / Under, 1X2 home / draw / away (quarter lines settled exactly).
 *
 * Walk-forward by month: cells are chosen on earlier months only (n ≥ MIN_N,
 * ROI z ≥ MIN_Z, ROI ≥ MIN_ROI), then every bet of the chosen cells in the test
 * month is placed once per match + bet (a match in several chosen cells counts
 * once). Reported: test ROI at the opening price, the same picks at Bet365's
 * CLOSING line + price, blind betting, and by bet type.
 *
 *   node research_opening_cells.js [--min-n 400] [--min-z 3] [--min-roi 3] [--train 6]
 */
const fs = require('fs');
const path = require('path');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d);
const MIN_N = arg('--min-n', 400), MIN_Z = arg('--min-z', 3), MIN_ROI = arg('--min-roi', 3) / 100, TRAIN = arg('--train', 6);
const DIR = path.join(__dirname, '..', 'static', 'data', 'Bet365');

const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };

// Return per unit of a two-way Asian bet: margin x = (side's goals − other's) + side's handicap (or total − line).
function asian(x, price) {
  const r = y => (y > 0.01 ? price - 1 : y < -0.01 ? -1 : 0);
  const fr = Math.round(x * 4) / 4;
  if (Math.abs(fr * 2 - Math.round(fr * 2)) > 1e-9) return (r(fr + 0.25) + r(fr - 0.25)) / 2; // quarter line
  return r(fr);
}

function band(v, cuts, labels) { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels[labels.length - 1]; }

function load() {
  const rows = [];
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(',');
    const ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) {
      const v = l.split(','); if (v.length !== H.length) continue;
      const g = k => num(v[ix[k]]);
      const ft = score(v[ix['FT Result']]); if (!ft) continue;
      const hO = g('Home AH Opening'), hoO = g('Home Odds Opening'), aoO = g('Away Odds Opening');
      const tlO = g('Total Line Opening'), ovO = g('Over Odds Opening'), unO = g('Under Odds Opening');
      const hC = g('Home AH Closing'), hoC = g('Home Odds Closing'), aoC = g('Away Odds Closing');
      const tlC = g('Total Line Closing'), ovC = g('Over Odds Closing'), unC = g('Under Odds Closing');
      const x1 = ['Home', 'Draw', 'Away'].map(s => g(`1X2 ${s} Opening`)), xc = ['Home', 'Draw', 'Away'].map(s => g(`1X2 ${s} Closing`));
      if ([hO, hoO, aoO, tlO, ovO, unO, hC, hoC, aoC, tlC, ovC, unC].some(z => z == null) || !(hoO > 1 && aoO > 1 && ovO > 1 && unO > 1)) continue;
      // favourite at the opening: negative home handicap = home favourite; level → shorter price
      const favHome = hO < 0 || (Math.abs(hO) < 1e-9 && hoO <= aoO);
      const favPrice = favHome ? hoO : aoO;
      const d = ft[0] - ft[1], tot = ft[0] + ft[1];
      const x12ok = x1.every(z => z > 1) && xc.every(z => z > 1);
      const res = d > 0 ? 0 : d === 0 ? 1 : 2;
      const date = v[ix.Date];
      rows.push({
        month: date.slice(0, 7), key: `${date}|${v[ix.Time]}|${v[ix['Home Team']]}|${v[ix['Away Team']]}`,
        f: {
          tier: classifyLeague(v[ix.League] || ''),
          side: Math.abs(hO) < 1e-9 ? 'level' : favHome ? 'homeFav' : 'awayFav',
          line: band(Math.abs(hO), [0.125, 0.375, 0.625, 0.875, 1.125, 1.625], ['0', '0.25', '0.5', '0.75', '1', '1.25-1.5', '1.75+']),
          favPr: band(favPrice, [1.85, 1.95, 2.05], ['<1.85', '1.85-1.95', '1.95-2.05', '2.05+']),
          tl: band(tlO, [2.125, 2.375, 2.625, 2.875, 3.125], ['≤2', '2.25', '2.5', '2.75', '3', '3.25+']),
          ovPr: band(ovO, [1.85, 1.95, 2.05], ['<1.85', '1.85-1.95', '1.95-2.05', '2.05+']),
          draw: x12ok ? band(x1[1], [3.2, 3.5, 4.0], ['<3.2', '3.2-3.5', '3.5-4', '4+']) : 'na',
        },
        // returns per bet: [at opening, at closing] (same side, Bet365's closing line + price)
        bets: {
          AHfav: favHome ? [asian(d + hO, hoO), asian(d + hC, hoC)] : [asian(-d - hO, aoO), asian(-d - hC, aoC)],
          AHdog: favHome ? [asian(-d - hO, aoO), asian(-d - hC, aoC)] : [asian(d + hO, hoO), asian(d + hC, hoC)],
          Over: [asian(tot - tlO, ovO), asian(tot - tlC, ovC)],
          Under: [asian(tlO - tot, unO), asian(tlC - tot, unC)],
          ...(x12ok ? Object.fromEntries(['1X2home', '1X2draw', '1X2away'].map((k, i) => [k, [res === i ? x1[i] - 1 : -1, res === i ? xc[i] - 1 : -1]])) : {}),
        },
      });
    }
  }
  return rows;
}

const FEATS = ['tier', 'side', 'line', 'favPr', 'tl', 'ovPr', 'draw'];
const BETS = ['AHfav', 'AHdog', 'Over', 'Under', '1X2home', '1X2draw', '1X2away'];
const COMBOS = [];
for (let a = 0; a < FEATS.length; a++) {
  COMBOS.push([FEATS[a]]);
  for (let b = a + 1; b < FEATS.length; b++) {
    COMBOS.push([FEATS[a], FEATS[b]]);
    for (let c = b + 1; c < FEATS.length; c++) COMBOS.push([FEATS[a], FEATS[b], FEATS[c]]);
  }
}
const cellKeys = r => COMBOS.map(cb => cb.map(k => `${k}=${r.f[k]}`).join('&'));

function stats(rows) { // Map cell|bet → {n, s, ss}
  const m = new Map();
  for (const r of rows) for (const ck of cellKeys(r)) for (const b of BETS) {
    const x = r.bets[b]; if (!x) continue;
    const k = `${ck}|${b}`; let e = m.get(k); if (!e) m.set(k, (e = { n: 0, s: 0, ss: 0 }));
    e.n++; e.s += x[0]; e.ss += x[0] * x[0];
  }
  return m;
}

function pickCells(m) {
  const out = new Set();
  for (const [k, e] of m) {
    if (e.n < MIN_N) continue;
    const mean = e.s / e.n, sd = Math.sqrt(Math.max(e.ss / e.n - mean * mean, 1e-9));
    if (mean >= MIN_ROI && mean / (sd / Math.sqrt(e.n)) >= MIN_Z) out.add(k);
  }
  return out;
}

const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
function summary(L, label) {
  if (!L.length) return `  ${label.padEnd(30)}      0`;
  const o = L.reduce((t, b) => t + b.r[0], 0) / L.length, c = L.reduce((t, b) => t + b.r[1], 0) / L.length;
  const sd = Math.sqrt(L.reduce((t, b) => t + (b.r[0] - o) ** 2, 0) / L.length) / Math.sqrt(L.length);
  const byM = {}; for (const b of L) byM[b.month] = (byM[b.month] || 0) + b.r[0];
  const pos = Object.values(byM).filter(v => v > 0).length;
  return `  ${label.padEnd(30)} ${String(L.length).padStart(6)} · opening ROI ${pct(o).padStart(7)} ± ${(sd * 100).toFixed(1)} · ${pos}/${Object.keys(byM).length} months + · same picks at closing ${pct(c)}`;
}

function main() {
  const t0 = Date.now();
  const rows = load();
  const months = [...new Set(rows.map(r => r.month))].sort();
  console.log(`OPENING-ODDS CELLS — ${rows.length} Bet365 matches, ${months[0]}…${months[months.length - 1]}, ${COMBOS.length} feature combinations × ${BETS.length} bets`);
  console.log(`Selection on earlier months only: n ≥ ${MIN_N}, ROI ≥ ${pct(MIN_ROI)}, z ≥ ${MIN_Z}; first ${TRAIN} months training only.\n`);

  // Blind, all months
  console.log('BLIND (every match, all months):');
  for (const b of BETS) {
    const L = rows.filter(r => r.bets[b]).map(r => ({ r: r.bets[b], month: r.month }));
    console.log(summary(L, b));
  }

  const picks = [], perMonth = [];
  for (let mi = TRAIN; mi < months.length; mi++) {
    const train = rows.filter(r => r.month < months[mi]), test = rows.filter(r => r.month === months[mi]);
    const sel = pickCells(stats(train));
    let nb = 0;
    for (const r of test) {
      const cks = cellKeys(r);
      for (const b of BETS) {
        if (!r.bets[b]) continue;
        const hit = cks.filter(ck => sel.has(`${ck}|${b}`));
        if (hit.length) { picks.push({ r: r.bets[b], month: r.month, bet: b, cells: hit, tier: r.f.tier }); nb++; }
      }
    }
    perMonth.push(`${months[mi]}: ${sel.size} cells chosen, ${nb} bets`);
    process.stderr.write(`  ${months[mi]} ${sel.size} cells, ${nb} bets\n`);
  }

  console.log(`\nWALK-FORWARD TEST (${months.length - TRAIN} months, one bet per match + bet type):`);
  console.log(perMonth.map(s => '  ' + s).join('\n'));
  console.log(summary(picks, 'all chosen bets'));
  for (const b of BETS) console.log(summary(picks.filter(p => p.bet === b), '  ' + b));
  for (const t of ['TOP', 'MAJOR', 'OTHER']) console.log(summary(picks.filter(p => p.tier === t), '  tier ' + t));

  // Cells chosen in the last training round that also paid in the test months they were used
  const byCell = new Map();
  for (const p of picks) for (const c of p.cells) { const k = `${c} → ${p.bet}`; const e = byCell.get(k) || { n: 0, s: 0, sc: 0, m: new Set() }; e.n++; e.s += p.r[0]; e.sc += p.r[1]; e.m.add(p.month); byCell.set(k, e); }
  const top = [...byCell.entries()].filter(([, e]) => e.n >= 200).sort((a, b) => b[1].s / b[1].n - a[1].s / a[1].n);
  console.log(`\nCELLS BY TEST RESULT (≥ 200 test bets; a bet can sit in several cells): ${top.length}`);
  for (const [k, e] of (top.length > 25 ? [...top.slice(0, 15), ['…', null], ...top.slice(-10)] : top)) {
    if (!e) { console.log('  …'); continue; }
    console.log(`  ${pct(e.s / e.n).padStart(7)} open · ${pct(e.sc / e.n).padStart(7)} close · ${String(e.n).padStart(5)} bets · ${e.m.size} months · ${k}`);
  }
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
main();
