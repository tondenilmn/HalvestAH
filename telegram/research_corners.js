'use strict';
/**
 * Odds-movement setups on Bet365's CORNERS over/under (research, added 2027-01-01,
 * user follow-up to research_movement*.js). The Bet365 dataset has no corners, so
 * this reads 7msport:
 *   data.7msport.com/result/<YYYY-MM-DD>/index_en.js   — ids, kick-off (GMT+8), goals,
 *        league, teams, final corners (Team_A_Corner_Arr / Team_B_Corner_Arr)
 *   static-data-expansion.7mdt.com/football/luck/type/4/sdt/<id>.json — Bet365 (company 2)
 *        corners total: p_1 over, p_2 line, p_3 under; pre-match rows have empty `time`,
 *        tag_id 1 = opening (in-play rows carry the corner count as home/away_score)
 *   …/type/2 and /type/3 — Bet365 AH and goal line (same shape as research_7m_timing.js)
 * Lists are parsed as text (no eval). Cached gzipped per day in --cache.
 *
 * Patterns known at the close: corner line up/down/same × over water down/same/up,
 * big corner-line moves (≥ 1), goal-line and AH moves (as research_movement.js) —
 * each bets corners over / under at Bet365's CLOSING corner line + price (quarter
 * lines split). Also: at the OPENING corner price (where the information sits,
 * bettable only if you could act before the move), blind, and a walk-forward pick of
 * pattern × side on earlier months.
 *
 *   node research_corners.js --from 2026-10-01 --to 2026-12-22 [--cache dir] [--fetch-only] [--conc 12]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const argS = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const FROM = argS('--from', '2026-11-01'), TO = argS('--to', '2026-12-22');
const CACHE = argS('--cache', path.join(__dirname, 'data', 'corners_cache'));
const CONC = +argS('--conc', 12);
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
  const file = path.join(CACHE, `c_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const txt = await getText(`https://data.7msport.com/result/${day}/index_en.js`);
  if (!txt) { console.error(`${day}: no results list`); return; }
  const ids = parseArr(txt, 'live_bh_Arr'), st = parseArr(txt, 'Start_time_Arr'), A = parseArr(txt, 'Team_A_Arr'), B = parseArr(txt, 'Team_B_Arr');
  const ga = parseArr(txt, 'live_a_Arr'), gb = parseArr(txt, 'live_b_Arr'), lg = parseArr(txt, 'Match_name_Arr'), ca = parseArr(txt, 'Team_A_Corner_Arr'), cb = parseArr(txt, 'Team_B_Corner_Arr');
  const out = []; let tried = 0;
  await pool(ids.map((_, i) => i), CONC, async i => {
    const p = String(st[i] || '').split(',').map(Number);
    if (p.length < 5 || !isFinite(+ga[i]) || !isFinite(+ca[i]) || !isFinite(+cb[i]) || ca[i] === '' || cb[i] === '') return;
    tried++;
    const id = ids[i], ko = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]) - 8 * 3600e3;
    const h4 = await getText(`https://static-data-expansion.7mdt.com/football/luck/type/4/sdt/${id}.json`);
    let d4; try { d4 = JSON.parse(h4); } catch { return; }
    const pre = d => (d?.['2']?.data || []).filter(r => !r.time && r.updateTime * 1000 < ko && r.p_1 > 1 && r.p_3 > 1 && !r.is_lock)
      .sort((x, y) => x.updateTime - y.updateTime).map(r => [r.updateTime, r.p_1, r.p_2, r.p_3]);
    const c = pre(d4); if (!c.length) return;
    const m = { id, ko, lg: lg[i], h: A[i], a: B[i], ft: [+ga[i], +gb[i]], cn: [+ca[i], +cb[i]], c };
    for (const [ty, k] of [[2, 'ah'], [3, 'ou']]) {
      const h = await getText(`https://static-data-expansion.7mdt.com/football/luck/type/${ty}/sdt/${id}.json`);
      try { const r = pre(JSON.parse(h)); if (r.length) m[k] = r; } catch { /* none */ }
    }
    out.push(m);
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${ids.length} listed · ${tried} with corner counts · ${out.length} with Bet365 pre-match corner prices`);
}

function asian(x, price) {
  const r = y => (y > 0.01 ? price - 1 : y < -0.01 ? -1 : 0);
  const fr = Math.round(x * 4) / 4;
  if (Math.abs(fr * 2 - Math.round(fr * 2)) > 1e-9) return (r(fr + 0.25) + r(fr - 0.25)) / 2;
  return r(fr);
}
const W = 0.03;
const mvLine = (o, c) => (c > o + 0.01 ? 'UP' : c < o - 0.01 ? 'DOWN' : 'SAME');
const mvW = (o, c) => (c < o - W ? 'DOWN' : c > o + W ? 'UP' : 'SAME');

function analyse() {
  const rows = [];
  for (const day of dayList(FROM, TO)) {
    const f = path.join(CACHE, `c_${day}.json.gz`); if (!fs.existsSync(f)) continue;
    for (const m of JSON.parse(zlib.gunzipSync(fs.readFileSync(f)))) {
      const o = m.c[0], c = m.c[m.c.length - 1], tot = m.cn[0] + m.cn[1];
      const pats = [`corner line ${mvLine(o[2], c[2])} + over water ${mvW(o[1], c[1])}`];
      if (Math.abs(c[2] - o[2]) >= 0.99) pats.push(`corner line ${mvLine(o[2], c[2])} ≥ 1`);
      if (m.ou) { const a = m.ou[0], b = m.ou[m.ou.length - 1]; pats.push(`goal line ${mvLine(a[2], b[2])} + over water ${mvW(a[1], b[1])}`); }
      if (m.ah) {
        const a = m.ah[0], b = m.ah[m.ah.length - 1], favHome = a[2] < 0 || (Math.abs(a[2]) < 1e-9 && a[1] <= a[3]);
        const fO = favHome ? a[2] : -a[2], fC = favHome ? b[2] : -b[2];
        pats.push(`AH line ${fC < fO - 0.01 ? 'UP' : fC > fO + 0.01 ? 'DOWN' : 'SAME'} (fav gives ${fC < fO - 0.01 ? 'more' : fC > fO + 0.01 ? 'less' : 'same'})`);
      }
      if (c.length === 1) pats.push('corner price never moved');
      const month = new Date(m.ko).toISOString().slice(0, 7), week = Math.floor(m.ko / (7 * 86400e3));
      rows.push({ month, week, pats, line: c[2], r: {
        over: [asian(tot - o[2], o[1]), asian(tot - c[2], c[1])],
        under: [asian(o[2] - tot, o[3]), asian(c[2] - tot, c[3])],
      }, tot, exp: c[2] });
    }
  }
  if (!rows.length) { console.log('no cached data — run with the fetch first'); return; }
  const weeks = [...new Set(rows.map(r => r.week))].sort((a, b) => a - b);
  const P = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
  const stat = (L, s, at = 1) => { const n = L.length, m = L.reduce((t, x) => t + x.r[s][at], 0) / n, se = Math.sqrt(L.reduce((t, x) => t + (x.r[s][at] - m) ** 2, 0) / n / n); const byw = {}; for (const x of L) byw[x.week] = (byw[x.week] || 0) + x.r[s][1]; return { n, m, se, pos: Object.values(byw).filter(v => v > 0).length, w: Object.keys(byw).length }; };
  const show = (label, L, s) => { if (L.length < 150) return null; const c = stat(L, s), o = stat(L, s, 0); console.log(`  ${(label + ' → ' + s).padEnd(52)} n ${String(c.n).padStart(6)} · at close ${P(c.m).padStart(6)} ± ${(c.se * 100).toFixed(1)} (${c.pos}/${c.w} weeks)${c.m / (c.se || 1) >= 2 ? ' ◀' : ''} · at opening ${P(o.m)}`); return { label, s, ...c }; };

  const lines = {}; for (const r of rows) lines[r.line] = (lines[r.line] || 0) + 1;
  console.log(`BET365 CORNERS O/U — ${rows.length} matches with a pre-match price and final corners, ${FROM} … ${TO} (${weeks.length} weeks)`);
  console.log(`Closing lines: ${Object.entries(lines).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([l, n]) => `${l} (${n})`).join(', ')}`);
  console.log(`Avg corners ${(rows.reduce((t, r) => t + r.tot, 0) / rows.length).toFixed(2)} vs avg closing line ${(rows.reduce((t, r) => t + r.exp, 0) / rows.length).toFixed(2)}\n`);
  console.log('BLIND:'); show('every match', rows, 'over'); show('every match', rows, 'under');
  const PATS = [...new Set(rows.flatMap(r => r.pats))].sort(), all = [];
  for (const p of PATS) { const L = rows.filter(r => r.pats.includes(p)); console.log(`\n${p}  (${(100 * L.length / rows.length).toFixed(1)}%)`); for (const s of ['over', 'under']) { const t = show(p, L, s); if (t) all.push(t); } }
  console.log(`\nSUMMARY: ${all.length} pattern × side pairs; positive at the closing price ${all.filter(t => t.m > 0).length}, ≥ 2 s.e. ${all.filter(t => t.m / t.se >= 2).length} (~${Math.max(1, Math.round(all.length * 0.023))} expected by chance)`);

  // walk-forward by week: choose on earlier weeks (n ≥ 300, ROI ≥ 2%, z ≥ 2.5), bet the next week
  const picks = [];
  for (let wi = 4; wi < weeks.length; wi++) {
    const train = rows.filter(r => r.week < weeks[wi]), test = rows.filter(r => r.week === weeks[wi]);
    const sel = [];
    for (const p of PATS) { const L = train.filter(r => r.pats.includes(p)); if (L.length < 300) continue; for (const s of ['over', 'under']) { const t = stat(L, s); if (t.m >= 0.02 && t.m / t.se >= 2.5) sel.push([p, s]); } }
    for (const r of test) { const used = new Set(); for (const [p, s] of sel) if (r.pats.includes(p) && !used.has(s)) { used.add(s); picks.push({ week: r.week, y: r.r[s][1] }); } }
  }
  if (picks.length) { const m = picks.reduce((t, x) => t + x.y, 0) / picks.length, se = Math.sqrt(picks.reduce((t, x) => t + (x.y - m) ** 2, 0) / picks.length / picks.length); console.log(`WALK-FORWARD (weekly): ${picks.length} bets, ${P(m)} ± ${(se * 100).toFixed(1)} at the closing price`); }
  else console.log('WALK-FORWARD (weekly): no pattern × side qualified on earlier weeks');
}

(async () => {
  if (!process.argv.includes('--no-fetch')) for (const d of dayList(FROM, TO)) await fetchDay(d);
  if (!process.argv.includes('--fetch-only')) analyse();
})();
