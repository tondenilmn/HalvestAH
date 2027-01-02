'use strict';
/**
 * Do Bet365-vs-Pinnacle pre-match gaps pay, and how long do they last? Reads
 * the PINNGAP shadow recorder (telegram/data/pinngap/*.jsonl, written by
 * notify.js's runPriceGapScan via pinngap.js). Nothing was ever alerted.
 *
 *   node pinngap_report.js [--dir data/pinngap]
 *   GET <bot>/pinngap/report
 *
 * 1. FIRST SIGHTING — the first time each fixture side reached the edge, bet 1
 *    unit at Bet365's price then (what an alert would have sent): ROI from the
 *    confirmed FT score, and closing-line value (price vs Pinnacle's fair in
 *    the last 30 min, same line). Also by market, time to kick-off and
 *    Pinnacle copy age.
 * 2. LIFETIME — how long gaps stayed ≥ the floor, and who closed them
 *    (Bet365's price came down vs Pinnacle's fair moved up).
 * Backtest to compare (13 months, opening/closing only): opening ≥ 3% → +3.5%
 * (12/13 months), closing ≥ 5% → +5.1%, AH ≥ 5% → +7.1%.
 */
const fs = require('fs');
const path = require('path');
const { payout } = require('./livegap_report');
const blind = require('./blind');

const pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const units = x => `${x >= 0 ? '+' : ''}${x.toFixed(2)}u`;
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

function load(dir) {
  if (!fs.existsSync(dir)) return null;
  const rows = [], fin = new Map(), noRes = new Set();
  let scans = 0, first = null, last = null, paired = 0, fresh = 0;
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort()) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.hb) { scans++; first = first ?? o.hb.t; last = o.hb.t; paired += o.hb.paired || 0; if (o.hb.fresh) fresh++; }
      else if (o.res !== undefined) fin.set(o.id, o.et ? o.reg : o.res);
      else if (o.nores) noRes.add(o.id);
      else if (o.ev) rows.push(o);
    }
  }
  return { rows: rows.sort((a, b) => a.t - b.t), fin, noRes, scans, first, last, paired, fresh };
}

function buildReport(dir, opts = {}) {
  const tz = opts.tz || 'Europe/Rome';
  const d = load(dir);
  const title = opts.title || 'PINNGAP';
  const book = opts.book || 'Bet365';
  if (!d || !d.scans) return `No ${title} data yet (${dir}).`;
  const { rows, fin, noRes } = d;
  const when = t => new Date(t).toLocaleString('it-IT', { timeZone: tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  const opens = rows.filter(o => o.ev === 'open');
  const cl = new Map(rows.filter(o => o.ev === 'cl').map(o => [`${o.id}|${o.k}`, o]));
  const out = [`${title} report ${opts.alerts ? '(alerts ON — the recorder rows below include every gap, alerted or not)' : '(shadow — no alerts sent)'} · ${d.scans} scans from ${when(d.first)} to ${when(d.last)} · Pinnacle fresh on ${Math.round(d.fresh / d.scans * 100)}% of scans · ${opens.length} gaps opened on ${new Set(opens.map(o => o.id)).size} fixtures · ${[...new Set(opens.map(o => o.id))].filter(i => fin.has(i)).length} fixtures with a confirmed FT score`];

  const line = (label, list) => {
    let n = 0, pl = 0, nc = 0, clv = 0; const settled = [];
    for (const o of list) {
      const f = fin.get(o.id), r = f != null ? payout(o, f, o.p) : null;
      if (r != null) { n++; pl += r - 1; settled.push({ ...o, ret: r }); }
      const c = cl.get(`${o.id}|${o.k}`); if (c && c.f > 1) { nc++; clv += o.p / c.f - 1; }
    }
    out.push(`  ${label.padEnd(30)} ${String(list.length).padStart(5)} bets · settled ${String(n).padStart(5)}${n ? ` · ${units(pl).padStart(8)} · ROI ${pct(pl / n).padStart(7)}${opts.noBlind ? '' : blind.fmtVs(blind.vsBlind(blind.prematchTable(), settled), n)}` : ''}${nc ? ` · CLV ${pct(clv / nc)} (${nc})` : ''}`);
  };
  // Alerts actually sent (OPENWATCH's Telegram alert): settled at the price shown and at the minimum odds.
  const sent = rows.filter(o => o.ev === 'alert'), blk = rows.filter(o => o.ev === 'blk7'), blkD = rows.filter(o => o.ev === 'blkD'), blk365 = rows.filter(o => o.ev === 'blk365');
  if (sent.length || blk.length || blkD.length || blk365.length) {
    const tally = (L, key) => { let n = 0, pl = 0; for (const o of L) { const f = fin.get(o.id), r = f != null ? payout(o, f, key === 'mo' ? o.mo : o.p) : null; if (r != null) { n++; pl += r - 1; } } return { n, pl }; };
    const a = tally(sent, 'p'), m = tally(sent, 'mo'), b = tally(blk, 'p');
    out.push('', `ALERTS SENT — ${sent.length} sides alerted on Telegram · settled ${a.n}${a.n ? ` · at the price shown ${units(a.pl)} → ROI ${pct(a.pl / a.n)} · at the minimum odds ${units(m.pl)} → ROI ${pct(m.pl / m.n)}` : ''}`);
    for (const mk of ['AH', 'OU']) { const L = sent.filter(o => o.mk === mk), t = tally(L, 'p'); if (L.length) out.push(`  ${mk}  ${L.length} sides · settled ${t.n}${t.n ? ` · ${units(t.pl)} · ROI ${pct(t.pl / t.n)}` : ''}`); }
    if (blk.length) out.push(`  blocked by the 7msport check: ${blk.length} sides · settled ${b.n}${b.n ? ` · if sent at our price ${units(b.pl)} → ROI ${pct(b.pl / b.n)}` : ''}`);
    for (const [k, lab] of [['ok', 'bet365.it at our price or better'], ['adj', "sent at bet365.it's lower price"], ['nf', 'not found on Diretta']]) { const L = sent.filter(o => o.vD === k), t = tally(L, 'p'); if (L.length) out.push(`  ${lab}: ${L.length} sides · settled ${t.n}${t.n ? ` · ${units(t.pl)} · ROI ${pct(t.pl / t.n)}` : ''}`); }
    for (const [k, lab] of [['lower', 'bet365.it below the minimum'], ['line', 'bet365.it lacks the line'], ['off', 'match not on bet365.it']]) { const L = blkD.filter(o => o.vD === k), t = tally(L, 'p'); if (L.length) out.push(`  blocked — ${lab}: ${L.length} sides · settled ${t.n}${t.n ? ` · if sent at our price ${units(t.pl)} → ROI ${pct(t.pl / t.n)}` : ''}`); }
    for (const [k, lab] of [['ok', '365Scores agrees with 7msport'], ['nf', 'not on 365Scores']]) { const L = sent.filter(o => o.v365 === k), t = tally(L, 'p'); if (L.length) out.push(`  ${lab}: ${L.length} sides · settled ${t.n}${t.n ? ` · ${units(t.pl)} · ROI ${pct(t.pl / t.n)}` : ''}`); }
    if (blk365.length) { const t = tally(blk365, 'p'); out.push(`  blocked — 7msport behind Bet365 (365Scores): ${blk365.length} sides · settled ${t.n}${t.n ? ` · if sent at our price ${units(t.pl)} → ROI ${pct(t.pl / t.n)}` : ''}`); }
  }

  out.push('', `FIRST SIGHTING — 1 unit at ${book}'s price when the gap first reached the edge:`);
  for (const X of opts.edges || [3, 5, 8]) {
    const L = opens.filter(o => o.e >= X);
    out.push(` Edge ≥ ${X}%:`);
    line('all', L);
    for (const mk of ['AH', 'OU', '1X2']) if (L.some(o => o.mk === mk)) line(`  ${mk}`, L.filter(o => o.mk === mk));
    for (const [lab, lo, hi] of [['  ≤ 1 h before KO', 0, 60], ['  1–6 h', 60, 360], ['  6–24 h', 360, 1440], ['  > 24 h', 1440, 1e9]]) line(lab, L.filter(o => o.kmin > lo && o.kmin <= hi));
    line('  Pinnacle copy ≤ 2 min old', L.filter(o => o.pa != null && o.pa <= 120));
    // OPENWATCH rows also carry op (Bet365 still on its opening line + price) and hs (Sbobet listed).
    if (L.some(o => o.op != null)) {
      line('  Bet365 still at its opening', L.filter(o => o.op === 1));
      line('  Bet365 already moved', L.filter(o => o.op === 0));
      line('  Sbobet listed', L.filter(o => o.hs === 1));
      line('  no Sbobet', L.filter(o => o.hs === 0));
      if (L.length && L.every(o => o.mk === '1X2')) { // OPENWATCH's Bet365 1X2 leg
        for (const sd of ['home', 'draw', 'away']) line(`  ${sd}`, L.filter(o => o.side === sd));
        for (const [lab, lo, hi] of [['  price < 2', 0, 2], ['  2–3', 2, 3], ['  3–5', 3, 5], ['  ≥ 5', 5, 1e9]]) line(lab, L.filter(o => o.p >= lo && o.p < hi));
      }
    } else if (L.some(o => o.hs != null)) {
      // OPENWATCH's Betfair leg: hs only, plus the side.
      for (const sd of ['home', 'draw', 'away']) line(`  ${sd}`, L.filter(o => o.side === sd));
      line('  Sbobet listed', L.filter(o => o.hs === 1));
      line('  no Sbobet', L.filter(o => o.hs === 0));
    }
  }

  // Lifetime
  const closed = rows.filter(o => o.ev === 'closed');
  if (opens.length) {
    const mins = closed.map(o => o.mins);
    const byB = closed.filter(o => o.byB365 > o.byPin).length, byP = closed.filter(o => o.byPin >= o.byB365).length;
    const openKeys = new Set(opens.map(o => `${o.id}|${o.k}`)), closedKeys = new Set(closed.map(o => `${o.id}|${o.k}`));
    const stillAtClose = [...cl.values()].filter(o => openKeys.has(`${o.id}|${o.k}`) && o.e >= 3).length;
    out.push('', ...[`LIFETIME — ${opens.length} gaps ≥ 3% opened · ${closed.length} closed (< 1%) · ${[...openKeys].filter(k => !closedKeys.has(k)).length} never seen to close (line changed, kick-off, or still open)`,
      closed.length ? `  minutes open until closed: median ${median(mins)} · 25% closed within ${[...mins].sort((a, b) => a - b)[Math.floor(mins.length / 4)]} min · 75% within ${[...mins].sort((a, b) => a - b)[Math.floor(mins.length * 3 / 4)]} min` : '  none closed yet',
      closed.length ? `  closed mostly by ${book}'s price coming down: ${byB} (${Math.round(byB / closed.length * 100)}%) · by Pinnacle's fair moving up: ${byP} (${Math.round(byP / closed.length * 100)}%)` : '',
      `  still ≥ 3% in the closing snapshot: ${stillAtClose}`].filter(Boolean));
  }
  out.push('', ...(opts.noBlind ? [] : ['Vs blind = ROI minus what betting every side blind at Bet365\'s closing price returned at the same market and price band (blind_baseline.json).']), 'Judge on CLV first (it needs no results) and on ROI only after a few hundred settled bets.');
  return out.join('\n');
}

module.exports = { buildReport };

if (require.main === module) {
  const arg = (n, dflt) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : dflt; };
  console.log(buildReport(path.resolve(__dirname, arg('--dir', 'data/pinngap'))));
}
