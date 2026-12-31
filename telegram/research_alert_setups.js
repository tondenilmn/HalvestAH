'use strict';
/**
 * Which PRICEGAP / OPENWATCH alerts were actually bettable and profitable
 * (research, added 2026-12-31, user question: "the price has often already
 * moved below the minimum when the alert arrives — is there a setup, maybe per
 * league or tier, that pays?").
 *
 * Input: the bot's own logs (download from GET <bot>/data/pricegap_bets/ and
 * /data/openwatch/, gunzip):
 *   node research_alert_setups.js --pg <dir> --ow <dir> [--split 2026-11-15]
 *
 * Per alert: settled at the price shown, and "as you can bet it": the price a
 * moment later (PRICEGAP: the next scan's `nx` row, ~1 min near KO / ~15 min
 * far; OPENWATCH: the latest logged price 2 min after the alert) — bet at that
 * price only when it is still ≥ the minimum odds, else skipped. Grouped by
 * strategy, tier, market, side, time to KO, edge, price band, league; then a
 * walk-forward check: segments chosen on alerts before --split, tested after.
 */
const fs = require('fs');
const path = require('path');
const { payout } = require('./livegap_report');
const { classifyLeague } = require('./engine');

const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const PG = arg('--pg'), OW = arg('--ow'), SPLIT = Date.parse(arg('--split', '2026-11-15'));
const LAG_MS = +arg('--lag', 2) * 60000;

function readDir(dir, fn) {
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort())
    for (const l of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) { if (!l.trim()) continue; let o; try { o = JSON.parse(l); } catch { continue; } fn(o); }
}

function load() {
  const out = [], fin = new Map();
  const res = o => { if (o.res !== undefined) fin.set(o.id, o.et ? o.reg : o.res); };
  if (PG) {
    const al = [], nx = new Map();
    readDir(PG, o => { res(o); if (o.ev === 'alert') al.push(o); else if (o.ev === 'nx') nx.set(o.pk, o); });
    for (const a of al) { const n = nx.get(a.pk); out.push({ ...a, strat: 'PRICEGAP', later: n ? (n.p ?? null) : undefined, laterKnown: !!n }); }
  }
  if (OW) {
    const al = [], hist = new Map();
    readDir(OW, o => {
      res(o);
      if (o.ev === 'alert') al.push(o);
      else if (['open', 'tick', 'closed', 'cl'].includes(o.ev)) { const k = `${o.id}|${o.k}`; if (!hist.has(k)) hist.set(k, []); hist.get(k).push([o.t, o.p, o.line]); }
    });
    for (const a of al) {
      const h = (hist.get(`${a.id}|${a.k}`) || []).filter(x => x[0] <= a.t + LAG_MS).sort((x, y) => x[0] - y[0]);
      const last = h.at(-1);
      // a later row on another line (k is per line, so this is the same line) — price at alert + lag
      out.push({ ...a, strat: 'OPENWATCH', later: last && last[0] > a.t ? last[1] : a.p, laterKnown: true });
    }
  }
  for (const a of out) {
    a.fin = fin.get(a.id);
    a.tier = classifyLeague(a.lg || '');
    a.retShown = a.fin != null ? payout(a, a.fin, a.p) : null;
    const ok = a.later != null && a.later >= a.mo - 1e-9;
    a.held = a.laterKnown ? ok : null;
    a.retReal = a.fin != null && a.held != null ? (ok ? payout(a, a.fin, a.later) : 'skip') : null;
  }
  return out.filter(a => a.retShown != null);
}

const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const band = (v, cuts, labels) => { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels.at(-1); };
const DIMS = {
  strategy: a => a.strat,
  tier: a => a.tier,
  market: a => a.mk,
  side: a => a.mk === 'OU' ? a.side : a.line < -0.01 ? 'AH fav' : a.line > 0.01 ? 'AH dog' : 'AH level',
  'time to KO': a => band(a.kmin, [60, 360, 1440, 4320], ['< 1 h', '1-6 h', '6-24 h', '1-3 days', '3+ days']),
  edge: a => band(a.e, [6, 8, 10], ['5-6%', '6-8%', '8-10%', '10%+']),
  price: a => band(a.p, [1.8, 2.0, 2.2], ['< 1.80', '1.80-2.00', '2.00-2.20', '2.20+']),
  'reference': a => a.strat === 'OPENWATCH' ? 'predicted close' : a.ref === 'pin' ? 'Pinnacle' : 'Sbobet',
  '7msport check': a => a.v7 || 'none',
};

function stats(L) {
  const n = L.length, shown = L.reduce((t, a) => t + a.retShown - 1, 0) / n;
  const K = L.filter(a => a.held != null), held = K.filter(a => a.held).length / (K.length || 1);
  const B = L.filter(a => typeof a.retReal === 'number'), real = B.length ? B.reduce((t, a) => t + a.retReal - 1, 0) / B.length : NaN;
  const se = B.length > 1 ? Math.sqrt(B.reduce((t, a) => t + (a.retReal - 1 - real) ** 2, 0) / B.length / B.length) : NaN;
  return { n, shown, held, nb: B.length, real, se };
}
const fmt = (label, s) => `  ${label.padEnd(34)} ${String(s.n).padStart(5)} · at price shown ${pct(s.shown).padStart(7)} · still ≥ min after ~${LAG_MS / 60000} min ${(s.held * 100).toFixed(0).padStart(3)}% · as bettable ${String(s.nb).padStart(5)} bets ${isNaN(s.real) ? '' : `${pct(s.real).padStart(7)} ± ${(s.se * 100).toFixed(1)}`}`;

function main() {
  const A = load();
  console.log(`ALERT SETUPS — ${A.length} settled alerts (${A.filter(a => a.strat === 'PRICEGAP').length} PRICEGAP, ${A.filter(a => a.strat === 'OPENWATCH').length} OPENWATCH), ${new Date(Math.min(...A.map(a => a.t))).toISOString().slice(0, 10)} … ${new Date(Math.max(...A.map(a => a.t))).toISOString().slice(0, 10)}`);
  console.log(`"as bettable" = bet only if the price ~${LAG_MS / 60000} min later (PRICEGAP: next scan) is still ≥ the alert's minimum odds, at that later price.\n`);
  console.log(fmt('ALL', stats(A)));
  for (const [name, f] of Object.entries(DIMS)) {
    console.log(`\nBY ${name.toUpperCase()}`);
    const g = new Map(); for (const a of A) { const k = f(a); if (!g.has(k)) g.set(k, []); g.get(k).push(a); }
    for (const [k, L] of [...g].sort((x, y) => y[1].length - x[1].length)) console.log(fmt(String(k), stats(L)));
  }
  // tier × market × time
  console.log('\nTIER × MARKET × TIME TO KO (≥ 40 alerts)');
  const g3 = new Map(); for (const a of A) { const k = `${a.tier} ${a.mk} ${DIMS['time to KO'](a)}`; if (!g3.has(k)) g3.set(k, []); g3.get(k).push(a); }
  for (const [k, L] of [...g3].filter(x => x[1].length >= 40).sort((x, y) => stats(y[1]).real - stats(x[1]).real)) console.log(fmt(k, stats(L)));
  // leagues
  console.log('\nLEAGUES (≥ 40 alerts), by bettable ROI');
  const gl = new Map(); for (const a of A) { if (!gl.has(a.lg)) gl.set(a.lg, []); gl.get(a.lg).push(a); }
  const LG = [...gl].filter(x => x[1].length >= 40).map(([k, L]) => [k, stats(L)]).sort((x, y) => y[1].real - x[1].real);
  for (const [k, s] of LG) console.log(fmt(k.slice(0, 34), s));

  // walk-forward: choose on early alerts, test later
  const tr = A.filter(a => a.t < SPLIT), te = A.filter(a => a.t >= SPLIT);
  console.log(`\nWALK-FORWARD — choose on ${tr.length} alerts before ${new Date(SPLIT).toISOString().slice(0, 10)}, test on ${te.length} after`);
  console.log(fmt('test, everything', stats(te)));
  for (const [name, f] of [...Object.entries(DIMS), ['league', a => a.lg], ['tier×market×time', a => `${a.tier} ${a.mk} ${DIMS['time to KO'](a)}`]]) {
    const g = new Map(); for (const a of tr) { const k = f(a); if (!g.has(k)) g.set(k, []); g.get(k).push(a); }
    const keep = new Set([...g].filter(([, L]) => { const s = stats(L); return s.nb >= 30 && s.real > 0.02; }).map(([k]) => k));
    const T = te.filter(a => keep.has(f(a))), Tn = te.filter(a => !keep.has(f(a)));
    console.log(fmt(`kept by ${name} (${keep.size})`, stats(T.length ? T : [{ retShown: 1, held: null, retReal: null }])) + `   | dropped: ${Tn.length ? pct(stats(Tn).real) : '—'}`);
  }
}
main();
