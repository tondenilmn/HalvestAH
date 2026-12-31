'use strict';
/**
 * Opening-odds combinations on markets the dataset has no price for (research,
 * added 2026-12-31, user question): HT Over/Under 0.5 / 1.5, HT 1X2, 2H Over
 * 0.5 / 1.5, BTTS yes/no, FT Over/Under 1.5 / 2.5 / 3.5.
 *
 * static/data/Bet365 carries only HT/FT scores for these, no prices. So each
 * match's price is Bet365's own: its OPENING AH + goal line (de-vigged) → μ / s
 * (market_fit.js) → scoreline model (fair_model.js; HT = 0.445 of the goals) →
 * probability of every market. The model is biased on some of them (HT O/U,
 * see focus_lib), so it is recalibrated by probability bin on earlier months
 * only. A "cell" = 1-3 opening features (as research_opening_cells.js); cells
 * whose matches beat the calibrated price on earlier months (n, edge, z) are
 * bet in the next month at that price. Test ROI at the calibrated fair price is
 * the edge over Bet365's own AH/TL-implied price — a real bet only pays if it
 * beats Bet365's margin on that market too (shown for an assumed margin).
 *
 *   node research_opening_derived.js [--min-n 400] [--min-z 3] [--min-edge 5] [--train 6]
 */
const fs = require('fs');
const path = require('path');
const MF = require('./market_fit');
const FM = require('./fair_model.js');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d);
const MIN_N = arg('--min-n', 400), MIN_Z = arg('--min-z', 3), MIN_EDGE = arg('--min-edge', 5) / 100, TRAIN = arg('--train', 6);
const DIR = path.join(__dirname, '..', 'static', 'data', 'Bet365');
const HT = 0.445;

// market: [label, assumed Bet365 margin, outcome(ht, ft) → 0/1]
const MK = [
  ['HT Over 0.5', 0.07, (h, f) => h[0] + h[1] > 0], ['HT Under 0.5', 0.07, (h, f) => h[0] + h[1] === 0],
  ['HT Over 1.5', 0.07, (h, f) => h[0] + h[1] > 1], ['HT Under 1.5', 0.07, (h, f) => h[0] + h[1] <= 1],
  ['HT home', 0.10, (h, f) => h[0] > h[1]], ['HT draw', 0.10, (h, f) => h[0] === h[1]], ['HT away', 0.10, (h, f) => h[0] < h[1]],
  ['2H Over 0.5', 0.07, (h, f) => f[0] + f[1] - h[0] - h[1] > 0], ['2H Over 1.5', 0.07, (h, f) => f[0] + f[1] - h[0] - h[1] > 1],
  ['2H Under 0.5', 0.07, (h, f) => f[0] + f[1] - h[0] - h[1] === 0], ['2H Under 1.5', 0.07, (h, f) => f[0] + f[1] - h[0] - h[1] <= 1],
  ['BTTS yes', 0.07, (h, f) => f[0] > 0 && f[1] > 0], ['BTTS no', 0.07, (h, f) => !(f[0] > 0 && f[1] > 0)],
  ['FT Over 1.5', 0.06, (h, f) => f[0] + f[1] > 1], ['FT Under 1.5', 0.06, (h, f) => f[0] + f[1] <= 1],
  ['FT Over 2.5', 0.05, (h, f) => f[0] + f[1] > 2], ['FT Under 2.5', 0.05, (h, f) => f[0] + f[1] <= 2],
  ['FT Over 3.5', 0.06, (h, f) => f[0] + f[1] > 3], ['FT Under 3.5', 0.06, (h, f) => f[0] + f[1] <= 3],
];
const NM = MK.length;

// ── model probabilities on a (μ, s) grid, bilinear lookup ──
const MU0 = 0.3, DMU = 0.05, NMU = 125, S0 = -4.5, DS = 0.05, NS = 181;
const TAB = new Float32Array(NMU * NS * NM);
function probsOf(mu, s) {
  const [lh, la] = MF.lam(mu, s), P = FM.scoreGrid(lh, la), P1 = FM.scoreGrid(lh * HT, la * HT, 0), P2 = FM.scoreGrid(lh * (1 - HT), la * (1 - HT), 0);
  const tot = (G, k) => { let p = 0; for (let i = 0; i < G.length; i++) for (let j = 0; j < G[i].length; j++) if (i + j > k) p += G[i][j]; return p; };
  let hh = 0, hd = 0, bt = 0;
  for (let i = 0; i < P1.length; i++) for (let j = 0; j < P1[i].length; j++) { if (i > j) hh += P1[i][j]; else if (i === j) hd += P1[i][j]; }
  for (let i = 1; i < P.length; i++) for (let j = 1; j < P[i].length; j++) bt += P[i][j];
  const n = G => { let p = 0; for (const r of G) for (const v of r) p += v; return p; }, s1 = n(P1), s2 = n(P2), sf = n(P);
  const o1 = [tot(P1, 0) / s1, tot(P1, 1) / s1], o2 = [tot(P2, 0) / s2, tot(P2, 1) / s2], of = [tot(P, 1) / sf, tot(P, 2) / sf, tot(P, 3) / sf];
  hh /= s1; hd /= s1; bt /= sf;
  return [o1[0], 1 - o1[0], o1[1], 1 - o1[1], hh, hd, 1 - hh - hd, o2[0], o2[1], 1 - o2[0], 1 - o2[1], bt, 1 - bt, of[0], 1 - of[0], of[1], 1 - of[1], of[2], 1 - of[2]];
}
for (let i = 0; i < NMU; i++) for (let j = 0; j < NS; j++) TAB.set(probsOf(MU0 + i * DMU, S0 + j * DS), (i * NS + j) * NM);
function lookup(mu, s) {
  const x = Math.min(Math.max((mu - MU0) / DMU, 0), NMU - 1.001), y = Math.min(Math.max((s - S0) / DS, 0), NS - 1.001);
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j, out = new Float32Array(NM);
  for (let m = 0; m < NM; m++) {
    const g = (a, b) => TAB[(a * NS + b) * NM + m];
    out[m] = g(i, j) * (1 - fx) * (1 - fy) + g(i + 1, j) * fx * (1 - fy) + g(i, j + 1) * (1 - fx) * fy + g(i + 1, j + 1) * fx * fy;
  }
  return out;
}

const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };
const band = (v, cuts, labels) => { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels[labels.length - 1]; };
const FEATS = ['tier', 'side', 'line', 'favPr', 'tl', 'ovPr', 'draw'];
const COMBOS = [];
for (let a = 0; a < FEATS.length; a++) { COMBOS.push([a]); for (let b = a + 1; b < FEATS.length; b++) { COMBOS.push([a, b]); for (let c = b + 1; c < FEATS.length; c++) COMBOS.push([a, b, c]); } }
const CELL = new Map(), CELLNAME = [];
const cellId = k => { let id = CELL.get(k); if (id === undefined) { id = CELLNAME.length; CELL.set(k, id); CELLNAME.push(k); } return id; };

function load() {
  const rows = [];
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(',');
    const ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) {
      const v = l.split(','); if (v.length !== H.length) continue;
      const g = k => num(v[ix[k]]);
      const ft = score(v[ix['FT Result']]), ht = score(v[ix['HT Result']]); if (!ft || !ht || ht[0] > ft[0] || ht[1] > ft[1]) continue;
      const ah = g('Home AH Opening'), ho = g('Home Odds Opening'), ao = g('Away Odds Opening'), tl = g('Total Line Opening'), ov = g('Over Odds Opening'), un = g('Under Odds Opening');
      const fit = MF.fitPrices({ ah, ho, ao, tl, ov, un }); if (!fit) continue;
      const favHome = ah < 0 || (Math.abs(ah) < 1e-9 && ho <= ao);
      const d1 = g('1X2 Draw Opening');
      const f = [classifyLeague(v[ix.League] || ''), Math.abs(ah) < 1e-9 ? 'level' : favHome ? 'homeFav' : 'awayFav',
        band(Math.abs(ah), [0.125, 0.375, 0.625, 0.875, 1.125, 1.625], ['0', '0.25', '0.5', '0.75', '1', '1.25-1.5', '1.75+']),
        band(favHome ? ho : ao, [1.85, 1.95, 2.05], ['<1.85', '1.85-1.95', '1.95-2.05', '2.05+']),
        band(tl, [2.125, 2.375, 2.625, 2.875, 3.125], ['≤2', '2.25', '2.5', '2.75', '3', '3.25+']),
        band(ov, [1.85, 1.95, 2.05], ['<1.85', '1.85-1.95', '1.95-2.05', '2.05+']),
        d1 > 1 ? band(d1, [3.2, 3.5, 4.0], ['<3.2', '3.2-3.5', '3.5-4', '4+']) : 'na'];
      const cells = new Int32Array(COMBOS.length);
      COMBOS.forEach((cb, i) => { cells[i] = cellId(cb.map(k => `${FEATS[k]}=${f[k]}`).join('&')); });
      // real Bet365 opening price where the goal line is exactly 1.5 / 2.5 / 3.5
      const real = {}; if ([1.5, 2.5, 3.5].includes(tl)) { real[`FT Over ${tl}`] = ov; real[`FT Under ${tl}`] = un; }
      rows.push({ month: v[ix.Date].slice(0, 7), tier: f[0], cells, p: lookup(fit.mu, fit.s), hit: Uint8Array.from(MK.map(m => m[2](ht, ft) ? 1 : 0)), real });
    }
  }
  return rows;
}

const NB = 10, binOf = p => Math.min(NB - 1, Math.floor(p * NB));
const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

function main() {
  const t0 = Date.now();
  const rows = load();
  const months = [...new Set(rows.map(r => r.month))].sort();
  const NC = CELLNAME.length;
  console.log(`OPENING-ODDS CELLS ON DERIVED MARKETS — ${rows.length} matches, ${months[0]}…${months.at(-1)}, ${NC} cells × ${NM} markets`);
  console.log(`Price = Bet365's opening AH + goal line → scoreline model, recalibrated per probability bin on earlier months.`);
  console.log(`Selection on earlier months: n ≥ ${MIN_N}, edge over that price ≥ ${pct(MIN_EDGE)}, z ≥ ${MIN_Z}.\n`);

  // model calibration over the whole set (information only)
  console.log('MODEL vs ACTUAL (all months):');
  for (let m = 0; m < NM; m++) { let a = 0, p = 0; for (const r of rows) { a += r.hit[m]; p += r.p[m]; } console.log(`  ${MK[m][0].padEnd(14)} model ${(p / rows.length * 100).toFixed(1)}%  actual ${(a / rows.length * 100).toFixed(1)}%`); }

  // cumulative training stats: per cell × market × bin: [n, Σhit, Σp] ; per market × bin (calibration)
  const C = new Float64Array(NC * NM * NB * 3), G = new Float64Array(NM * NB * 2);
  const add = r => {
    for (let m = 0; m < NM; m++) {
      const b = binOf(r.p[m]), h = r.hit[m], p = r.p[m];
      G[(m * NB + b) * 2] += p; G[(m * NB + b) * 2 + 1] += h;
      for (const c of r.cells) { const o = ((c * NM + m) * NB + b) * 3; C[o]++; C[o + 1] += h; C[o + 2] += p; }
    }
  };
  const byMonth = new Map(); for (const r of rows) { if (!byMonth.has(r.month)) byMonth.set(r.month, []); byMonth.get(r.month).push(r); }
  for (let mi = 0; mi < TRAIN; mi++) byMonth.get(months[mi]).forEach(add);

  const picks = [];
  for (let mi = TRAIN; mi < months.length; mi++) {
    // calibration factor per market × bin (actual / model), earlier months only
    const cal = new Float64Array(NM * NB);
    for (let i = 0; i < NM * NB; i++) cal[i] = G[i * 2] > 50 ? G[i * 2 + 1] / G[i * 2] : 1;
    // choose cells
    const sel = new Uint8Array(NC * NM); let ns = 0;
    for (let c = 0; c < NC; c++) for (let m = 0; m < NM; m++) {
      let n = 0, h = 0, e = 0, v = 0;
      for (let b = 0; b < NB; b++) { const o = ((c * NM + m) * NB + b) * 3; if (!C[o]) continue; const pc = Math.min(C[o + 2] * cal[m * NB + b] / C[o], 0.99); n += C[o]; h += C[o + 1]; e += C[o + 2] * cal[m * NB + b]; v += C[o] * pc * (1 - pc); }
      if (n < MIN_N || !e) continue;
      if (h / e - 1 >= MIN_EDGE && (h - e) / Math.sqrt(v) >= MIN_Z) { sel[c * NM + m] = 1; ns++; }
    }
    let nb = 0;
    for (const r of byMonth.get(months[mi])) for (let m = 0; m < NM; m++) {
      let hitCells = null; for (const c of r.cells) if (sel[c * NM + m]) (hitCells ||= []).push(c);
      if (!hitCells) continue;
      const pc = Math.min(r.p[m] * cal[m * NB + binOf(r.p[m])], 0.99);
      const ret = r.hit[m] / pc - 1, rp = r.real[MK[m][0]];
      picks.push({ month: r.month, m, tier: r.tier, ret, retM: r.hit[m] / (pc * (1 + MK[m][1])) - 1, real: rp ? (r.hit[m] ? rp - 1 : -1) : null, cells: hitCells });
      nb++;
    }
    process.stderr.write(`  ${months[mi]}: ${ns} cells, ${nb} bets\n`);
    console.log(`  test ${months[mi]}: ${ns} cells chosen, ${nb} bets`);
    byMonth.get(months[mi]).forEach(add);
  }

  const summ = (L, label) => {
    if (!L.length) return `  ${label.padEnd(26)}      0`;
    const o = L.reduce((t, b) => t + b.ret, 0) / L.length, mm = L.reduce((t, b) => t + b.retM, 0) / L.length;
    const se = Math.sqrt(L.reduce((t, b) => t + (b.ret - o) ** 2, 0) / L.length / L.length);
    const byM = {}; for (const b of L) byM[b.month] = (byM[b.month] || 0) + b.ret;
    const R = L.filter(b => b.real != null), rr = R.length ? R.reduce((t, b) => t + b.real, 0) / R.length : null;
    return `  ${label.padEnd(26)} ${String(L.length).padStart(6)} · vs model price ${pct(o).padStart(7)} ± ${(se * 100).toFixed(1)} · ${Object.values(byM).filter(v => v > 0).length}/${Object.keys(byM).length} months + · after Bet365 margin ${pct(mm).padStart(7)}${R.length ? ` · real opening price ${pct(rr)} (${R.length})` : ''}`;
  };
  console.log(`\nWALK-FORWARD TEST (${months.length - TRAIN} months, one bet per match + market):`);
  console.log(summ(picks, 'all chosen bets'));
  for (let m = 0; m < NM; m++) console.log(summ(picks.filter(p => p.m === m), `  ${MK[m][0]} (margin ${Math.round(MK[m][1] * 100)}%)`));
  for (const t of ['TOP', 'MAJOR', 'OTHER']) console.log(summ(picks.filter(p => p.tier === t), '  tier ' + t));

  const byCell = new Map();
  for (const p of picks) for (const c of p.cells) { const k = `${CELLNAME[c]} → ${MK[p.m][0]}`; const e = byCell.get(k) || { L: [] }; e.L.push(p); byCell.set(k, e); }
  const top = [...byCell.entries()].filter(([, e]) => e.L.length >= 200).map(([k, e]) => [k, e.L.reduce((t, b) => t + b.ret, 0) / e.L.length, e.L]).sort((a, b) => b[1] - a[1]);
  console.log(`\nCELLS BY TEST RESULT (≥ 200 test bets): ${top.length}`);
  for (const row of (top.length > 25 ? [...top.slice(0, 15), null, ...top.slice(-8)] : top)) {
    if (!row) { console.log('  …'); continue; }
    const [k, o, L] = row;
    const mm = L.reduce((t, b) => t + b.retM, 0) / L.length;
    console.log(`  ${pct(o).padStart(7)} vs model · ${pct(mm).padStart(7)} after margin · ${String(L.length).padStart(5)} bets · ${new Set(L.map(b => b.month)).size} months · ${k}`);
  }
  console.log(`\n${((Date.now() - t0) / 1000).toFixed(0)} s`);
}
main();
