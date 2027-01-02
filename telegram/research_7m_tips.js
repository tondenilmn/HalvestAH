'use strict';
/**
 * Do 7msport's free match tips (predict.7msport.com, "Master M: <team|Draw> (★★★)") beat the
 * market? (added 2027-01-02, user request)
 *
 * Data: research_openwatch_7m.js's cache (o_<day>: id, ko, ft, lg, h, a, Bet365/Pinnacle AH +
 * goal-line histories). Per match: predict.7msport.com/en/data/<id>.shtml (404 = no tip) →
 * pick + stars; for tipped matches 7msport's 1X2 history (luck/type/1, Bet365 = 2, Pinnacle =
 * 23, p_1 home / p_2 draw / p_3 away). When a tip was published is unknown, so each tip is
 * settled at Bet365's 1X2 price at kick-off, 6 h before and at opening, vs Pinnacle's closing
 * 1X2 (power de-vig) and vs blind betting the same side + price band; team tips also on
 * Bet365's Asian handicap at kick-off.
 *
 *   node research_7m_tips.js --cache <dir> [--fetch-only [--shard i/n] | --no-fetch]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { payout } = require('./livegap_report');

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const CACHE = opt('--cache', path.join(__dirname, 'data', 'ow7m'));
const CONC = +opt('--conc', 12);
const readGz = f => JSON.parse(zlib.gunzipSync(fs.readFileSync(f)));
const days = () => fs.readdirSync(CACHE).filter(f => /^o_\d{4}-\d\d-\d\d\.json\.gz$/.test(f)).map(f => f.slice(2, 12)).sort();

async function get(url) {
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

const bigrams = s => { const t = s.toLowerCase().replace(/[^a-z0-9]/g, ''); const o = []; for (let i = 0; i < t.length - 1; i++) o.push(t.slice(i, i + 2)); return o; };
const dice = (a, b) => { const A = bigrams(a), B = bigrams(b); if (!A.length || !B.length) return 0; const m = new Map(); for (const x of A) m.set(x, (m.get(x) || 0) + 1); let c = 0; for (const x of B) if (m.get(x) > 0) { c++; m.set(x, m.get(x) - 1); } return 2 * c / (A.length + B.length); };

function parseTip(html) {
  const t = html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const vs = t.match(/\)\s*(.+?)\s+VS\s+(.+?)\s*\(/);
  const m = t.match(/Master [^:]*:\s*([^(]+?)\s*\((★+)\)/);
  if (!m) return null;
  return { hn: vs ? vs[1].trim() : '', an: vs ? vs[2].trim() : '', pick: m[1].trim(), stars: m[2].length };
}

async function fetchDay(day) {
  const file = path.join(CACHE, `tips_${day}.json.gz`);
  if (fs.existsSync(file)) return;
  const out = [];
  await pool(readGz(path.join(CACHE, `o_${day}.json.gz`)), CONC, async m => {
    const html = await get(`https://predict.7msport.com/en/data/${m.id}.shtml`);
    if (!html) return;
    const tip = parseTip(html); if (!tip) return;
    let x12 = null;
    try {
      const d = JSON.parse(await get(`https://static-data-expansion.7mdt.com/football/luck/type/1/sdt/${m.id}.json`));
      x12 = {};
      for (const [name, cid] of [['b365', '2'], ['pin', '23']]) {
        const rows = (d?.[cid]?.data || []).filter(r => !r.time && r.updateTime * 1000 < m.ko && r.p_1 > 1 && r.p_2 > 1 && r.p_3 > 1)
          .map(r => [r.updateTime, +r.p_1, +r.p_2, +r.p_3]).sort((a, b) => a[0] - b[0]);
        if (rows.length) x12[name] = rows;
      }
    } catch { /* no 1X2 */ }
    out.push({ id: m.id, ...tip, x12 });
  });
  fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out)));
  console.error(`${day}: ${out.length} tips`);
}

// ── analysis ──
const stateAt = (rows, t) => { if (!rows) return null; let r = null; for (const x of rows) { if (x[0] <= t) r = x; else break; } return r; };
function devigPower(o) { const q = o.map(x => 1 / x); let lo = 0.5, hi = 3; for (let i = 0; i < 50; i++) { const k = (lo + hi) / 2, s = q.reduce((a, v) => a + v ** k, 0); if (s > 1) lo = k; else hi = k; } const k = (lo + hi) / 2; return q.map(v => v ** k); }
const band = p => p < 1.5 ? '<1.50' : p < 2 ? '1.50-2' : p < 2.8 ? '2-2.80' : p < 4 ? '2.80-4' : '4+';
const P1 = v => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}%`;
const SIDES = ['home', 'draw', 'away'];

function analyse() {
  const T = [], blind = [];
  let tips = 0, unmatched = [];
  for (const day of days()) {
    const f = path.join(CACHE, `tips_${day}.json.gz`); if (!fs.existsSync(f)) continue;
    const byId = new Map(readGz(path.join(CACHE, `o_${day}.json.gz`)).map(m => [String(m.id), m]));
    for (const tp of readGz(f)) {
      const m = byId.get(String(tp.id)); if (!m || !m.ft) continue; tips++;
      let side;
      if (/^draw$/i.test(tp.pick)) side = 1;
      else { const dh = Math.max(dice(tp.pick, tp.hn), dice(tp.pick, m.h)), da = Math.max(dice(tp.pick, tp.an), dice(tp.pick, m.a)); side = dh > da && dh >= 0.5 ? 0 : da > dh && da >= 0.5 ? 2 : -1; }
      if (side < 0) { unmatched.push(tp.pick); continue; }
      const [g1, g2] = m.ft.split('-').map(Number), res = g1 > g2 ? 0 : g1 === g2 ? 1 : 2;
      const ko = m.ko / 1000, b = tp.x12?.b365, pn = tp.x12?.pin;
      const at = { close: stateAt(b, ko), h6: stateAt(b, ko - 6 * 3600), open: b?.[0] || null };
      const pc = stateAt(pn, ko), pf = pc ? devigPower([pc[1], pc[2], pc[3]]) : null;
      const mon = new Date(m.ko).toISOString().slice(0, 7);
      // AH for team tips at Bet365's kick-off line (p_2 = home handicap)
      let ah = null;
      const a = stateAt(m.ah?.b365, ko);
      if (a && side !== 1 && !a[4]) { const r = payout({ mk: 'AH', side: side === 0 ? 'home' : 'away', line: side === 0 ? a[2] : -a[2], sc: '0-0' }, m.ft, side === 0 ? a[1] : a[3]); if (r != null) ah = { r: r - 1, line: side === 0 ? a[2] : -a[2] }; }
      T.push({ side, stars: tp.stars, res, at, pf, mon, ah, lg: m.lg });
      if (at.close) for (let i = 0; i < 3; i++) blind.push({ side: i, p: at.close[i + 1], r: (i === res ? at.close[i + 1] : 0) - 1 });
    }
  }
  // blind ROI by side + price band (all sides of tipped matches at Bet365's close)
  const B = {}; for (const x of blind) { const k = `${x.side}|${band(x.p)}`; (B[k] = B[k] || [0, 0]); B[k][0] += x.r; B[k][1]++; }
  const blindOf = (side, p) => { const e = B[`${side}|${band(p)}`]; return e && e[1] >= 50 ? e[0] / e[1] : null; };

  const row = (name, L, when = 'close') => {
    const S = L.filter(t => t.at[when]); if (!S.length) { console.log(`  ${name.padEnd(30)} —`); return; }
    const rs = S.map(t => (t.side === t.res ? t.at[when][t.side + 1] : 0) - 1);
    const m = rs.reduce((a, b) => a + b, 0) / rs.length, se = Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / rs.length / rs.length);
    const vb = S.map((t, i) => { const bl = blindOf(t.side, t.at[when][t.side + 1]); return bl == null ? null : rs[i] - bl; }).filter(v => v != null);
    const hit = S.filter(t => t.side === t.res).length / S.length;
    const P = S.filter(t => t.pf), pin = P.length ? P.reduce((a, t) => a + t.pf[t.side], 0) / P.length : null, hitP = P.length ? P.filter(t => t.side === t.res).length / P.length : null;
    const mo = {}; S.forEach((t, i) => (mo[t.mon] = mo[t.mon] || []).push(rs[i]));
    console.log(`  ${name.padEnd(30)} ${String(S.length).padStart(6)} · hit ${(hit * 100).toFixed(1)}%` + (pin != null ? ` (Pinnacle says ${(pin * 100).toFixed(1)}%, won ${(hitP * 100).toFixed(1)}% on ${P.length})` : '') +
      ` · ROI ${P1(m)} ± ${(se * 100).toFixed(1)}` + (vb.length ? ` · vs blind ${P1(vb.reduce((a, b) => a + b, 0) / vb.length)}` : '') + ` · ${Object.values(mo).filter(v => v.reduce((a, b) => a + b, 0) > 0).length}/${Object.keys(mo).length} mo`);
  };
  const withPrice = T.filter(t => t.at.close);
  console.log(`7MSPORT TIPS — ${tips} tips on ${days().length} cached days (${days()[0]} … ${days().at(-1)}), ${unmatched.length} picks not matched to a team, ${withPrice.length} with a Bet365 1X2 price\n`);
  console.log(`ALL TIPS at Bet365's 1X2 price — kick-off / 6 h before / opening (hit = tipped side won; "Pinnacle says" = its closing fair chance of that side)`);
  row('at kick-off', T, 'close'); row('6 h before', T, 'h6'); row('at opening', T, 'open');
  console.log(`\nBY SIDE (kick-off price)`); for (let s = 0; s < 3; s++) row(SIDES[s], T.filter(t => t.side === s));
  console.log(`\nBY STARS (kick-off price)`); for (const st of [...new Set(T.map(t => t.stars))].sort()) row(`${'★'.repeat(st)}`, T.filter(t => t.stars === st));
  console.log(`\nBY TIPPED SIDE'S PRICE (kick-off)`); for (const b of ['<1.50', '1.50-2', '2-2.80', '2.80-4', '4+']) row(b, T.filter(t => t.at.close && band(t.at.close[t.side + 1]) === b));
  console.log(`\nBY MONTH (kick-off)`); for (const mo of [...new Set(T.map(t => t.mon))].sort()) row(mo, T.filter(t => t.mon === mo));
  const A = T.filter(t => t.ah);
  if (A.length) {
    const m = A.reduce((a, t) => a + t.ah.r, 0) / A.length, se = Math.sqrt(A.reduce((a, t) => a + (t.ah.r - m) ** 2, 0) / A.length / A.length);
    console.log(`\nTEAM TIPS ON BET365'S ASIAN HANDICAP (kick-off line + price): ${A.length} · ROI ${P1(m)} ± ${(se * 100).toFixed(1)} (blind Bet365 AH ≈ −4.5%)`);
    for (const st of [...new Set(A.map(t => t.stars))].sort()) { const S = A.filter(t => t.stars === st), mm = S.reduce((a, t) => a + t.ah.r, 0) / S.length; console.log(`  ${'★'.repeat(st).padEnd(6)} ${S.length} · ROI ${P1(mm)}`); }
  }
  console.log(`\nBLIND Bet365 1X2 at kick-off on the same matches: ` + [0, 1, 2].map(s => { const L = blind.filter(x => x.side === s); return `${SIDES[s]} ${P1(L.reduce((a, x) => a + x.r, 0) / L.length)}`; }).join(' · '));
  if (unmatched.length) console.log(`unmatched picks (sample): ${unmatched.slice(0, 8).join(' | ')}`);
}

(async () => {
  if (!args.includes('--no-fetch')) {
    const [si, sn] = opt('--shard', '0/1').split('/').map(Number);
    for (const d of days().filter((d, i) => i % sn === si)) await fetchDay(d);
  }
  if (!args.includes('--fetch-only')) analyse();
})();
