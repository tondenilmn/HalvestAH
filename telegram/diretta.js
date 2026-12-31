'use strict';
// bet365.it price check from Diretta.it (Flashscore Italy) — added 2026-12-31,
// user request: alerts arrived with Bet365's price already below the minimum,
// and 7msport (our feed) copies international Bet365, not bet365.it.
//
// Diretta.it's odds comparison for Italy lists bet365.it (bookmaker 419) as its
// main book, with the full Asian handicap and goal-line ladders (current +
// opening). Two requests, both what the site's own pages make:
//   - match list per day: <host>/2/x/feed/f_1_<day>_3_en_1 (header x-fsign =
//     the site's public feed key) → event ids, English names, kick-off, the two
//     event-participant ids (JA home / JB away) the odds use;
//   - odds per match: global.ds.lsapp.eu/odds/pq_graphql?_hash=oce&eventId=…&
//     projectId=400&geoIpCode=IT → every book's markets for Italy (the country
//     is a parameter, so it works from Railway's Netherlands server too).
// bet365.it lists nothing at all (no 1X2 either) for matches outside Italy's
// approved-events list — most small leagues (checked 2026-12-31: 17 of 60
// sampled leagues listed, the bigger ones). Those alerts can't be bet in Italy:
// verdict 'off'.
//
// Unofficial: the key, query name or format can change without notice — every
// failure is 'err' / 'nf' and the alert then goes out as before.

const { dice } = require('./livegap');
const { kindOf } = require('./pinngap');

const FSIGN = process.env.DIRETTA_FSIGN || 'SW9D1eZo';
const FEED = process.env.DIRETTA_FEED_URL || 'https://2.flashscore.ninja/2/x/feed';
const ODDS = process.env.DIRETTA_ODDS_URL || 'https://global.ds.lsapp.eu/odds/pq_graphql';
const BOOK = 419; // bet365.it
const DAYS = [-1, 0, 1, 2, 3, 4, 5, 6, 7];
const INDEX_MS = 30 * 60000;
const UA = 'Mozilla/5.0';

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(fc|cf|sc|ac|afc|cd|ud|sd|fk|sk|club|de|the)\b/g, ' ').replace(/\s+/g, ' ').trim();

async function get(url, headers = {}, ms = 12000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.diretta.it/', ...headers }, signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally { clearTimeout(t); }
}

// Flashscore feed: records separated by '~', fields 'KEY÷value' separated by '¬'.
function parseFeed(txt) {
  const out = [];
  let league = '';
  for (const rec of String(txt || '').split('~')) {
    const f = {};
    for (const kv of rec.split('¬')) { const i = kv.indexOf('÷'); if (i > 0) f[kv.slice(0, i)] = kv.slice(i + 1); }
    if (f.ZA) { league = f.ZA; continue; }
    if (!f.AA || !f.AE || !f.AF) continue;
    out.push({ id: f.AA, ko: f.AD ? +f.AD * 1000 : null, home: f.AE, away: f.AF, league, ja: f.JA || null, jb: f.JB || null,
      h: norm(f.AE), a: norm(f.AF), kind: [kindOf(f.AE, league), kindOf(f.AF, league)] });
  }
  return out;
}

const state = { idx: [], at: 0, building: null, err: null, checks: {} };

async function refreshIndex(now = Date.now(), force = false) {
  if (!force && state.idx.length && now - state.at < INDEX_MS) return state.idx;
  if (state.building) return state.building;
  state.building = (async () => {
    const seen = new Map();
    let ok = 0, lastErr = null;
    for (const d of DAYS) {
      try {
        for (const e of parseFeed(await get(`${FEED}/f_1_${d}_3_en_1`, { 'x-fsign': FSIGN }))) seen.set(e.id, e);
        ok++;
      } catch (err) { lastErr = err.message; }
    }
    if (ok) { state.idx = [...seen.values()]; state.at = now; state.err = ok < DAYS.length ? lastErr : null; }
    else state.err = lastErr || 'no data';
    return state.idx;
  })();
  try { return await state.building; } finally { state.building = null; }
}

// Best Diretta entry for a fixture: kick-off within 45 min, same kind of side, Dice names.
function findMatch(idx, home, away, koMs, league = '') {
  const h = norm(home), a = norm(away), kh = kindOf(home, league), ka = kindOf(away, league);
  let best = null;
  for (const e of idx || []) {
    if (koMs != null && e.ko != null && Math.abs(e.ko - koMs) > 45 * 60000) continue;
    if (e.kind[0] !== kh || e.kind[1] !== ka) continue;
    const sh = dice(h, e.h), sa = dice(a, e.a);
    if (Math.min(sh, sa) < 0.4) continue;
    const s = (sh + sa) / 2;
    if (!best || s > best.s) best = { e, s };
  }
  return best && best.s >= 0.65 ? best.e : null;
}

/**
 * bet365.it's full-time AH / O-U / 1X2 for one event from the odds query.
 * → { listed: bool (bet365.it has any market), others: n other books,
 *     AH: Map(homeLine → { home, away, homeOpen, awayOpen }), OU: Map(total → { over, under, … }) }
 */
function parseOdds(json, ev) {
  const d = json?.data?.findOddsByEventId;
  if (!d || !Array.isArray(d.odds)) return null;
  const books = new Set(d.odds.filter(o => o.odds?.length).map(o => o.bookmakerId));
  const mine = d.odds.filter(o => o.bookmakerId === BOOK && o.bettingScope === 'FULL_TIME');
  const out = { listed: mine.some(o => o.odds?.length), others: [...books].filter(b => b !== BOOK).length, AH: new Map(), OU: new Map() };
  const num = x => (x == null || x === '' ? null : +x);
  for (const o of mine) {
    for (const i of o.odds || []) {
      if (i.active === false) continue;
      const hc = num(i.handicap?.value), v = num(i.value);
      if (hc == null || !(v > 1)) continue;
      if (o.bettingType === 'OVER_UNDER') {
        const s = i.selection === 'OVER' ? 'over' : i.selection === 'UNDER' ? 'under' : null;
        if (!s) continue;
        const e = out.OU.get(hc) || {}; e[s] = v; e[s + 'Open'] = num(i.opening); out.OU.set(hc, e);
      } else if (o.bettingType === 'ASIAN_HANDICAP') {
        // Each item carries its own team's handicap; key the market by the home handicap.
        const isHome = i.eventParticipantId === ev.ja, isAway = i.eventParticipantId === ev.jb;
        if (!isHome && !isAway) continue;
        const line = isHome ? hc : -hc + 0; // + 0 turns -0 into 0
        const e = out.AH.get(line) || {}; e[isHome ? 'home' : 'away'] = v; e[(isHome ? 'home' : 'away') + 'Open'] = num(i.opening); out.AH.set(line, e);
      }
    }
  }
  return out;
}

async function fetchOdds(ev) {
  const url = `${ODDS}?_hash=oce&eventId=${encodeURIComponent(ev.id)}&projectId=400&geoIpCode=IT&geoIpSubdivisionCode=IT`;
  return parseOdds(JSON.parse(await get(url, {}, 10000)), ev);
}

/**
 * Verdict for one alert row (pricegap.js shape: market 'AH' | 'OU', side,
 * line = home handicap / total, price). minOdds = the alert's minimum.
 * → { st: 'ok' | 'adj' | 'lower' | 'line' | 'off' | 'nf', pD, lines }
 *   ok    bet365.it ≥ our price − tol (sent at bet365.it's price)
 *   adj   lower, still ≥ the minimum (sent at bet365.it's price)
 *   lower below the minimum           (blocked)
 *   line  bet365.it doesn't quote that line (blocked) — `lines` = what it quotes
 *   off   bet365.it lists nothing for the match while other books do (blocked if DIRETTA_BLOCK_OFF)
 *   nf    no odds data
 */
function verdict(r, odds, minOdds, tol = 0.02) {
  if (!odds) return { st: 'nf' };
  if (!odds.listed) return { st: odds.others ? 'off' : 'nf' };
  const tbl = odds[r.market];
  if (!tbl) return { st: 'nf' };
  if (!tbl.size) return { st: 'line', lines: [] };
  const e = [...tbl].find(([l]) => Math.abs(l - r.line) < 1e-6)?.[1];
  const pD = e?.[r.side];
  if (!(pD > 1)) return { st: 'line', lines: [...tbl.keys()].sort((x, y) => x - y) };
  if (pD >= r.price - tol) return { st: 'ok', pD };
  if (pD >= minOdds) return { st: 'adj', pD };
  return { st: 'lower', pD };
}

async function checkGap(match, r, minOdds, o = {}) {
  if (r.market !== 'AH' && r.market !== 'OU') return { st: 'nf' };
  try {
    const idx = await refreshIndex();
    const ev = findMatch(idx, match.home_team, match.away_team, match.kickoff_time ? Date.parse(match.kickoff_time) : null, match.league);
    if (!ev) return { st: 'nf' };
    return { ...verdict(r, await fetchOdds(ev), minOdds, o.tol), idD: ev.id };
  } catch (err) { return { st: 'err', why: err.message }; }
}

const count = st => { state.checks[st] = (state.checks[st] || 0) + 1; };
const statusLine = () => `bet365.it check (Diretta): index ${state.idx.length} matches${state.at ? ` (${Math.round((Date.now() - state.at) / 60000)} min old)` : ''}${state.err ? ` · error ${state.err}` : ''} · ${Object.entries(state.checks).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no checks yet'}`;

module.exports = { checkGap, verdict, parseFeed, parseOdds, findMatch, fetchOdds, refreshIndex, count, statusLine, norm, BOOK, _state: state };
