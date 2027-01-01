'use strict';
/**
 * OPENWATCH refit on timestamped prices (added 2027-01-01, user request).
 *
 * OPENWATCH predicts Pinnacle's CLOSING (μ, s) from the books' prices and bets
 * Bet365 sides ≥ 5% above that prediction. Its weights (openwatch_weights.json)
 * were fitted on OPENING prices only (research_books.js — the CrossBooks history
 * has no timestamps), but live it applies them to CURRENT prices at any time
 * from 7 days to minutes before kick-off. 7msport keeps every Bet365 / Sbobet /
 * Pinnacle AH + goal-line change with a timestamp, so here:
 *
 *   1. fetch  — per GMT+8 day: results list (parsed as text, no eval) → matches
 *               where 7msport lists Bet365 AND Pinnacle on both markets → their
 *               pre-match histories (types 2 / 3, companies 2 / 16 / 23).
 *   2. fit    — Pinnacle close (μ, s) ~ [1, Bet365(t), Pinnacle(t), (Sbobet(t)),
 *               Pinnacle(t) − Pinnacle(open)] by band of hours before kick-off,
 *               walk-forward by month (weights from earlier months only).
 *   3. replay — every price change: Bet365 sides vs the predicted close, first
 *               sighting ≥ X% per match + side + line, with the OLD weights and
 *               the NEW band weights; ROI on the FT score, CLV vs Pinnacle's
 *               closing (μ, s), and "still bettable" N minutes later.
 *
 *   node research_openwatch_7m.js --from 2026-04-01 --to 2026-12-22 [--step 2]
 *        [--cache dir] [--fetch-only | --no-fetch] [--conc 16] [--no-move] [--only-new]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const MF = require('./market_fit');
const { payout } = require('./livegap_report');
const OLDW = require('./openwatch_weights.json');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const CACHE = opt('--cache', path.join(__dirname, 'data', 'ow7m'));
const FROM = opt('--from'), TO = opt('--to'), STEP = +opt('--step', 1), CONC = +opt('--conc', 16);
const MIN = +opt('--min', 5), MAX = +opt('--max', 20);
fs.mkdirSync(CACHE, { recursive: true });
const BOOK = { b365: '2', sbo: '16', pin: '23' };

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
const dayList = (a, b, step) => { const out = []; for (let t = Date.parse(a + 'T00:00:00Z'); t <= Date.parse(b + 'T00:00:00Z'); t += 86400e3 * step) out.push(new Date(t).toISOString().slice(0, 10)); return out; };

// JS array literal of numbers / 'strings' → array, without eval (as research_corners.js)
function parseArr(txt, name) {
  const m = txt.match(new RegExp(`var ${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`)); if (!m) return [];
  const out = []; const s = m[1]; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'" || c === '"') { let j = i + 1, v = ''; while (j < s.length && s[j] !== c) { if (s[j] === '\\') { v += s[j + 1]; j += 2; } else v += s[j++]; } out.push(v); i = j + 1; while (i < s.length && s[i] !== ',') i++; i++; }
    else if (/[\s,]/.test(c)) i++;
    else { let j = i; while (j < s.length && s[j] !== ',') j++; const t = s.slice(i, j).trim(); out.push(t === '' ? null : isFinite(+t) ? +t : t); i = j + 1; }
  }
  return out;
}

async function fetchDay(day) {
  const file = path.join(CACHE, `o_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const txt = await getText(`https://data.7msport.com/result/${day}/index_en.js`);
  if (!txt) { console.error(`${day}: no results list`); return; }
  const ids = parseArr(txt, 'live_bh_Arr'), st = parseArr(txt, 'Start_time_Arr'), A = parseArr(txt, 'Team_A_Arr'), B = parseArr(txt, 'Team_B_Arr');
  const ga = parseArr(txt, 'live_a_Arr'), gb = parseArr(txt, 'live_b_Arr'), lg = parseArr(txt, 'Match_name_Arr');
  const out = [];
  await pool(ids.map((_, i) => i), CONC, async i => {
    const id = ids[i], p = String(st[i] || '').split(',').map(Number);
    if (p.length < 5 || ga[i] == null || gb[i] == null || ga[i] === '' || gb[i] === '') return;
    const ko = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]) - 8 * 3600e3;
    let inf; try { inf = JSON.parse(await getText(`https://static-data-expansion.7mdt.com/football/luck/info/sdt/${id}.json`)); } catch { return; }
    if (!inf?.[2]?.[BOOK.b365] || !inf?.[2]?.[BOOK.pin] || !inf?.[3]?.[BOOK.b365] || !inf?.[3]?.[BOOK.pin]) return;
    const m = { id, ko, ft: `${+ga[i]}-${+gb[i]}`, lg: lg[i], h: A[i], a: B[i] };
    for (const [ty, k] of [[2, 'ah'], [3, 'ou']]) {
      let d; try { d = JSON.parse(await getText(`https://static-data-expansion.7mdt.com/football/luck/type/${ty}/sdt/${id}.json`)); } catch { return; }
      m[k] = {};
      for (const [name, cid] of Object.entries(BOOK)) {
        const rows = (d?.[cid]?.data || []).filter(r => !r.time && r.updateTime * 1000 < ko && r.p_1 > 1 && r.p_3 > 1)
          .map(r => [r.updateTime, +r.p_1, +r.p_2, +r.p_3, r.is_lock ? 1 : 0]).sort((x, y) => x[0] - y[0]);
        if (rows.length) m[k][name] = rows;
      }
      if (!m[k].b365 || !m[k].pin) return;
    }
    out.push(m);
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${ids.length} listed · ${out.length} with Bet365 + Pinnacle AH and goal-line history`);
}

// ── helpers ──
const stateAt = (rows, t) => { if (!rows) return null; let lo = 0, hi = rows.length; while (lo < hi) { const m = (lo + hi) >> 1; if (rows[m][0] <= t) lo = m + 1; else hi = m; } return lo ? rows[lo - 1] : null; };
const fitCache = new Map();
function ms(ah, ou) { // 7msport AH row [t, home, homeLine, away, lock], OU row [t, over, line, under, lock] → {mu, s}
  if (!ah || !ou || ah[4] || ou[4]) return null;
  const k = `${ah[1]}|${ah[2]}|${ah[3]}|${ou[1]}|${ou[2]}|${ou[3]}`;
  if (fitCache.has(k)) return fitCache.get(k);
  const f = MF.fitPrices({ ah: AHSIGN * ah[2], ho: ah[1], ao: ah[3], tl: ou[2], ov: ou[1], un: ou[3] });
  const v = f && { mu: f.mu, s: f.s };
  if (fitCache.size > 2e6) fitCache.clear();
  fitCache.set(k, v); return v;
}
let AHSIGN = 1; // 7msport p_2 vs market_fit's home handicap (negative = home gives goals); checked below
const BANDS = [['72h+', 72, 1e9, 84], ['24-72h', 24, 72, 48], ['6-24h', 6, 24, 12], ['1-6h', 1, 6, 3], ['<1h', 0, 1, 0.5]];
const bandOf = h => BANDS.find(b => h >= b[1] && h < b[2]) || BANDS.at(-1);
const monthOf = ko => new Date(ko).toISOString().slice(0, 7);

// least squares with a small ridge
function ols(X, y, lam = 1e-6) {
  const k = X[0].length, A = Array.from({ length: k }, () => new Float64Array(k)), b = new Float64Array(k);
  for (let r = 0; r < X.length; r++) { const x = X[r]; for (let i = 0; i < k; i++) { b[i] += x[i] * y[r]; for (let j = 0; j < k; j++) A[i][j] += x[i] * x[j]; } }
  for (let i = 0; i < k; i++) A[i][i] += lam * X.length;
  // Gauss-Jordan
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r; [M[c], M[p]] = [M[p], M[c]]; const d = M[c][c] || 1e-12; for (let j = c; j <= k; j++) M[c][j] /= d; for (let r = 0; r < k; r++) if (r !== c) { const f = M[r][c]; for (let j = c; j <= k; j++) M[r][j] -= f * M[c][j]; } }
  return M.map(r => r[k]);
}
const dot = (w, x) => w.reduce((s, v, i) => s + v * x[i], 0);

function prepare(m) {
  const koS = m.ko / 1000;
  const pinClose = ms(m.ah.pin.at(-1), m.ou.pin.at(-1));
  const pinOpen = ms(m.ah.pin[0], m.ou.pin[0]);
  if (!pinClose || !pinOpen) return null;
  const st = t => ({ b: ms(stateAt(m.ah.b365, t), stateAt(m.ou.b365, t)), p: ms(stateAt(m.ah.pin, t), stateAt(m.ou.pin, t)), s: ms(stateAt(m.ah.sbo, t), stateAt(m.ou.sbo, t)) });
  return { m, koS, pinClose, pinOpen, st };
}
// --no-move: without "Pinnacle's move since its opening" (the live bot only sees Pinnacle's current lists)
const MOVE = !args.includes('--no-move');
const feat = (x, pinOpen, hs) => [1, x.b.mu, x.p.mu, ...(hs ? [x.s.mu] : []), ...(MOVE ? [x.p.mu - pinOpen.mu] : [])];
const featS = (x, pinOpen, hs) => [1, x.b.s, x.p.s, ...(hs ? [x.s.s] : []), ...(MOVE ? [x.p.s - pinOpen.s] : [])];
const oldPred = (x) => x.s ? { mu: dot(OLDW.mu_withSbobet, [1, x.b.mu, x.p.mu, x.s.mu]), s: dot(OLDW.s_withSbobet, [1, x.b.s, x.p.s, x.s.s]) }
  : { mu: dot(OLDW.mu_noSbobet, [1, x.b.mu, x.p.mu]), s: dot(OLDW.s_noSbobet, [1, x.b.s, x.p.s]) };

// training samples: each match × band, state at the band's representative time
function samples(P) {
  const out = [];
  for (const q of P) for (const bd of BANDS) {
    const t = q.koS - bd[3] * 3600; const x = q.st(t);
    if (!x.b || !x.p) continue;
    out.push({ mon: monthOf(q.m.ko), band: bd[0], hs: !!x.s, x, pinOpen: q.pinOpen, y: q.pinClose, pinNow: x.p });
  }
  return out;
}
function fitWeights(S) { // → {band|hs: {mu, s}}
  const W = {};
  for (const bd of BANDS) for (const hs of [true, false]) {
    // with-Sbobet weights on matches that have it; no-Sbobet weights on every match, Sbobet dropped
    const use = S.filter(r => r.band === bd[0] && (!hs || r.hs));
    if (use.length < 300) continue;
    const X = use.map(r => feat(hs ? r.x : { ...r.x, s: null }, r.pinOpen, hs)), XS = use.map(r => featS(hs ? r.x : { ...r.x, s: null }, r.pinOpen, hs));
    W[`${bd[0]}|${hs}`] = { mu: ols(X, use.map(r => r.y.mu)), s: ols(XS, use.map(r => r.y.s)), n: use.length };
  }
  return W;
}
const newPred = (W, x, pinOpen, h) => { const bd = bandOf(h)[0], hs = !!x.s, w = W[`${bd}|${hs}`]; if (!w) return null; return { mu: dot(w.mu, feat(x, pinOpen, hs)), s: dot(w.s, featS(x, pinOpen, hs)) }; };

// ── replay ──
function sidesOf(ahRow, ouRow) {
  const out = [];
  if (ahRow && !ahRow[4]) { const l = AHSIGN * ahRow[2]; out.push(['AH', 'home', l, l, ahRow[1]], ['AH', 'away', -l, l, ahRow[3]]); }
  if (ouRow && !ouRow[4]) out.push(['OU', 'over', ouRow[2], ouRow[2], ouRow[1]], ['OU', 'under', ouRow[2], ouRow[2], ouRow[3]]);
  return out;
}
function replay(P, Wby, model) {
  const bets = [];
  for (const q of P) {
    const m = q.m, W = Wby[monthOf(m.ko)];
    if (model === 'new' && !W) continue;
    const times = [...new Set([m.ah.b365, m.ou.b365, m.ah.pin, m.ou.pin, m.ah.sbo || [], m.ou.sbo || []].flatMap(r => r.map(x => x[0])))].sort((a, b) => a - b);
    const seen = new Set();
    for (const t of times) {
      const h = (q.koS - t) / 3600; if (h <= 0.05) continue;
      const bAH = stateAt(m.ah.b365, t), bOU = stateAt(m.ou.b365, t);
      const x = q.st(t); if (!x.b || !x.p) continue;
      const pred = model === 'old' ? oldPred(x) : newPred(W, x, q.pinOpen, h); if (!pred) continue;
      for (const [mk, side, line, hl, price] of sidesOf(bAH, bOU)) {
        const key = `${mk}|${side}|${line}`; if (seen.has(key)) continue;
        const ev = MF.evOf(pred.mu, pred.s, mk, side, hl, price), e = (ev - 1) * 100;
        if (e < MIN || e >= MAX) continue;
        seen.add(key);
        const fair = price / ev, mo = fair * 1.05;
        const later = d => { // Bet365 price d min later, same line, ≥ the minimum?
          const t2 = t + d * 60; if (t2 >= q.koS) return false;
          const r = mk === 'AH' ? stateAt(m.ah.b365, t2) : stateAt(m.ou.b365, t2); if (!r || r[4]) return false;
          const s2 = sidesOf(mk === 'AH' ? r : null, mk === 'OU' ? r : null).find(z => z[1] === side);
          return !!s2 && Math.abs(s2[2] - line) < 1e-6 && s2[4] >= mo - 1e-9;
        };
        const clv = MF.evOf(q.pinClose.mu, q.pinClose.s, mk, side, hl, price) - 1;
        const ret = payout({ mk, side, line, sc: '0-0' }, m.ft, price);
        if (ret == null) continue;
        bets.push({ mon: monthOf(m.ko), h, band: bandOf(h)[0], mk, side, e, hs: !!x.s, r: ret - 1, rMin: payout({ mk, side, line, sc: '0-0' }, m.ft, mo) - 1, clv, l10: later(10), l30: later(30), lg: m.lg });
      }
    }
  }
  return bets;
}

const P2 = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
function line(name, L) {
  if (!L.length) return `  ${name.padEnd(28)}      0`;
  const n = L.length, m = L.reduce((a, b) => a + b.r, 0) / n, se = Math.sqrt(L.reduce((a, b) => a + (b.r - m) ** 2, 0) / n / n);
  const mons = {}; for (const b of L) (mons[b.mon] = mons[b.mon] || []).push(b.r);
  const mp = Object.values(mons).filter(v => v.reduce((a, b) => a + b, 0) > 0).length;
  const clv = L.reduce((a, b) => a + b.clv, 0) / n, l10 = L.filter(b => b.l10).length / n, l30 = L.filter(b => b.l30).length / n;
  const held = L.filter(b => b.l10), rh = held.length ? held.reduce((a, b) => a + b.r, 0) / held.length : 0;
  return `  ${name.padEnd(28)} ${String(n).padStart(6)} · ROI ${P2(m).padStart(6)} ± ${(se * 100).toFixed(1)} · at min ${P2(L.reduce((a, b) => a + b.rMin, 0) / n).padStart(6)} · CLV ${P2(clv).padStart(6)} · still ≥ min 10/30 min ${(l10 * 100).toFixed(0)}/${(l30 * 100).toFixed(0)}% (those ${P2(rh)}) · ${mp}/${Object.keys(mons).length} mo`;
}

async function main() {
  if (!FROM || !TO) { console.log('usage: node research_openwatch_7m.js --from YYYY-MM-DD --to YYYY-MM-DD [--step 2] [--cache dir] [--fetch-only|--no-fetch]'); return; }
  const days = dayList(FROM, TO, STEP);
  if (!args.includes('--no-fetch')) for (const d of days) await fetchDay(d);
  if (args.includes('--fetch-only')) return;
  const all = days.flatMap(d => { const f = path.join(CACHE, `o_${d}.json.gz`); return fs.existsSync(f) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(f))) : []; });
  MF.buildTables();
  // sign of 7msport's AH line: Pinnacle's closing handicap should run opposite to the home goal margin
  let c = 0; for (const m of all) { const [h, a] = m.ft.split('-').map(Number); c += m.ah.pin.at(-1)[2] * (h - a); }
  AHSIGN = c < 0 ? 1 : -1;
  const P = all.map(prepare).filter(Boolean);
  console.log(`OPENWATCH REFIT — ${P.length} matches with Bet365 + Pinnacle AH and goal-line history (${P.filter(q => q.m.ah.sbo && q.m.ou.sbo).length} also Sbobet), ${FROM} … ${TO}${STEP > 1 ? ` every ${STEP} days` : ''}; AH sign ${AHSIGN}`);
  const S = samples(P);
  const months = [...new Set(P.map(q => monthOf(q.m.ko)))].sort();
  // prediction error of Pinnacle's close by band: Pinnacle now, old weights, new weights (walk-forward)
  const Wby = {};
  for (const mo of months.slice(2)) Wby[mo] = fitWeights(S.filter(r => r.mon < mo));
  console.log('\nPREDICTING PINNACLE\'S CLOSE — RMSE of μ / s (goals), test months only');
  for (const bd of BANDS) {
    const L = S.filter(r => r.band === bd[0] && Wby[r.mon]);
    const err = f => { let a = 0, b = 0, n = 0; for (const r of L) { const p = f(r); if (!p) continue; a += (p.mu - r.y.mu) ** 2; b += (p.s - r.y.s) ** 2; n++; } return n ? `${Math.sqrt(a / n).toFixed(3)} / ${Math.sqrt(b / n).toFixed(3)}` : '—'; };
    console.log(`  ${bd[0].padEnd(7)} n ${String(L.length).padStart(6)} · Pinnacle now ${err(r => r.pinNow)} · old weights ${err(r => oldPred(r.x))} · new weights ${err(r => newPred(Wby[r.mon], r.x, r.pinOpen, bd[3]))}`);
  }
  const last = fitWeights(S);
  console.log(`\nNEW WEIGHTS (all months) — μ: [1, Bet365, Pinnacle, (Sbobet)${MOVE ? ', Pinnacle move since open' : ''}] · s: same`);
  for (const [k, w] of Object.entries(last)) console.log(`  ${k.padEnd(12)} n ${String(w.n).padStart(6)} · μ ${w.mu.map(v => v.toFixed(3)).join(', ')} · s ${w.s.map(v => v.toFixed(3)).join(', ')}`);
  fs.writeFileSync(path.join(CACHE, MOVE ? 'weights_by_band.json' : 'weights_by_band_nomove.json'), JSON.stringify(last, null, 1));

  const testMonths = new Set(Object.keys(Wby));
  for (const model of args.includes('--only-new') ? ['new'] : ['old', 'new']) {
    const B = replay(P, Wby, model).filter(b => testMonths.has(b.mon));
    console.log(`\n== ${model.toUpperCase()} WEIGHTS — first sighting ≥ ${MIN}% (< ${MAX}%) per match + side + line, test months ${[...testMonths][0]} … ${[...testMonths].at(-1)}`);
    console.log(line('all', B));
    for (const bd of BANDS) console.log(line(`  ${bd[0]} before KO`, B.filter(b => b.band === bd[0])));
    console.log(line('  AH', B.filter(b => b.mk === 'AH'))); console.log(line('  goal line', B.filter(b => b.mk === 'OU')));
    console.log(line('  with Sbobet', B.filter(b => b.hs))); console.log(line('  no Sbobet', B.filter(b => !b.hs)));
    for (const [lo, hi] of [[5, 8], [8, 12], [12, 20]]) console.log(line(`  edge ${lo}-${hi}%`, B.filter(b => b.e >= lo && b.e < hi)));
    if (model === 'new') for (const bd of BANDS) for (const [lo, hi] of [[5, 8], [8, 20]]) console.log(line(`  ${bd[0]} · edge ${lo}-${hi}%`, B.filter(b => b.band === bd[0] && b.e >= lo && b.e < hi)));
  }
}
main().catch(e => { console.error(e); process.exit(1); });
