'use strict';
/**
 * Asian odds-movement setups on markets the dataset has no price for (research,
 * added 2027-01-01, user follow-up to research_movement.js): HT O/U 0.5 / 1.5,
 * HT 1X2 (+ HT favourite / underdog), 2H O/U 0.5 / 1.5, BTTS, FT O/U 1.5 / 2.5 / 3.5.
 *
 * The movement (opening → closing AH line × favourite's price, goal line × Over
 * price) is only known at the close, so each market is priced from Bet365's
 * CLOSING AH + goal line (de-vigged → market_fit μ/s → scoreline model, HT = 0.445
 * of the goals), recalibrated by probability bin on earlier months only. Question:
 * does the movement predict these markets beyond what the closing AH + goal line
 * already say? If the closing handicap/total absorbed it (as research_movement.js
 * found on AH / O-U), every pattern sits at ~0 vs that price.
 *
 * Two views: (1) every pattern × market over all test months (~500 tests, so
 * |z| ≈ 3 happens by chance); (2) walk-forward selection: pattern × market pairs
 * with n, edge, z on earlier months, bet in the next month.
 *
 *   node research_movement_derived.js [--min-n 400] [--min-z 3] [--min-edge 3] [--train 6]
 */
const fs = require('fs');
const path = require('path');
const MF = require('./market_fit');
const FM = require('./fair_model.js');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? +process.argv[process.argv.indexOf(k) + 1] : d);
const MIN_N = arg('--min-n', 400), MIN_Z = arg('--min-z', 3), MIN_EDGE = arg('--min-edge', 3) / 100, TRAIN = arg('--train', 6);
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
const W = 0.03;
// extra fav-relative HT markets appended to MK's 19
const MK2 = [...MK.map(m => m[0]), 'HT fav wins', 'HT dog wins'], NM2 = MK2.length, MARG = [...MK.map(m => m[1]), 0.10, 0.10];

function load() {
  const rows = [];
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(DIR, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(',');
    const ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) {
      const v = l.split(','); if (v.length !== H.length) continue;
      const g = k => num(v[ix[k]]);
      const ft = score(v[ix['FT Result']]), ht = score(v[ix['HT Result']]); if (!ft || !ht || ht[0] > ft[0] || ht[1] > ft[1]) continue;
      const hO = g('Home AH Opening'), hoO = g('Home Odds Opening'), aoO = g('Away Odds Opening'), tlO = g('Total Line Opening'), ovO = g('Over Odds Opening');
      const ah = g('Home AH Closing'), ho = g('Home Odds Closing'), ao = g('Away Odds Closing'), tl = g('Total Line Closing'), ov = g('Over Odds Closing'), un = g('Under Odds Closing');
      if ([hO, hoO, aoO, tlO, ovO].some(z => z == null)) continue;
      const fit = MF.fitPrices({ ah, ho, ao, tl, ov, un }); if (!fit) continue;
      const favHome = hO < 0 || (Math.abs(hO) < 1e-9 && hoO <= aoO);
      const fO = favHome ? hO : -hO, fC = favHome ? ah : -ah;
      const line = fC < fO - 0.01 ? 'up' : fC > fO + 0.01 ? 'down' : 'same';
      const fpO = favHome ? hoO : aoO, fpC = favHome ? ho : ao;
      const water = fpC < fpO - W ? 'down' : fpC > fpO + W ? 'up' : 'same';
      const tline = tl > tlO + 0.01 ? 'up' : tl < tlO - 0.01 ? 'down' : 'same';
      const owater = ov < ovO - W ? 'down' : ov > ovO + W ? 'up' : 'same';
      const big = Math.abs(fC - fO) >= 0.49 ? (line === 'up' ? 'AH line UP ≥0.5' : 'AH line DOWN ≥0.5') : null;
      const bigT = Math.abs(tl - tlO) >= 0.49 ? (tline === 'up' ? 'goal line UP ≥0.5' : 'goal line DOWN ≥0.5') : null;
      const pats = [`AH line ${line.toUpperCase()} + fav water ${water.toUpperCase()}`, `goal line ${tline.toUpperCase()} + over water ${owater.toUpperCase()}`];
      if (big) pats.push(big); if (bigT) pats.push(bigT);
      const p0 = lookup(fit.mu, fit.s), p = new Float32Array(NM2); p.set(p0); p[NM] = favHome ? p0[4] : p0[6]; p[NM + 1] = favHome ? p0[6] : p0[4];
      const hit = new Uint8Array(NM2); MK.forEach((m, i) => { hit[i] = m[2](ht, ft) ? 1 : 0; });
      hit[NM] = favHome ? hit[4] : hit[6]; hit[NM + 1] = favHome ? hit[6] : hit[4];
      const real = {}; if ([1.5, 2.5, 3.5].includes(tl)) { real[`FT Over ${tl}`] = ov; real[`FT Under ${tl}`] = un; }
      rows.push({ month: v[ix.Date].slice(0, 7), tier: classifyLeague(v[ix.League] || ''), pats, p, hit, real });
    }
  }
  return rows;
}
const NB = 10, binOf = p => Math.min(NB - 1, Math.floor(p * NB));
const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

function main() {
  const rows = load(), months = [...new Set(rows.map(r => r.month))].sort();
  const byMonth = new Map(); for (const r of rows) { if (!byMonth.has(r.month)) byMonth.set(r.month, []); byMonth.get(r.month).push(r); }
  const PATS = [...new Set(rows.flatMap(r => r.pats))].sort();
  console.log(`MOVEMENT SETUPS ON DERIVED MARKETS — ${rows.length} matches, ${months[0]}…${months.at(-1)}, ${PATS.length} patterns × ${NM2} markets`);
  console.log('Price = Bet365 CLOSING AH + goal line → scoreline model, recalibrated per bin on earlier months.\n');
  const G = new Float64Array(NM2 * NB * 2);                 // calibration: Σp, Σhit
  const S = new Map();                                        // pattern|m → [n, Σhit, Σpcal, Σvar] cumulative train
  const add = r => { for (let m = 0; m < NM2; m++) { const b = binOf(r.p[m]); G[(m * NB + b) * 2] += r.p[m]; G[(m * NB + b) * 2 + 1] += r.hit[m]; } };
  for (let mi = 0; mi < TRAIN; mi++) byMonth.get(months[mi]).forEach(add);
  const all = new Map(), picks = [];   // all = fixed patterns over test months
  for (let mi = TRAIN; mi < months.length; mi++) {
    const cal = new Float64Array(NM2 * NB); for (let i = 0; i < NM2 * NB; i++) cal[i] = G[i * 2] > 50 ? G[i * 2 + 1] / G[i * 2] : 1;
    const sel = new Set();
    for (const [k, [n, h, e, va]] of S) if (n >= MIN_N && h / e - 1 >= MIN_EDGE && (h - e) / Math.sqrt(va) >= MIN_Z) sel.add(k);
    const M = byMonth.get(months[mi]);
    for (const r of M) {
      const chosen = new Set();
      for (let m = 0; m < NM2; m++) {
        const pc = Math.min(r.p[m] * cal[m * NB + binOf(r.p[m])], 0.99), ret = r.hit[m] / pc - 1, rp = r.real[MK2[m]];
        const bet = { month: r.month, m, ret, retM: r.hit[m] / (pc * (1 + MARG[m])) - 1, real: rp ? (r.hit[m] ? rp - 1 : -1) : null, tier: r.tier };
        for (const pt of r.pats) {
          const k = `${pt}|${m}`;
          (all.get(k) || all.set(k, []).get(k)).push(bet);
          if (sel.has(k) && !chosen.has(m)) { chosen.add(m); picks.push({ ...bet, k }); }
        }
      }
    }
    // update train stats with this month (calibrated with the cal used for it)
    for (const r of M) for (let m = 0; m < NM2; m++) {
      const pc = Math.min(r.p[m] * cal[m * NB + binOf(r.p[m])], 0.99);
      for (const pt of r.pats) { const k = `${pt}|${m}`; const s = S.get(k) || S.set(k, [0, 0, 0, 0]).get(k); s[0]++; s[1] += r.hit[m]; s[2] += pc; s[3] += pc * (1 - pc); }
    }
    M.forEach(add);
    console.log(`  test ${months[mi]}: ${sel.size} pattern × market pairs chosen`);
  }
  const summ = L => {
    const o = L.reduce((t, b) => t + b.ret, 0) / L.length, se = Math.sqrt(L.reduce((t, b) => t + (b.ret - o) ** 2, 0) / L.length / L.length);
    const mm = L.reduce((t, b) => t + b.retM, 0) / L.length, byM = {}; for (const b of L) byM[b.month] = (byM[b.month] || 0) + b.ret;
    const R = L.filter(b => b.real != null), rr = R.length ? R.reduce((t, b) => t + b.real, 0) / R.length : null;
    return { n: L.length, o, se, z: o / (se || 1), mm, pos: Object.values(byM).filter(v => v > 0).length, mons: Object.keys(byM).length, rr, rn: R.length };
  };
  const fmt = (s, label) => `  ${label.padEnd(58)} ${String(s.n).padStart(6)} · vs closing-model price ${pct(s.o).padStart(6)} ± ${(s.se * 100).toFixed(1)} (${s.pos}/${s.mons} mo) · after margin ${pct(s.mm).padStart(6)}${s.rn ? ` · real closing O/U price ${pct(s.rr)} (${s.rn})` : ''}`;
  const res = [...all.entries()].filter(([, L]) => L.length >= 500).map(([k, L]) => [k, summ(L)]).sort((a, b) => b[1].z - a[1].z);
  console.log(`\nALL PATTERN × MARKET PAIRS, test months ${months[TRAIN]}…${months.at(-1)} (${res.length} pairs with ≥ 500 bets; ~${Math.round(res.length * 0.0013)} would reach z ≥ 3 by chance):`);
  const zs = res.map(([, s]) => s.z); console.log(`  z distribution: mean ${(zs.reduce((a, b) => a + b, 0) / zs.length).toFixed(2)}, ≥ 2: ${zs.filter(z => z >= 2).length}, ≥ 3: ${zs.filter(z => z >= 3).length}, ≤ −2: ${zs.filter(z => z <= -2).length}, ≤ −3: ${zs.filter(z => z <= -3).length}`);
  console.log(' top 15 by z:'); for (const [k, s] of res.slice(0, 15)) { const [pt, m] = k.split('|'); console.log(fmt(s, `${pt} → ${MK2[+m]}`)); }
  console.log(' bottom 8 by z:'); for (const [k, s] of res.slice(-8)) { const [pt, m] = k.split('|'); console.log(fmt(s, `${pt} → ${MK2[+m]}`)); }
  console.log(`\nWALK-FORWARD SELECTION (n ≥ ${MIN_N}, edge ≥ ${pct(MIN_EDGE)}, z ≥ ${MIN_Z} on earlier months; one bet per match + market):`);
  if (!picks.length) console.log('  nothing chosen'); else {
    console.log(fmt(summ(picks), 'all chosen'));
    for (let m = 0; m < NM2; m++) { const L = picks.filter(p => p.m === m); if (L.length) console.log(fmt(summ(L), '  ' + MK2[m] + ` (margin ${Math.round(MARG[m] * 100)}%)`)); }
    const byK = new Map(); for (const p of picks) (byK.get(p.k) || byK.set(p.k, []).get(p.k)).push(p);
    console.log(' by pair (≥ 100 bets):');
    for (const [k, L] of [...byK].filter(([, L]) => L.length >= 100).sort((a, b) => b[1].length - a[1].length)) { const [pt, m] = k.split('|'); console.log(fmt(summ(L), `${pt} → ${MK2[+m]}`)); }
  }
}
main();
