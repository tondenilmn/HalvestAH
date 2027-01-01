'use strict';
/**
 * OPENWATCH's predicted close → Bet365 FIRST-HALF handicap / goal line (added 2027-01-01, user request).
 *
 * Idea: Bet365's 1H markets are less watched than the full-match ones, so when the sharp
 * full-match price moves, Bet365's 1H lines may lag. For every match in
 * research_openwatch_7m.js's cache (Bet365 + Pinnacle FT AH + goal-line histories), this
 * fetches 7msport's 1H histories (luck/type/12 = 1H AH, 13 = 1H goal line; companies
 * 2 Bet365, 16 Sbobet, 23 Pinnacle) and the HT score (results list banc_Arr), then replays
 * every price change:
 *
 *   model  — OPENWATCH's live band weights (openwatch_weights_bands.json) → predicted
 *            Pinnacle close (μ, s) → 1H λ = λ_FT × k (k = 1H goal share, walk-forward:
 *            fitted on earlier months' HT goals vs predicted μ) → independent Poisson
 *            → expected return of each Bet365 1H side at its own line and price.
 *   direct — Pinnacle's own 1H price on the same line, de-vigged (proportional).
 *
 * First sighting ≥ MIN% (< MAX%) per match + side + line; ROI on the HT score, at the
 * price and at the minimum (fair × 1.05), CLV vs Pinnacle's closing 1H fair (same line)
 * and "still ≥ the minimum" 10 / 30 min later on Bet365's 1H row.
 *
 *   node research_openwatch_1h.js --cache <research_openwatch_7m cache> [--fetch-only [--shard i/n] | --no-fetch] [--conc 16] [--min 5]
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
// JS array literal → array, without eval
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
const readGz = f => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));
const days = () => fs.readdirSync(CACHE).filter(f => /^o_\d{4}-\d\d-\d\d\.json\.gz$/.test(f)).map(f => f.slice(2, 12)).sort();

async function fetchDay(day) {
  const file = path.join(CACHE, `h1_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const ms = readGz(path.join(CACHE, `o_${day}.json.gz`));
  const txt = await getText(`https://data.7msport.com/result/${day}/index_en.js`);
  if (!txt) { console.error(`${day}: no results list`); return; }
  const ids = parseArr(txt, 'live_bh_Arr'), ht = parseArr(txt, 'banc_Arr');
  const htOf = new Map(ids.map((id, i) => [String(id), String(ht[i] || '')]));
  const out = [];
  await pool(ms, CONC, async m => {
    const h = (htOf.get(String(m.id)) || '').match(/^(\d+)-(\d+)$/); if (!h) return;
    const r = { id: m.id, ht: `${+h[1]}-${+h[2]}` };
    for (const [ty, k] of [[12, 'ah1'], [13, 'ou1']]) {
      let d; try { d = JSON.parse(await getText(`https://static-data-expansion.7mdt.com/football/luck/type/${ty}/sdt/${m.id}.json`)); } catch { d = null; }
      r[k] = {};
      for (const [name, cid] of Object.entries(BOOK)) {
        const rows = (d?.[cid]?.data || []).filter(x => !x.time && x.updateTime * 1000 < m.ko && x.p_1 > 1 && x.p_3 > 1)
          .map(x => [x.updateTime, +x.p_1, +x.p_2, +x.p_3, x.is_lock ? 1 : 0]).sort((x, y) => x[0] - y[0]);
        if (rows.length) r[k][name] = rows;
      }
    }
    if (r.ah1.b365 || r.ou1.b365) out.push(r);
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${ms.length} matches · ${out.length} with Bet365 1H pre-match prices`);
}

// ── helpers (as research_openwatch_7m.js) ──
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
const band = h => h >= 72 ? '72h+' : h >= 24 ? '24-72h' : h >= 6 ? '6-24h' : h >= 1 ? '1-6h' : '<1h';
function sidesOf(ahRow, ouRow) { // 1H rows, same layout as the FT ones (p_2 = home handicap)
  const out = [];
  if (ahRow && !ahRow[4]) { const l = ahRow[2]; out.push(['AH', 'home', l, ahRow[1], ahRow[3]], ['AH', 'away', -l, ahRow[3], ahRow[1]]); }
  if (ouRow && !ouRow[4]) out.push(['OU', 'over', ouRow[2], ouRow[1], ouRow[3]], ['OU', 'under', ouRow[2], ouRow[3], ouRow[1]]);
  return out; // [market, side, line (the side's own), price, other side's price]
}
// expected return of a 1H side under (μ, s) with 1H share k (independent Poisson, as fair_model's 1H)
const gridCache = new Map();
function ev1h(mu, s, k, mk, side, line, price) {
  const [lh, la] = MF.lam(mu, s);
  const key = `${(lh * k).toFixed(3)}|${(la * k).toFixed(3)}`;
  let P = gridCache.get(key); if (!P) { P = FM.scoreGrid(lh * k, la * k, 0); if (gridCache.size > 5e5) gridCache.clear(); gridCache.set(key, P); }
  const homeLine = mk === 'AH' ? (side === 'home' ? line : -line) : line;
  const d = mk === 'AH' ? FM.ahDist(P, homeLine, side) : FM.ouDist(P, homeLine, side);
  return d.w * price + d.hw * (1 + price) / 2 + d.p + d.hl * 0.5;
}
const devig = (p, q) => p * (1 / p + 1 / q); // proportional fair odds of the side priced p
const settle = (mk, side, line, ht, price) => payout({ mk, side, line, sc: '0-0' }, ht, price);

function analyse() {
  const P = [];
  for (const day of days()) {
    const f = path.join(CACHE, `h1_${day}.json.gz`); if (!fs.existsSync(f)) continue;
    const byId = new Map(readGz(path.join(CACHE, `o_${day}.json.gz`)).map(m => [String(m.id), m]));
    for (const h of readGz(f)) { const m = byId.get(String(h.id)); if (m) P.push({ m, h }); }
  }
  console.log(`OPENWATCH → BET365 FIRST HALF — ${P.length} matches with Bet365 1H pre-match prices + HT score (${days()[0]} … ${days().at(-1)})\n`);

  // 1H goal share k per month, fitted on earlier months: Σ HT goals / Σ predicted close μ
  const months = [...new Set(P.map(q => monthOf(q.m.ko)))].sort();
  const acc = {}; // month → [htGoals, mu]
  for (const q of P) {
    const c = msOf(q.m.ah.pin.at(-1), q.m.ou.pin.at(-1)); if (!c) continue;
    const [a, b] = q.h.ht.split('-').map(Number), mo = monthOf(q.m.ko);
    (acc[mo] = acc[mo] || [0, 0, 0]); acc[mo][0] += a + b; acc[mo][1] += c.mu; acc[mo][2]++;
  }
  const kBy = {};
  months.forEach((mo, i) => { const prev = months.slice(0, i).map(x => acc[x]).filter(Boolean); const g = prev.reduce((s, v) => s + v[0], 0), u = prev.reduce((s, v) => s + v[1], 0); kBy[mo] = u > 0 ? g / u : null; });
  const all = Object.values(acc).reduce((s, v) => [s[0] + v[0], s[1] + v[1], s[2] + v[2]], [0, 0, 0]);
  console.log(`1H goal share of Pinnacle's closing total: ${(all[0] / all[1]).toFixed(3)} (fair_model uses 0.445) · ${all[2]} matches\n`);
  const test = months.slice(1);

  // calibration at Pinnacle's close: model P(1H over L) vs actual, common lines
  const cal = {};
  for (const q of P) {
    const k = kBy[monthOf(q.m.ko)]; if (!k) continue;
    const c = msOf(q.m.ah.pin.at(-1), q.m.ou.pin.at(-1)); if (!c) continue;
    const [a, b] = q.h.ht.split('-').map(Number);
    for (const L of [0.5, 1.5]) { const [lh, la] = MF.lam(c.mu, c.s), pm = 1 - FM.ouDist(FM.scoreGrid(lh * k, la * k, 0), L, 'under').w; const e = (cal[L] = cal[L] || [0, 0, 0]); e[0] += pm; e[1] += (a + b > L) ? 1 : 0; e[2]++; }
  }
  for (const [L, e] of Object.entries(cal)) console.log(`calibration 1H over ${L}: model ${(e[0] / e[2] * 100).toFixed(1)}% vs actual ${(e[1] / e[2] * 100).toFixed(1)}% (${e[2]})`);

  const bets = { model: [], direct: [] }, blind = [];
  for (const q of P) {
    const { m, h } = q, mo = monthOf(m.ko), k = kBy[mo]; if (!k || !test.includes(mo)) continue;
    const koS = m.ko / 1000;
    const pinC = { ah: stateAt(h.ah1.pin, koS), ou: stateAt(h.ou1.pin, koS) };
    const pinCloseFair = (mk, side, line) => { const r = pinC[mk === 'AH' ? 'ah' : 'ou']; if (!r || r[4]) return null; const s = sidesOf(mk === 'AH' ? r : null, mk === 'OU' ? r : null).find(z => z[1] === side); return s && Math.abs(s[2] - line) < 1e-6 ? devig(s[3], s[4]) : null; };
    // blind: Bet365's last 1H pre-match price, every side
    for (const s of sidesOf(stateAt(h.ah1.b365, koS), stateAt(h.ou1.b365, koS))) { const r = settle(s[0], s[1], s[2], h.ht, s[3]); if (r != null) blind.push({ mk: s[0], r: r - 1 }); }
    const times = [...new Set([m.ah.b365, m.ou.b365, m.ah.pin, m.ou.pin, m.ah.sbo || [], m.ou.sbo || [], h.ah1.b365 || [], h.ou1.b365 || [], h.ah1.pin || [], h.ou1.pin || []].flatMap(r => r.map(x => x[0])))].sort((a, b) => a - b);
    const seen = { model: new Set(), direct: new Set() };
    for (const t of times) {
      const hrs = (koS - t) / 3600; if (hrs <= 0.05) continue;
      const bAH = stateAt(h.ah1.b365, t), bOU = stateAt(h.ou1.b365, t); if (!bAH && !bOU) continue;
      const x = { b: msOf(stateAt(m.ah.b365, t), stateAt(m.ou.b365, t)), p: msOf(stateAt(m.ah.pin, t), stateAt(m.ou.pin, t)), s: msOf(stateAt(m.ah.sbo, t), stateAt(m.ou.sbo, t)) };
      const pred = x.b && x.p ? OW.predictClose(x.b, x.p, x.s, hrs) : null;
      const pAH = stateAt(h.ah1.pin, t), pOU = stateAt(h.ou1.pin, t);
      for (const [mk, side, line, price] of sidesOf(bAH, bOU)) {
        const key = `${mk}|${side}|${line}`;
        const pinS = sidesOf(mk === 'AH' ? pAH : null, mk === 'OU' ? pOU : null).find(z => z[1] === side && Math.abs(z[2] - line) < 1e-6);
        const fairDirect = pinS ? devig(pinS[3], pinS[4]) : null;
        const evs = { model: pred ? ev1h(pred.mu, pred.s, k, mk, side, line, price) : null, direct: fairDirect ? price / fairDirect : null };
        for (const kind of ['model', 'direct']) {
          const ev = evs[kind]; if (ev == null || seen[kind].has(key)) continue;
          const e = (ev - 1) * 100; if (e < MIN || e >= MAX) continue;
          seen[kind].add(key);
          const fair = price / ev, mo5 = fair * 1.05;
          const later = d => { const t2 = t + d * 60; if (t2 >= koS) return false; const r = stateAt(mk === 'AH' ? h.ah1.b365 : h.ou1.b365, t2); if (!r || r[4]) return false; const s2 = sidesOf(mk === 'AH' ? r : null, mk === 'OU' ? r : null).find(z => z[1] === side); return !!s2 && Math.abs(s2[2] - line) < 1e-6 && s2[3] >= mo5 - 1e-9; };
          const r = settle(mk, side, line, h.ht, price); if (r == null) continue;
          const cf = pinCloseFair(mk, side, line);
          const other = kind === 'model' ? evs.direct : evs.model;
          bets[kind].push({ mon: mo, band: band(hrs), mk, side, e, r: r - 1, rMin: settle(mk, side, line, h.ht, mo5) - 1, clv: cf ? price / cf - 1 : null, l10: later(10), l30: later(30), agree: other != null && other >= 1.03 });
        }
      }
    }
  }
  const P1 = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
  const row = (n, L) => {
    if (!L.length) return;
    const mean = a => a.reduce((s, v) => s + v, 0) / a.length;
    const m = mean(L.map(b => b.r)), se = Math.sqrt(L.reduce((s, b) => s + (b.r - m) ** 2, 0) / L.length / L.length);
    const C = L.filter(b => b.clv != null), mo = {}; for (const b of L) (mo[b.mon] = mo[b.mon] || []).push(b.r);
    console.log(`  ${n.padEnd(28)} ${String(L.length).padStart(6)} · ROI ${P1(m).padStart(6)} ± ${(se * 100).toFixed(1)} · at min ${P1(mean(L.map(b => b.rMin))).padStart(6)} · CLV ${C.length ? P1(mean(C.map(b => b.clv))) : '—'} (${C.length}) · still ≥ min 10/30 min ${(L.filter(b => b.l10).length / L.length * 100).toFixed(0)}/${(L.filter(b => b.l30).length / L.length * 100).toFixed(0)}% · ${Object.values(mo).filter(v => v.reduce((s, x) => s + x, 0) > 0).length}/${Object.keys(mo).length} mo`);
  };
  console.log(`\nBLIND — every Bet365 1H side at its last pre-match price, test months ${test[0]} … ${test.at(-1)}`);
  row('all', blind.map(b => ({ ...b, rMin: b.r, clv: null, l10: 0, l30: 0, mon: 'x' })));
  for (const mk of ['AH', 'OU']) row(mk, blind.filter(b => b.mk === mk).map(b => ({ ...b, rMin: b.r, clv: null, l10: 0, l30: 0, mon: 'x' })));
  for (const [kind, title] of [['model', 'MODEL — OPENWATCH predicted close → 1H fair'], ['direct', 'DIRECT — Pinnacle 1H de-vigged, same line']]) {
    const B = bets[kind];
    console.log(`\n${title}: first sighting ≥ ${MIN}% (< ${MAX}%) per match + side + line`);
    row('all', B);
    for (const bd of ['72h+', '24-72h', '6-24h', '1-6h', '<1h']) row(`${bd} before KO`, B.filter(b => b.band === bd));
    for (const mk of ['AH', 'OU']) row(mk === 'AH' ? '1H handicap' : '1H goal line', B.filter(b => b.mk === mk));
    for (const sd of ['home', 'away', 'over', 'under']) row(`  ${sd}`, B.filter(b => b.side === sd));
    for (const [n, lo, hi] of [['edge 5-8%', 5, 8], ['edge 8-12%', 8, 12], ['edge 12-20%', 12, 20]]) row(n, B.filter(b => b.e >= lo && b.e < hi));
    row(kind === 'model' ? 'Pinnacle 1H also ≥ 3%' : 'model also ≥ 3%', B.filter(b => b.agree));
    row(kind === 'model' ? 'Pinnacle 1H not ≥ 3% / none' : 'model not ≥ 3% / none', B.filter(b => !b.agree));
    row('72h+ any · 6-72h edge ≥ 8%', B.filter(b => b.band === '72h+' || ((b.band === '24-72h' || b.band === '6-24h') && b.e >= 8)));
  }
}

(async () => {
  if (!args.includes('--no-fetch')) {
    const [si, sn] = opt('--shard', '0/1').split('/').map(Number); // --shard i/n: every n-th day from i (parallel downloaders)
    const todo = days().filter((d, i) => i % sn === si && !fs.existsSync(path.join(CACHE, `h1_${d}.json.gz`)));
    for (const d of todo) await fetchDay(d);
  }
  if (!args.includes('--fetch-only')) analyse();
})();
