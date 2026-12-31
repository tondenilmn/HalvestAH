'use strict';
/**
 * One league, everything the datasets can say (research, added 2026-12-31 for
 * Serie A, works for any league): results profile, blind ROI per market at
 * Bet365 / Pinnacle / best price, goals vs the market's expectation, AH lines,
 * Bet365 vs Pinnacle / Sbobet opening gaps (PRICEGAP / OPENWATCH idea), line
 * movement, teams (with a first-half / second-half persistence check).
 *
 *   node research_league.js [--league "^(Italian|Italy) Serie A$"]
 */
const fs = require('fs');
const path = require('path');
const MF = require('./market_fit');
const FM = require('./fair_model.js');

const RE = new RegExp(process.argv.includes('--league') ? process.argv[process.argv.indexOf('--league') + 1] : '^(Italian|Italy) Serie A$', 'i');
const ROOT = path.join(__dirname, '..');
const num = x => { const v = parseFloat(x); return isFinite(v) ? v : null; };
const score = s => { const m = String(s || '').match(/(\d+)\s*-\s*(\d+)/); return m ? [+m[1], +m[2]] : null; };
const pct = x => x == null || !isFinite(x) ? '   —  ' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;

function readDir(dir, filter) {
  const out = [];
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.csv'))) {
    const L = fs.readFileSync(path.join(dir, f), 'utf8').trim().split(/\r?\n/), H = L[0].split(','), ix = Object.fromEntries(H.map((h, i) => [h, i]));
    for (const l of L.slice(1)) { const v = l.split(','); if (v.length !== H.length || !filter(v[ix.League] || '')) continue; out.push(Object.fromEntries(H.map((h, i) => [h, v[i]]))); }
  }
  return out;
}
const key = r => `${r.Date}|${r['Home Team']}|${r['Away Team']}`;
function odds(r, w) {
  const g = k => num(r[k]);
  const o = { ah: g('Home AH ' + w), ho: g('Home Odds ' + w), ao: g('Away Odds ' + w), tl: g('Total Line ' + w), ov: g('Over Odds ' + w), un: g('Under Odds ' + w) };
  return o.ah == null || !(o.ho > 1) || !(o.ao > 1) ? null : o;
}
// return per unit stake; line = the side's own handicap (AH) applied to margin d = side goals − other goals; totals: over line vs goals
function settle(x, price) { return x > 0.001 ? price - 1 : x < -0.001 ? -1 : 0; }
function ahRet(line, d, price) {
  const f = line * 4 - Math.floor(line * 4 / 2) * 2; // quarter?
  if (Math.abs((line * 2) % 1) > 0.01) { const a = line - 0.25, b = line + 0.25; return (settle(d + a, price) + settle(d + b, price)) / 2; }
  return settle(d + line, price);
}
function ouRet(over, tl, goals, price) {
  const r = l => settle(over ? goals - l : l - goals, price);
  return Math.abs((tl * 2) % 1) > 0.01 ? (r(tl - 0.25) + r(tl + 0.25)) / 2 : r(tl);
}
const dv2 = (a, b) => { const s = 1 / a + 1 / b; return [1 / a / s, 1 / b / s]; };

function stat(L) { // L = array of returns
  if (!L.length) return { n: 0 };
  const m = L.reduce((t, x) => t + x, 0) / L.length, sd = Math.sqrt(L.reduce((t, x) => t + (x - m) ** 2, 0) / L.length);
  return { n: L.length, m, se: sd / Math.sqrt(L.length) };
}
const fmt = s => s.n ? `${String(s.n).padStart(4)} · ${pct(s.m).padStart(7)} ± ${(s.se * 100).toFixed(1).padStart(4)}` : '   0';

function main() {
  const isL = lg => RE.test(lg.trim());
  const b365 = new Map(); for (const r of readDir(path.join(ROOT, 'static/data/Bet365'), isL)) b365.set(key(r), r);
  const pin = new Map(); for (const r of readDir(path.join(ROOT, 'CrossBooks/Pinnacle_Data_months'), isL)) pin.set(key(r), r);
  const sbo = new Map(); for (const r of readDir(path.join(ROOT, 'CrossBooks/Sbobet_Data_months'), isL)) sbo.set(key(r), r);
  const M = [];
  for (const [k, r] of b365) {
    const ft = score(r['FT Result']), ht = score(r['HT Result']), c = odds(r, 'Closing'), o = odds(r, 'Opening'); if (!ft || !c) continue;
    M.push({ k, date: r.Date, h: r['Home Team'], a: r['Away Team'], ft, ht, c, o, p: pin.has(k) ? { c: odds(pin.get(k), 'Closing'), o: odds(pin.get(k), 'Opening') } : null,
      s: sbo.has(k) ? { c: odds(sbo.get(k), 'Closing'), o: odds(sbo.get(k), 'Opening') } : null,
      x12c: ['Home', 'Draw', 'Away'].map(s => num(r[`1X2 ${s} Closing`])), x12o: ['Home', 'Draw', 'Away'].map(s => num(r[`1X2 ${s} Opening`])) });
  }
  M.sort((a, b) => a.date.localeCompare(b.date));
  const N = M.length, withP = M.filter(m => m.p && m.p.c).length, withS = M.filter(m => m.s && m.s.c).length;
  console.log(`LEAGUE ANALYSIS — ${RE.source} — ${N} matches ${M[0].date}…${M.at(-1).date} (Pinnacle ${withP}, Sbobet ${withS})\n`);

  // 1. results profile
  const avg = f => M.reduce((t, m) => t + f(m), 0) / N;
  const G = avg(m => m.ft[0] + m.ft[1]), HG = avg(m => m.ht[0] + m.ht[1]);
  console.log('RESULTS');
  console.log(`  goals/match ${G.toFixed(2)} (1st half ${HG.toFixed(2)} = ${(HG / G * 100).toFixed(0)}%) · home ${pct(avg(m => +(m.ft[0] > m.ft[1]))).slice(1)} draw ${pct(avg(m => +(m.ft[0] === m.ft[1]))).slice(1)} away ${pct(avg(m => +(m.ft[0] < m.ft[1]))).slice(1)}`);
  console.log(`  BTTS ${pct(avg(m => +(m.ft[0] > 0 && m.ft[1] > 0))).slice(1)} · Over 1.5 ${pct(avg(m => +(m.ft[0] + m.ft[1] > 1))).slice(1)} · Over 2.5 ${pct(avg(m => +(m.ft[0] + m.ft[1] > 2))).slice(1)} · Over 3.5 ${pct(avg(m => +(m.ft[0] + m.ft[1] > 3))).slice(1)} · 0-0 ${pct(avg(m => +(m.ft[0] + m.ft[1] === 0))).slice(1)} · HT 0-0 ${pct(avg(m => +(m.ht[0] + m.ht[1] === 0))).slice(1)}`);
  console.log(`  average closing goal line ${avg(m => m.c.tl).toFixed(2)} · average |AH line| ${avg(m => Math.abs(m.c.ah)).toFixed(2)}`);

  // market expectation vs actual (Bet365 closing → μ/s → model)
  let eG = 0, eS = 0, eBt = 0, eO25 = 0, eH = 0, eD = 0, nf = 0, aS = 0;
  for (const m of M) { const f = MF.fitPrices(m.c); if (!f) continue; nf++; eG += f.mu; eS += f.s; aS += m.ft[0] - m.ft[1];
    const [lh, la] = MF.lam(f.mu, f.s), P = FM.scoreGrid(lh, la); let t = 0, bt = 0, o25 = 0, hw = 0, dr = 0;
    for (let i = 0; i < P.length; i++) for (let j = 0; j < P[i].length; j++) { const p = P[i][j]; t += p; if (i && j) bt += p; if (i + j > 2) o25 += p; if (i > j) hw += p; if (i === j) dr += p; }
    eBt += bt / t; eO25 += o25 / t; eH += hw / t; eD += dr / t; }
  const act = f => M.reduce((t, m) => t + f(m), 0) / N;
  console.log(`  MARKET EXPECTED (Bet365 closing, scoreline model) vs ACTUAL:`);
  console.log(`    goals ${(eG / nf).toFixed(2)} vs ${G.toFixed(2)} · home margin ${(eS / nf).toFixed(2)} vs ${(aS / nf).toFixed(2)} · BTTS ${(eBt / nf * 100).toFixed(1)}% vs ${(act(m => +(m.ft[0] > 0 && m.ft[1] > 0)) * 100).toFixed(1)}% · Over 2.5 ${(eO25 / nf * 100).toFixed(1)}% vs ${(act(m => +(m.ft[0] + m.ft[1] > 2)) * 100).toFixed(1)}% · home ${(eH / nf * 100).toFixed(1)}% vs ${(act(m => +(m.ft[0] > m.ft[1])) * 100).toFixed(1)}% · draw ${(eD / nf * 100).toFixed(1)}% vs ${(act(m => +(m.ft[0] === m.ft[1])) * 100).toFixed(1)}%`);
  const gsd = Math.sqrt(M.reduce((t, m) => t + (m.ft[0] + m.ft[1] - G) ** 2, 0) / N / N);
  console.log(`    (goals ± ${gsd.toFixed(2)} by chance over ${N} matches)\n`);

  // 2. blind ROI
  const sides = []; // {m, mk, side, ret365c, ret365o, retPin, retBest, fairRet, line}
  for (const m of M) {
    const d = m.ft[0] - m.ft[1], g = m.ft[0] + m.ft[1];
    const favHome = m.c.ah < 0 || (m.c.ah === 0 && m.c.ho <= m.c.ao);
    for (const hs of [true, false]) {
      const line = hs ? m.c.ah : -m.c.ah, pr = hs ? m.c.ho : m.c.ao, dd = hs ? d : -d;
      const e = { m, mk: 'AH', side: hs ? 'home' : 'away', fav: hs === favHome && m.c.ah !== 0 ? 'fav' : m.c.ah === 0 ? 'level' : 'dog', line, r365: ahRet(line, dd, pr) };
      if (m.o) e.r365o = ahRet(hs ? m.o.ah : -m.o.ah, dd, hs ? m.o.ho : m.o.ao);
      const pc = m.p && m.p.c; if (pc && pc.ah === m.c.ah) { const [fh, fa] = dv2(pc.ho, pc.ao), pp = hs ? pc.ho : pc.ao; e.rPin = ahRet(line, dd, pp); e.rFair = ahRet(line, dd, 1 / (hs ? fh : fa));
        const sc = m.s && m.s.c; const sp = sc && sc.ah === m.c.ah ? (hs ? sc.ho : sc.ao) : 0; e.rBest = ahRet(line, dd, Math.max(pr, pp, sp)); }
      sides.push(e);
    }
    for (const ov of [true, false]) {
      const e = { m, mk: 'OU', side: ov ? 'over' : 'under', line: m.c.tl, r365: ouRet(ov, m.c.tl, g, ov ? m.c.ov : m.c.un) };
      if (m.o && m.o.ov) e.r365o = ouRet(ov, m.o.tl, g, ov ? m.o.ov : m.o.un);
      const pc = m.p && m.p.c; if (pc && pc.tl === m.c.tl && pc.ov) { const [fo, fu] = dv2(pc.ov, pc.un), pp = ov ? pc.ov : pc.un; e.rPin = ouRet(ov, m.c.tl, g, pp); e.rFair = ouRet(ov, m.c.tl, g, 1 / (ov ? fo : fu));
        const sc = m.s && m.s.c; const sp = sc && sc.tl === m.c.tl ? (ov ? sc.ov : sc.un) : 0; e.rBest = ouRet(ov, m.c.tl, g, Math.max(ov ? m.c.ov : m.c.un, pp, sp || 0)); }
      sides.push(e);
    }
    if (m.x12c.every(x => x > 1)) ['home', 'draw', 'away'].forEach((s, i) => {
      const win = i === 0 ? d > 0 : i === 1 ? d === 0 : d < 0;
      sides.push({ m, mk: '1X2', side: s, r365: win ? m.x12c[i] - 1 : -1, r365o: m.x12o.every(x => x > 1) ? (win ? m.x12o[i] - 1 : -1) : undefined, price: m.x12c[i] });
    });
  }
  const row = (L, lb) => {
    const f = k => stat(L.filter(e => e[k] != null).map(e => e[k]));
    console.log(`  ${lb.padEnd(26)} Bet365 close ${fmt(f('r365'))} · Bet365 open ${fmt(f('r365o'))} · Pinnacle ${fmt(f('rPin'))} · best of 3 ${fmt(f('rBest'))} · at Pinnacle fair ${fmt(f('rFair'))}`);
  };
  console.log('BLIND ROI — every side, n · ROI ± 1 s.e. ("at Pinnacle fair" = no margin: is the close biased?)');
  for (const [mk, ss] of [['AH', ['home', 'away']], ['OU', ['over', 'under']], ['1X2', ['home', 'draw', 'away']]])
    for (const s of ss) row(sides.filter(e => e.mk === mk && e.side === s), `${mk} ${s}`);
  for (const f of ['fav', 'dog', 'level']) row(sides.filter(e => e.mk === 'AH' && e.fav === f), `AH ${f}`);
  console.log('\n  AH by favourite line (closing):');
  for (const L of [0, 0.25, 0.5, 0.75, 1, 1.25, 1.5]) for (const f of ['fav', 'dog']) { const S = sides.filter(e => e.mk === 'AH' && e.fav === f && Math.abs(Math.abs(e.line) - L) < 0.01 && L > 0); if (S.length >= 30) row(S, `  line ${L} ${f}`); }
  { const S = sides.filter(e => e.mk === 'AH' && e.fav === 'fav' && Math.abs(e.line) >= 1.75); if (S.length) { row(S, '  line ≥1.75 fav'); row(sides.filter(e => e.mk === 'AH' && e.fav === 'dog' && Math.abs(e.line) >= 1.75), '  line ≥1.75 dog'); } }
  console.log('\n  Totals by closing goal line:');
  for (const t of [2, 2.25, 2.5, 2.75, 3, 3.25]) for (const s of ['over', 'under']) { const S = sides.filter(e => e.mk === 'OU' && e.side === s && e.line === t); if (S.length >= 30) row(S, `  ${t} ${s}`); }
  console.log('\n  1X2 by price (closing):');
  for (const [lo, hi] of [[1, 1.5], [1.5, 2], [2, 2.8], [2.8, 3.6], [3.6, 5], [5, 99]]) { const S = sides.filter(e => e.mk === '1X2' && e.price >= lo && e.price < hi); if (S.length >= 30) row(S, `  ${lo}-${hi === 99 ? '' : hi}`); }

  // 3. Bet365 opening vs Pinnacle / Sbobet opening, same line
  console.log('\nBET365 OPENING vs SHARP OPENING, same line (PRICEGAP idea) — ROI at Bet365 opening price, and at Bet365 closing for the same picks:');
  for (const [ref, nm] of [['p', 'Pinnacle'], ['s', 'Sbobet']]) for (const th of [0, 0.03, 0.05]) {
    const L = [], Lc = [];
    for (const m of M) { const R = m[ref] && m[ref].o; if (!R || !m.o) continue; const d = m.ft[0] - m.ft[1], g = m.ft[0] + m.ft[1];
      if (R.ah === m.o.ah) { const [fh, fa] = dv2(R.ho, R.ao); for (const hs of [true, false]) { const p = hs ? m.o.ho : m.o.ao, f = hs ? fh : fa; if (p * f - 1 >= th && p * f - 1 < 0.25) { L.push(ahRet(hs ? m.o.ah : -m.o.ah, hs ? d : -d, p)); Lc.push(ahRet(hs ? m.c.ah : -m.c.ah, hs ? d : -d, hs ? m.c.ho : m.c.ao)); } } }
      if (R.tl === m.o.tl && R.ov && m.o.ov) { const [fo, fu] = dv2(R.ov, R.un); for (const ov of [true, false]) { const p = ov ? m.o.ov : m.o.un, f = ov ? fo : fu; if (p * f - 1 >= th && p * f - 1 < 0.25) { L.push(ouRet(ov, m.o.tl, g, p)); Lc.push(ouRet(ov, m.c.tl, g, ov ? m.c.ov : m.c.un)); } } } }
    console.log(`  vs ${nm.padEnd(8)} gap ≥ ${(th * 100).toFixed(0)}%: ${fmt(stat(L))} · same picks at Bet365 close ${fmt(stat(Lc))}`);
  }

  // 4. line movement
  console.log('\nLINE MOVEMENT (Bet365 opening → closing), favourite side:');
  const mv = { toFav: [], toDog: [], none: [] };
  for (const m of M) { if (!m.o) continue; const favHome = m.c.ah < 0 || (m.c.ah === 0 && m.c.ho <= m.c.ao), sgn = favHome ? -1 : 1;
    const dl = (m.c.ah - m.o.ah) * sgn, dp = ((favHome ? m.c.ho : m.c.ao) - (favHome ? m.o.ho : m.o.ao));
    const k = dl > 0.01 || (Math.abs(dl) < 0.01 && dp < -0.05) ? 'toFav' : dl < -0.01 || (Math.abs(dl) < 0.01 && dp > 0.05) ? 'toDog' : 'none';
    const d = (m.ft[0] - m.ft[1]) * (favHome ? 1 : -1), fl = favHome ? m.c.ah : -m.c.ah, ol = favHome ? m.o.ah : -m.o.ah;
    mv[k].push({ fc: ahRet(fl, d, favHome ? m.c.ho : m.c.ao), fo: ahRet(ol, d, favHome ? m.o.ho : m.o.ao), dc: ahRet(-fl, -d, favHome ? m.c.ao : m.c.ho), do: ahRet(-ol, -d, favHome ? m.o.ao : m.o.ho) }); }
  for (const [k, lb] of [['toFav', 'steamed to favourite'], ['none', 'no real move'], ['toDog', 'drifted to underdog']]) { const L = mv[k];
    console.log(`  ${lb.padEnd(22)} fav @close ${fmt(stat(L.map(x => x.fc)))} · fav @open ${fmt(stat(L.map(x => x.fo)))} · dog @close ${fmt(stat(L.map(x => x.dc)))} · dog @open ${fmt(stat(L.map(x => x.do)))}`); }

  // 5. teams
  const teams = new Map(); const T = n => { if (!teams.has(n)) teams.set(n, { ah: [], ah1: [], ah2: [], ov: [], ov1: [], ov2: [], gd: [], n: 0 }); return teams.get(n); };
  const half = M[Math.floor(N / 2)].date;
  for (const e of sides) { if (e.mk === 'AH') { const t = T(e.side === 'home' ? e.m.h : e.m.a); t.ah.push(e.r365); (e.m.date < half ? t.ah1 : t.ah2).push(e.r365); }
    if (e.mk === 'OU' && e.side === 'over') for (const n of [e.m.h, e.m.a]) { const t = T(n); t.ov.push(e.r365); (e.m.date < half ? t.ov1 : t.ov2).push(e.r365); } }
  console.log(`\nTEAMS — backing the team on the Asian handicap / backing Over in its matches, Bet365 closing (1st period < ${half} ≤ 2nd):`);
  const TL = [...teams.entries()].filter(([, t]) => t.ah.length >= 15).sort((a, b) => stat(b[1].ah).m - stat(a[1].ah).m);
  for (const [n, t] of TL) console.log(`  ${n.padEnd(14)} AH ${fmt(stat(t.ah))} (1st ${pct(stat(t.ah1).m).padStart(7)}, 2nd ${pct(stat(t.ah2).m).padStart(7)}) · Over ${fmt(stat(t.ov))} (1st ${pct(stat(t.ov1).m).padStart(7)}, 2nd ${pct(stat(t.ov2).m).padStart(7)})`);
  const corr = (A, B) => { const n = A.length, ma = A.reduce((t, x) => t + x, 0) / n, mb = B.reduce((t, x) => t + x, 0) / n; let c = 0, va = 0, vb = 0; for (let i = 0; i < n; i++) { c += (A[i] - ma) * (B[i] - mb); va += (A[i] - ma) ** 2; vb += (B[i] - mb) ** 2; } return c / Math.sqrt(va * vb); };
  const P2 = TL.filter(([, t]) => t.ah1.length >= 8 && t.ah2.length >= 8);
  console.log(`  persistence (teams with ≥ 8 matches in both periods, ${P2.length}): AH ROI 1st vs 2nd period correlation ${corr(P2.map(([, t]) => stat(t.ah1).m), P2.map(([, t]) => stat(t.ah2).m)).toFixed(2)}, Over ${corr(P2.map(([, t]) => stat(t.ov1).m), P2.map(([, t]) => stat(t.ov2).m)).toFixed(2)}`);
  const top = P2.slice().sort((a, b) => stat(b[1].ah1).m - stat(a[1].ah1).m), k = Math.max(1, Math.floor(top.length / 4));
  const nxt = L => stat(L.flatMap(([, t]) => t.ah2));
  console.log(`  best quarter of teams in 1st period → 2nd period AH ${fmt(nxt(top.slice(0, k)))}; worst quarter → ${fmt(nxt(top.slice(-k)))}`);
}
main();
