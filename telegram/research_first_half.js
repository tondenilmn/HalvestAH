'use strict';
/**
 * Odds-movement setups on Bet365's FIRST-HALF markets (research, added 2027-01-01,
 * user follow-up to research_movement*.js). Real Bet365 1H prices from 7msport
 * (company 2; Bet365 history there starts ~January 2026):
 *   luck/type/11 = 1H 1X2 (p_1 home, p_2 draw, p_3 away)
 *   luck/type/12 = 1H Asian handicap (p_2 = home handicap), luck/type/13 = 1H goal line
 *   luck/type/2 / 3 = full-time AH / goal line (their moves as patterns too)
 * Half-time score = the results list's banc_Arr ('h-a'; checked ≤ the FT score on 776
 * matches). Lists parsed as text (no eval). Cached gzipped per day in --cache.
 *
 * Patterns known at the close: 1H AH line × favourite's water, 1H goal line × Over
 * water, 1H 1X2 favourite / draw price shortened / drifted ≥ 5%, FT AH line move,
 * FT goal line × Over water. Each bets 1H AH favourite / underdog, 1H Over / Under
 * and 1H 1X2 favourite / draw / underdog at Bet365's CLOSING 1H price (quarter
 * lines split; favourite = side giving goals on the opening FT handicap). Also at
 * the OPENING price (where the information sits), blind, and a weekly walk-forward
 * pick of pattern × bet chosen on earlier weeks.
 *
 *   node research_first_half.js --from 2026-01-01 --to 2026-12-22 [--cache dir] [--fetch-only] [--no-fetch] [--conc 12] [--step 2 = every other day]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const argS = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const FROM = argS('--from', '2026-11-01'), TO = argS('--to', '2026-12-22');
const CACHE = argS('--cache', path.join(__dirname, 'data', 'firsthalf_cache'));
const CONC = +argS('--conc', 12), STEP = +argS('--step', 1);
fs.mkdirSync(CACHE, { recursive: true });

async function getText(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
      if (r.status === 404) return '';
      if (r.ok) return await r.text();
    } catch { /* retry */ }
    await new Promise(r => setTimeout(r, 1500 * (i + 1)));
  }
  return null;
}
async function pool(items, n, fn) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } })); }
const dayList = (a, b) => { const out = []; for (let t = Date.parse(a + 'T00:00:00Z'); t <= Date.parse(b + 'T00:00:00Z'); t += 86400e3) out.push(new Date(t).toISOString().slice(0, 10)); return out; };

// JS array literal of numbers / 'strings' → JS array, without eval
function parseArr(txt, name) {
  const m = txt.match(new RegExp(`var ${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`)); if (!m) return [];
  const out = []; const s = m[1]; let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'" || c === '"') { let j = i + 1, v = ''; while (j < s.length && s[j] !== c) { if (s[j] === '\\') { v += s[j + 1]; j += 2; } else v += s[j++]; } out.push(v); i = j + 1; while (i < s.length && s[i] !== ',') i++; i++; }
    else if (/[\s,]/.test(c)) { if (c === ',' && (out.length === 0 || /,\s*$/.test(s.slice(0, i)))) { /* empty slot */ } i++; }
    else { let j = i; while (j < s.length && s[j] !== ',') j++; const t = s.slice(i, j).trim(); out.push(t === '' ? null : isFinite(+t) ? +t : t); i = j + 1; }
  }
  return out;
}


async function fetchDay(day) {
  const file = path.join(CACHE, `h_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const txt = await getText(`https://data.7msport.com/result/${day}/index_en.js`);
  if (!txt) { console.error(`${day}: no results list`); return; }
  const ids = parseArr(txt, 'live_bh_Arr'), st = parseArr(txt, 'Start_time_Arr'), ga = parseArr(txt, 'live_a_Arr'), gb = parseArr(txt, 'live_b_Arr');
  const ht = parseArr(txt, 'banc_Arr'), lg = parseArr(txt, 'Match_name_Arr');
  const out = []; let tried = 0;
  const pre = (d, ko) => (d?.['2']?.data || []).filter(r => !r.time && r.updateTime * 1000 < ko && r.p_1 > 1 && r.p_3 > 1 && !r.is_lock)
    .sort((x, y) => x.updateTime - y.updateTime).map(r => [r.updateTime, r.p_1, r.p_2, r.p_3]);
  await pool(ids.map((_, i) => i), CONC, async i => {
    const p = String(st[i] || '').split(',').map(Number), h = String(ht[i] || '').match(/^(\d+)-(\d+)$/);
    if (p.length < 5 || !h || !isFinite(+ga[i]) || ga[i] === '') return;
    tried++;
    const id = ids[i], ko = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]) - 8 * 3600e3;
    const get = async ty => { const t = await getText(`https://static-data-expansion.7mdt.com/football/luck/type/${ty}/sdt/${id}.json`); try { return pre(JSON.parse(t), ko); } catch { return []; } };
    const ah1 = await get(12); if (!ah1.length) return;          // no Bet365 1H handicap → skip the rest
    const m = { id, ko, lg: lg[i], ht: [+h[1], +h[2]], ft: [+ga[i], +gb[i]], ah1 };
    for (const [ty, k] of [[13, 'ou1'], [11, 'x1'], [2, 'ah'], [3, 'ou']]) { const r = await get(ty); if (r.length) m[k] = r; }
    out.push(m);
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${ids.length} listed · ${tried} with HT score · ${out.length} with Bet365 pre-match 1H prices`);
}

function asian(x, price) {
  const r = y => (y > 0.01 ? price - 1 : y < -0.01 ? -1 : 0);
  const fr = Math.round(x * 4) / 4;
  if (Math.abs(fr * 2 - Math.round(fr * 2)) > 1e-9) return (r(fr + 0.25) + r(fr - 0.25)) / 2;
  return r(fr);
}
const W = 0.03, R = 0.05;
const mvLine = (o, c) => (c > o + 0.01 ? 'UP' : c < o - 0.01 ? 'DOWN' : 'SAME');
const mvW = (o, c) => (c < o - W ? 'DOWN' : c > o + W ? 'UP' : 'SAME');
const BETS = ['AH fav', 'AH dog', 'over', 'under', '1X2 fav', '1X2 draw', '1X2 dog'];

function analyse() {
  const rows = [];
  for (const day of dayList(FROM, TO)) {
    const f = path.join(CACHE, `h_${day}.json.gz`); if (!fs.existsSync(f)) continue;
    for (const m of JSON.parse(zlib.gunzipSync(fs.readFileSync(f)))) {
      const ftAh = m.ah?.[0];
      const favHome = ftAh ? (ftAh[2] < 0 || (Math.abs(ftAh[2]) < 1e-9 && ftAh[1] <= ftAh[3])) : (m.ah1[0][2] < 0 || (Math.abs(m.ah1[0][2]) < 1e-9 && m.ah1[0][1] <= m.ah1[0][3]));
      const sg = favHome ? 1 : -1, d = m.ht[0] - m.ht[1], tot = m.ht[0] + m.ht[1];
      const r = {}, pats = [];
      { // 1H AH
        const o = m.ah1[0], c = m.ah1[m.ah1.length - 1];
        const fO = sg * o[2], fC = sg * c[2];
        const fp = x => (favHome ? x[1] : x[3]), dp = x => (favHome ? x[3] : x[1]);
        r['AH fav'] = [asian(sg * d + fO, fp(o)), asian(sg * d + fC, fp(c))];
        r['AH dog'] = [asian(-sg * d - fO, dp(o)), asian(-sg * d - fC, dp(c))];
        pats.push(`1H AH line ${fC < fO - 0.01 ? 'UP' : fC > fO + 0.01 ? 'DOWN' : 'SAME'} + fav water ${mvW(fp(o), fp(c))}`);
      }
      if (m.ou1) { const o = m.ou1[0], c = m.ou1[m.ou1.length - 1]; r.over = [asian(tot - o[2], o[1]), asian(tot - c[2], c[1])]; r.under = [asian(o[2] - tot, o[3]), asian(c[2] - tot, c[3])]; pats.push(`1H goal line ${mvLine(o[2], c[2])} + over water ${mvW(o[1], c[1])}`); }
      if (m.x1) {
        const o = m.x1[0], c = m.x1[m.x1.length - 1], fi = favHome ? 1 : 3, di = favHome ? 3 : 1;
        const res = d > 0 ? 1 : d === 0 ? 2 : 3;
        r['1X2 fav'] = [res === fi ? o[fi] - 1 : -1, res === fi ? c[fi] - 1 : -1];
        r['1X2 draw'] = [res === 2 ? o[2] - 1 : -1, res === 2 ? c[2] - 1 : -1];
        r['1X2 dog'] = [res === di ? o[di] - 1 : -1, res === di ? c[di] - 1 : -1];
        const mv = (a, b) => (b / a - 1 < -R ? 'shortened' : b / a - 1 > R ? 'drifted' : 'steady');
        pats.push(`1H 1X2 fav ${mv(o[fi], c[fi])}`, `1H 1X2 draw ${mv(o[2], c[2])}`);
      }
      if (m.ah) { const o = m.ah[0], c = m.ah[m.ah.length - 1], fO = sg * o[2], fC = sg * c[2]; pats.push(`FT AH line ${fC < fO - 0.01 ? 'UP' : fC > fO + 0.01 ? 'DOWN' : 'SAME'}`); }
      if (m.ou) { const o = m.ou[0], c = m.ou[m.ou.length - 1]; pats.push(`FT goal line ${mvLine(o[2], c[2])} + over water ${mvW(o[1], c[1])}`); }
      rows.push({ week: Math.floor(m.ko / (7 * 86400e3)), pats, r });
    }
  }
  if (!rows.length) { console.log('no cached data'); return; }
  const weeks = [...new Set(rows.map(x => x.week))].sort((a, b) => a - b);
  const P = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
  const stat = (L, b, at = 1) => { L = L.filter(x => x.r[b]); const n = L.length; if (!n) return { n: 0 }; const m = L.reduce((t, x) => t + x.r[b][at], 0) / n, se = Math.sqrt(L.reduce((t, x) => t + (x.r[b][at] - m) ** 2, 0) / n / n); const byw = {}; for (const x of L) byw[x.week] = (byw[x.week] || 0) + x.r[b][1]; return { n, m, se, pos: Object.values(byw).filter(v => v > 0).length, w: Object.keys(byw).length }; };
  const show = (label, L, b) => { const c = stat(L, b); if (c.n < 300) return null; const o = stat(L, b, 0); console.log(`  ${(label + ' → ' + b).padEnd(62)} n ${String(c.n).padStart(6)} · at close ${P(c.m).padStart(6)} ± ${(c.se * 100).toFixed(1)} (${c.pos}/${c.w} wk)${c.m / (c.se || 1) >= 2 ? ' ◀' : ''} · at opening ${P(o.m)}`); return { label, b, ...c }; };
  console.log(`BET365 FIRST-HALF MARKETS — ${rows.length} matches, ${FROM} … ${TO} (${weeks.length} weeks)\n`);
  console.log('BLIND:'); for (const b of BETS) show('every match', rows, b);
  const PATS = [...new Set(rows.flatMap(x => x.pats))].sort(), all = [];
  const relevant = (p, b) => (p.startsWith('1H AH') ? b.startsWith('AH') : p.startsWith('1H goal') || p.startsWith('FT goal') ? b === 'over' || b === 'under' : p.startsWith('1H 1X2') ? b.startsWith('1X2') : true);
  for (const p of PATS) { const L = rows.filter(x => x.pats.includes(p)); console.log(`\n${p}  (${(100 * L.length / rows.length).toFixed(1)}%)`); for (const b of BETS) if (relevant(p, b)) { const t = show(p, L, b); if (t) all.push(t); } }
  all.sort((a, b) => b.m - a.m);
  console.log(`\nSUMMARY: ${all.length} pattern × bet pairs; positive at the closing price ${all.filter(t => t.m > 0).length}, ≥ 2 s.e. ${all.filter(t => t.m / t.se >= 2).length} (~${Math.max(1, Math.round(all.length * 0.023))} expected by chance)`);
  for (const t of all.slice(0, 8)) console.log(`  ${P(t.m).padStart(6)} ± ${(t.se * 100).toFixed(1)} · ${t.pos}/${t.w} weeks · n ${t.n} · ${t.label} → ${t.b}`);
  const picks = [];
  for (let wi = 6; wi < weeks.length; wi++) {
    const train = rows.filter(x => x.week < weeks[wi]), test = rows.filter(x => x.week === weeks[wi]), sel = [];
    for (const p of PATS) { const L = train.filter(x => x.pats.includes(p)); for (const b of BETS) { if (!relevant(p, b)) continue; const t = stat(L, b); if (t.n >= 400 && t.m >= 0.02 && t.m / t.se >= 2.5) sel.push([p, b]); } }
    for (const x of test) { const used = new Set(); for (const [p, b] of sel) if (x.pats.includes(p) && x.r[b] && !used.has(b)) { used.add(b); picks.push(x.r[b][1]); } }
  }
  if (picks.length) { const m = picks.reduce((a, b) => a + b, 0) / picks.length, se = Math.sqrt(picks.reduce((a, b) => a + (b - m) ** 2, 0) / picks.length / picks.length); console.log(`WALK-FORWARD (weekly, n ≥ 400 / ROI ≥ 2% / z ≥ 2.5 on earlier weeks): ${picks.length} bets, ${P(m)} ± ${(se * 100).toFixed(1)} at the closing price`); }
  else console.log('WALK-FORWARD (weekly): no pattern × bet qualified on earlier weeks');
}

(async () => {
  if (!process.argv.includes('--no-fetch')) for (const [i, d] of dayList(FROM, TO).entries()) if (i % STEP === 0) await fetchDay(d);
  if (!process.argv.includes('--fetch-only')) analyse();
})();
