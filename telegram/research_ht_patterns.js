'use strict';
/**
 * Half-time markets: is Pinnacle's / Bet365's 1st-half pricing beatable, and are there
 * recurring patterns (by league / tier / goal level / favourite strength) in how much of a
 * match's goals come before half-time? (added 2027-01-01, user question)
 *
 * Data: research_openwatch_7m.js's cache (o_<day>: FT AH + goal-line histories, Bet365 /
 * Sbobet / Pinnacle) + research_openwatch_1h.js's (h1_<day>: 1H AH + 1H goal line + HT
 * score) + here h1x_<day> (luck/type/11 = 1H 1X2, p_1 home / p_2 draw / p_3 away).
 *
 *   1. EFFICIENCY — log loss on the HT result, .5 lines only (no push) + HT 1X2:
 *      Pinnacle's 1H closing price (de-vigged) vs the scoreline model from Pinnacle's FT
 *      close (HT λ = λ_FT × k) — constant k vs k by segment — and Bet365's 1H close.
 *   2. PATTERNS — HT goal share k by tier / goal level / favourite strength / league,
 *      from earlier months only (shrunk toward the pooled value); does a league's share
 *      persist from one half of the period to the other?
 *   3. BETS — Bet365's and Pinnacle's 1H closing prices vs the segment model (what a
 *      "pattern" bet would have returned), and first sighting over Bet365's 1H history
 *      vs OPENWATCH's predicted close with the segment k. Walk-forward by month.
 *
 *   node research_ht_patterns.js --cache <dir> [--fetch-only [--shard i/n] | --no-fetch]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const FM = require('./fair_model.js');
const MF = require('./market_fit');
const OW = require('./openwatch');
const { payout } = require('./livegap_report');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const CACHE = opt('--cache', path.join(__dirname, 'data', 'ow7m'));
const CONC = +opt('--conc', 16), MIN = +opt('--min', 5), MAX = +opt('--max', 20);
const BOOK = { b365: '2', pin: '23' };
const readGz = f => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));
const days = () => fs.readdirSync(CACHE).filter(f => /^h1_\d{4}-\d\d-\d\d\.json\.gz$/.test(f)).map(f => f.slice(3, 13)).sort();

async function getText(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(25000) });
      if (r.status === 404) return '';
      if (r.ok) return await r.text();
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } })); }
async function fetchDay(day) {
  const file = path.join(CACHE, `h1x_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const kos = new Map(readGz(path.join(CACHE, `o_${day}.json.gz`)).map(m => [String(m.id), m.ko]));
  const out = [];
  await pool(readGz(path.join(CACHE, `h1_${day}.json.gz`)), CONC, async h => {
    const ko = kos.get(String(h.id)); if (!ko) return;
    let d; try { d = JSON.parse(await getText(`https://static-data-expansion.7mdt.com/football/luck/type/11/sdt/${h.id}.json`)); } catch { return; }
    const r = { id: h.id };
    for (const [name, cid] of Object.entries(BOOK)) {
      const rows = (d?.[cid]?.data || []).filter(x => !x.time && x.updateTime * 1000 < ko && x.p_1 > 1 && x.p_2 > 1 && x.p_3 > 1)
        .map(x => [x.updateTime, +x.p_1, +x.p_2, +x.p_3, x.is_lock ? 1 : 0]).sort((x, y) => x[0] - y[0]);
      if (rows.length) r[name] = rows;
    }
    if (r.b365 || r.pin) out.push(r);
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${out.length} with 1H 1X2`);
}

// ── helpers ──
const stateAt = (rows, t) => { if (!rows) return null; let lo = 0, hi = rows.length; while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m][0] <= t) lo = m + 1; else hi = m; } return lo ? rows[lo - 1] : null; };
const fitCache = new Map();
function msOf(ah, ou) {
  if (!ah || !ou || ah[4] || ou[4]) return null;
  const k = `${ah[1]}|${ah[2]}|${ah[3]}|${ou[1]}|${ou[2]}|${ou[3]}`;
  if (fitCache.has(k)) return fitCache.get(k);
  const f = MF.fitPrices({ ah: ah[2], ho: ah[1], ao: ah[3], tl: ou[2], ov: ou[1], un: ou[3] });
  const v = f && { mu: f.mu, s: f.s };
  if (fitCache.size > 2e6) fitCache.clear();
  fitCache.set(k, v); return v;
}
const monthOf = ko => new Date(ko).toISOString().slice(0, 7);
const gridCache = new Map();
function grid(mu, s, k) {
  const [lh, la] = MF.lam(mu, s), key = `${(lh * k).toFixed(3)}|${(la * k).toFixed(3)}`;
  let P = gridCache.get(key); if (!P) { P = FM.scoreGrid(lh * k, la * k, 0); if (gridCache.size > 5e5) gridCache.clear(); gridCache.set(key, P); }
  return P;
}
const x12Of = P => { let h = 0, d = 0; for (let i = 0; i < P.length; i++) for (let j = 0; j < P[i].length; j++) { if (i > j) h += P[i][j]; else if (i === j) d += P[i][j]; } return [h, d, 1 - h - d]; };
function devigPower(o) { // power de-vig of a 3-way book
  const q = o.map(x => 1 / x); let lo = 0.5, hi = 3;
  for (let i = 0; i < 50; i++) { const k = (lo + hi) / 2, s = q.reduce((a, v) => a + v ** k, 0); if (s > 1) lo = k; else hi = k; }
  const k = (lo + hi) / 2; return q.map(v => v ** k);
}
const half = x => Math.abs(x * 2 - Math.round(x * 2)) < 1e-9 && Math.abs(x - Math.round(x)) > 1e-9; // x.5
const muBand = mu => mu < 2.2 ? 'μ<2.2' : mu < 2.6 ? 'μ2.2-2.6' : mu < 3 ? 'μ2.6-3' : 'μ≥3';
const sBand = s => { const a = Math.abs(s); return a < 0.3 ? '|s|<0.3' : a < 0.8 ? '|s|0.3-0.8' : a < 1.4 ? '|s|0.8-1.4' : '|s|≥1.4'; };
const segOf = q => `${q.tier}|${muBand(q.c.mu)}|${sBand(q.c.s)}`;
const P1 = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;

function load() {
  const P = [];
  for (const day of days()) {
    const byId = new Map(readGz(path.join(CACHE, `o_${day}.json.gz`)).map(m => [String(m.id), m]));
    const fx = path.join(CACHE, `h1x_${day}.json.gz`);
    const xs = fs.existsSync(fx) ? new Map(readGz(fx).map(x => [String(x.id), x])) : new Map();
    for (const h of readGz(path.join(CACHE, `h1_${day}.json.gz`))) {
      const m = byId.get(String(h.id)); if (!m) continue;
      const c = msOf(m.ah.pin.at(-1), m.ou.pin.at(-1)); if (!c) continue;
      const [a, b] = h.ht.split('-').map(Number);
      const nPin = m.ah.pin.length + m.ou.pin.length; // Pinnacle price changes = how followed the match is (7msport's short league codes don't fit engine.classifyLeague)
      P.push({ m, h, x: xs.get(String(h.id)) || null, c, ht: [a, b], mon: monthOf(m.ko), tier: nPin < 20 ? 'quiet' : nPin < 60 ? 'mid' : 'busy', lg: m.lg || '?' });
    }
  }
  return P;
}

// k estimates from a set of matches: pooled, by segment and by league (shrunk toward the segment's)
function fitK(S) {
  const sum = (arr) => arr.reduce((a, q) => [a[0] + q.ht[0] + q.ht[1], a[1] + q.c.mu], [0, 0]);
  const [G, M] = sum(S), k0 = G / M;
  const seg = {}, lg = {};
  for (const q of S) { const s = segOf(q); (seg[s] = seg[s] || [0, 0]); seg[s][0] += q.ht[0] + q.ht[1]; seg[s][1] += q.c.mu; (lg[q.lg] = lg[q.lg] || [0, 0, 0]); lg[q.lg][0] += q.ht[0] + q.ht[1]; lg[q.lg][1] += q.c.mu; lg[q.lg][2]++; }
  const A = 300; // prior weight in goals of expectation (~115 matches)
  const kSeg = {}; for (const [s, v] of Object.entries(seg)) kSeg[s] = (v[0] + A * k0) / (v[1] + A);
  return { k0, kSeg, lg, A };
}
const kFor = (F, q, mode) => {
  if (mode === 'const') return F.k0;
  const ks = F.kSeg[segOf(q)] ?? F.k0;
  if (mode === 'seg') return ks;
  const v = F.lg[q.lg]; if (!v) return ks;           // 'league': league ratio shrunk toward the segment's
  return (v[0] + F.A * ks) / (v[1] + F.A);
};

function analyse() {
  const P = load();
  const months = [...new Set(P.map(q => q.mon))].sort(), test = months.slice(2);
  const Fby = {}; for (const mo of months) { const prev = P.filter(q => q.mon < mo); if (prev.length > 2000) Fby[mo] = fitK(prev); }
  const T = P.filter(q => test.includes(q.mon) && Fby[q.mon]);
  console.log(`HALF-TIME MARKETS — ${P.length} matches (${months[0]} … ${months.at(-1)}), test months ${test[0]} … ${test.at(-1)}: ${T.length}; with 1H 1X2 prices ${P.filter(q => q.x).length}\n`);

  // ── 2. PATTERNS: HT goal share by segment ──
  const all = fitK(P);
  console.log(`HT GOAL SHARE k = HT goals / Pinnacle's closing expected goals: pooled ${all.k0.toFixed(3)}`);
  const by = (key) => { const g = {}; for (const q of P) { const k = key(q); (g[k] = g[k] || [0, 0, 0]); g[k][0] += q.ht[0] + q.ht[1]; g[k][1] += q.c.mu; g[k][2]++; } return Object.entries(g).sort(); };
  for (const [name, key] of [['Pinnacle activity (price changes < 20 / 20-60 / 60+)', q => q.tier], ['goal level', q => muBand(q.c.mu)], ['favourite strength', q => sBand(q.c.s)]]) {
    console.log(`  by ${name}: ` + by(key).map(([k, v]) => `${k} ${(v[0] / v[1]).toFixed(3)} (${v[2]})`).join(' · '));
  }
  // league persistence: first half of the period vs second half
  const mid = months[Math.floor(months.length / 2)];
  const L = {}; for (const q of P) { const e = (L[q.lg] = L[q.lg] || [[0, 0, 0], [0, 0, 0]]); const i = q.mon < mid ? 0 : 1; e[i][0] += q.ht[0] + q.ht[1]; e[i][1] += q.c.mu; e[i][2]++; }
  const pairs = Object.entries(L).filter(([, e]) => e[0][2] >= 60 && e[1][2] >= 60).map(([lg, e]) => [lg, e[0][0] / e[0][1], e[1][0] / e[1][1], e[0][2], e[1][2]]);
  const corr = (xs, ys) => { const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length; let sxy = 0, sx = 0, sy = 0; for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sx += (xs[i] - mx) ** 2; sy += (ys[i] - my) ** 2; } return sxy / Math.sqrt(sx * sy); };
  if (pairs.length > 5) {
    const r = corr(pairs.map(p => p[1]), pairs.map(p => p[2]));
    // expected correlation from noise alone ≈ 0; a share measured on n matches has s.e. ≈ sqrt(k/μ̄/n)
    const sorted = [...pairs].sort((a, b) => a[1] - b[1]), q = Math.floor(sorted.length / 4);
    const avg = (arr, i) => arr.reduce((s, p) => s + p[i], 0) / arr.length;
    console.log(`  leagues with ≥ 60 matches in both halves of the period (before / from ${mid}): ${pairs.length}, correlation of their HT share ${r.toFixed(2)}`);
    console.log(`    lowest quarter then ${avg(sorted.slice(0, q), 1).toFixed(3)} → later ${avg(sorted.slice(0, q), 2).toFixed(3)} · highest quarter then ${avg(sorted.slice(-q), 1).toFixed(3)} → later ${avg(sorted.slice(-q), 2).toFixed(3)}`);
  }

  // ── 1. EFFICIENCY: log loss on settled binary 1H markets (.5 lines) + HT 1X2 ──
  const LL = {}; const add = (k, p, y) => { const e = (LL[k] = LL[k] || [0, 0]); e[0] += -Math.log(Math.max(1e-6, y ? p : 1 - p)); e[1]++; };
  const LX = {}; const addX = (k, p, y) => { const e = (LX[k] = LX[k] || [0, 0]); e[0] += -Math.log(Math.max(1e-6, p[y])); e[1]++; };
  for (const q of T) {
    const F = Fby[q.mon], koS = q.m.ko / 1000, tot = q.ht[0] + q.ht[1], d = q.ht[0] - q.ht[1];
    const Pm = { const: grid(q.c.mu, q.c.s, kFor(F, q, 'const')), seg: grid(q.c.mu, q.c.s, kFor(F, q, 'seg')), league: grid(q.c.mu, q.c.s, kFor(F, q, 'league')) };
    for (const book of ['pin', 'b365']) {
      const ou = stateAt(q.h.ou1[book], koS), ah = stateAt(q.h.ah1[book], koS);
      if (ou && !ou[4] && half(ou[2])) {
        const pb = (1 / ou[1]) / (1 / ou[1] + 1 / ou[3]), y = tot > ou[2];
        add(`OU|${book}|book`, pb, y); for (const md of Object.keys(Pm)) add(`OU|${book}|${md}`, 1 - FM.ouDist(Pm[md], ou[2], 'under').w, y);
      }
      if (ah && !ah[4] && half(ah[2])) {
        const pb = (1 / ah[1]) / (1 / ah[1] + 1 / ah[3]), y = d + ah[2] > 0;
        add(`AH|${book}|book`, pb, y); for (const md of Object.keys(Pm)) add(`AH|${book}|${md}`, FM.ahDist(Pm[md], ah[2], 'home').w, y);
      }
      const x = q.x && stateAt(q.x[book], koS);
      if (x && !x[4]) {
        const y = d > 0 ? 0 : d === 0 ? 1 : 2;
        addX(`${book}|book`, devigPower([x[1], x[2], x[3]]), y); for (const md of Object.keys(Pm)) addX(`${book}|${md}`, x12Of(Pm[md]), y);
      }
    }
  }
  console.log(`\nEFFICIENCY — average log loss on the HT result (lower = better), test months; book = its 1H closing price de-vigged, model = scoreline model from Pinnacle's FT close with k constant / by segment / by league`);
  for (const [mk, name] of [['OU', '1H goal line (.5 lines)'], ['AH', '1H handicap (.5 lines)']]) for (const book of ['pin', 'b365']) {
    const b = LL[`${mk}|${book}|book`]; if (!b) continue;
    console.log(`  ${name.padEnd(24)} ${book === 'pin' ? 'Pinnacle' : 'Bet365  '} ${String(b[1]).padStart(6)} · book ${(b[0] / b[1]).toFixed(4)} · model const ${(LL[`${mk}|${book}|const`][0] / b[1]).toFixed(4)} · seg ${(LL[`${mk}|${book}|seg`][0] / b[1]).toFixed(4)} · league ${(LL[`${mk}|${book}|league`][0] / b[1]).toFixed(4)}`);
  }
  for (const book of ['pin', 'b365']) { const b = LX[`${book}|book`]; if (!b) continue; console.log(`  ${'HT 1X2'.padEnd(24)} ${book === 'pin' ? 'Pinnacle' : 'Bet365  '} ${String(b[1]).padStart(6)} · book ${(b[0] / b[1]).toFixed(4)} · model const ${(LX[`${book}|const`][0] / b[1]).toFixed(4)} · seg ${(LX[`${book}|seg`][0] / b[1]).toFixed(4)} · league ${(LX[`${book}|league`][0] / b[1]).toFixed(4)}`); }

  // ── 3. BETS ──
  const row = (n, L) => {
    if (!L.length) { console.log(`  ${n.padEnd(34)} —`); return; }
    const m = L.reduce((s, b) => s + b.r, 0) / L.length, se = Math.sqrt(L.reduce((s, b) => s + (b.r - m) ** 2, 0) / L.length / L.length);
    const mo = {}; for (const b of L) (mo[b.mon] = mo[b.mon] || []).push(b.r);
    console.log(`  ${n.padEnd(34)} ${String(L.length).padStart(6)} · ROI ${P1(m).padStart(6)} ± ${(se * 100).toFixed(1)} · ${Object.values(mo).filter(v => v.reduce((s, x) => s + x, 0) > 0).length}/${Object.keys(mo).length} mo`);
  };
  const ev2 = (P, mk, side, line, price) => { const homeLine = mk === 'AH' ? (side === 'home' ? line : -line) : line; const d = mk === 'AH' ? FM.ahDist(P, homeLine, side) : FM.ouDist(P, homeLine, side); return d.w * price + d.hw * (1 + price) / 2 + d.p + d.hl * 0.5; };
  const sidesOf = (ah, ou) => { const o = []; if (ah && !ah[4]) o.push(['AH', 'home', ah[2], ah[1]], ['AH', 'away', -ah[2], ah[3]]); if (ou && !ou[4]) o.push(['OU', 'over', ou[2], ou[1]], ['OU', 'under', ou[2], ou[3]]); return o; };
  const htRes = q => `${q.ht[0]}-${q.ht[1]}`;
  console.log(`\nBETS AT THE 1H CLOSING PRICE vs the model from Pinnacle's FT close (both known at kick-off), edge ≥ ${MIN}% (< ${MAX}%), test months`);
  for (const book of ['b365', 'pin']) for (const md of ['const', 'seg', 'league']) {
    const B = [], X = [];
    for (const q of T) {
      const koS = q.m.ko / 1000, P = grid(q.c.mu, q.c.s, kFor(Fby[q.mon], q, md));
      for (const [mk, side, line, price] of sidesOf(stateAt(q.h.ah1[book], koS), stateAt(q.h.ou1[book], koS))) {
        const e = (ev2(P, mk, side, line, price) - 1) * 100; if (e < MIN || e >= MAX) continue;
        const r = payout({ mk, side, line, sc: '0-0' }, htRes(q), price); if (r != null) B.push({ mon: q.mon, mk, side, r: r - 1 });
      }
      const x = q.x && stateAt(q.x[book], koS);
      if (x && !x[4]) { const p = x12Of(P), y = q.ht[0] > q.ht[1] ? 0 : q.ht[0] === q.ht[1] ? 1 : 2; for (let i = 0; i < 3; i++) { const e = (p[i] * x[i + 1] - 1) * 100; if (e >= MIN && e < MAX) X.push({ mon: q.mon, side: ['home', 'draw', 'away'][i], r: (i === y ? x[i + 1] : 0) - 1 }); } }
    }
    const who = book === 'pin' ? 'Pinnacle' : 'Bet365';
    row(`${who} 1H AH + goal line · k ${md}`, B);
    if (md === 'league') { for (const sd of ['home', 'away', 'over', 'under']) row(`    ${sd}`, B.filter(b => b.side === sd)); }
    row(`${who} HT 1X2 · k ${md}`, X);
    if (md === 'league') for (const sd of ['home', 'draw', 'away']) row(`    ${sd}`, X.filter(b => b.side === sd));
  }
  // blind for reference
  for (const book of ['b365', 'pin']) {
    const B = [], X = [];
    for (const q of T) {
      const koS = q.m.ko / 1000;
      for (const [mk, side, line, price] of sidesOf(stateAt(q.h.ah1[book], koS), stateAt(q.h.ou1[book], koS))) { const r = payout({ mk, side, line, sc: '0-0' }, htRes(q), price); if (r != null) B.push({ mon: q.mon, r: r - 1 }); }
      const x = q.x && stateAt(q.x[book], koS); if (x && !x[4]) { const y = q.ht[0] > q.ht[1] ? 0 : q.ht[0] === q.ht[1] ? 1 : 2; for (let i = 0; i < 3; i++) X.push({ mon: q.mon, r: (i === y ? x[i + 1] : 0) - 1 }); }
    }
    row(`blind ${book === 'pin' ? 'Pinnacle' : 'Bet365'} 1H AH + goal line`, B); row(`blind ${book === 'pin' ? 'Pinnacle' : 'Bet365'} HT 1X2`, X);
  }

  // first sighting over Bet365's 1H history vs OPENWATCH's predicted close, k by league (vs const)
  console.log(`\nFIRST SIGHTING over Bet365's 1H history vs OPENWATCH's predicted close (as research_openwatch_1h.js), edge ≥ ${MIN}%`);
  for (const md of ['const', 'league']) {
    const B = [], X = [];
    for (const q of T) {
      const { m, h } = q, koS = m.ko / 1000, k = kFor(Fby[q.mon], q, md);
      const times = [...new Set([m.ah.b365, m.ou.b365, m.ah.pin, m.ou.pin, m.ah.sbo || [], m.ou.sbo || [], h.ah1.b365 || [], h.ou1.b365 || [], q.x?.b365 || []].flatMap(r => r.map(x => x[0])))].sort((a, b) => a - b);
      const seen = new Set();
      for (const t of times) {
        const hrs = (koS - t) / 3600; if (hrs <= 0.05) continue;
        const xb = { b: msOf(stateAt(m.ah.b365, t), stateAt(m.ou.b365, t)), p: msOf(stateAt(m.ah.pin, t), stateAt(m.ou.pin, t)), s: msOf(stateAt(m.ah.sbo, t), stateAt(m.ou.sbo, t)) };
        const pred = xb.b && xb.p ? OW.predictClose(xb.b, xb.p, xb.s, hrs) : null; if (!pred) continue;
        const P = grid(pred.mu, pred.s, k);
        for (const [mk, side, line, price] of sidesOf(stateAt(h.ah1.b365, t), stateAt(h.ou1.b365, t))) {
          const key = `${mk}|${side}|${line}`; if (seen.has(key)) continue;
          const e = (ev2(P, mk, side, line, price) - 1) * 100; if (e < MIN || e >= MAX) continue; seen.add(key);
          const r = payout({ mk, side, line, sc: '0-0' }, htRes(q), price); if (r != null) B.push({ mon: q.mon, r: r - 1, hrs });
        }
        const x = q.x && stateAt(q.x.b365, t);
        if (x && !x[4]) { const p = x12Of(P), y = q.ht[0] > q.ht[1] ? 0 : q.ht[0] === q.ht[1] ? 1 : 2; for (let i = 0; i < 3; i++) { const key = `X|${i}`; if (seen.has(key)) continue; const e = (p[i] * x[i + 1] - 1) * 100; if (e < MIN || e >= MAX) continue; seen.add(key); X.push({ mon: q.mon, side: ['home', 'draw', 'away'][i], r: (i === y ? x[i + 1] : 0) - 1, hrs }); } }
      }
    }
    row(`Bet365 1H AH + goal line · k ${md}`, B);
    row(`  alert rule (72h+ / 6-72h …)`, B.filter(b => b.hrs >= 6));
    row(`Bet365 HT 1X2 · k ${md}`, X);
    for (const sd of ['home', 'draw', 'away']) row(`    ${sd}`, X.filter(b => b.side === sd));
    row(`  ≥ 6 h before KO`, X.filter(b => b.hrs >= 6));
  }
}

(async () => {
  if (!args.includes('--no-fetch')) {
    const [si, sn] = opt('--shard', '0/1').split('/').map(Number);
    const todo = days().filter((d, i) => i % sn === si && !fs.existsSync(path.join(CACHE, `h1x_${d}.json.gz`)));
    for (const d of todo) await fetchDay(d);
  }
  if (!args.includes('--fetch-only')) analyse();
})();
