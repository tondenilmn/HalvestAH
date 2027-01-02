'use strict';
// 365Scores Bet365 cross-check — added 2027-01-02, user request.
//
// Problem: our price feed (7msport) usually carries Bet365's current price, but on
// roughly 1 match in 10 it misses a Bet365 move (checked 2027-01-02: 7msport's
// Bet365 1X2 vs 365Scores' Bet365 1X2 on 63 matches — within 1% on 53, > 5% apart
// on 6, e.g. Bamber Bridge v Warrington 4.75/4.2/1.48 on 7msport vs 4.1/4/1.6).
// A missed move looks exactly like a gap against Pinnacle / Sbobet, so those
// matches make up a large share of the alerts the user then finds "lower".
//
// 365Scores' public web API lists Bet365's 1X2 (bookmaker 14) for most matches of
// a day, small leagues included (~300 a day), in one request per date:
//   webws.365scores.com/web/games/?…&userCountryId=1&sports=1&startDate=D&endDate=D&showOdds=true
// It has no Asian handicap and only the 2.5 goal line, so it is used as a test of
// whether 7msport is up to date on that match: 7msport's Bet365 1X2 vs 365Scores'
// Bet365 1X2 — apart by more than `tol` (log ratio, any side) → 'stale'.
//
// Verdicts: ok (they agree) · stale (they differ → block) · nf (not on 365Scores /
// no Bet365 1X2 there) · nx (no 1X2 on our feed) · err (365Scores unreachable).
// Only nf / nx / err / ok let an alert through. Unofficial API: any failure → 'err'.

const { dice } = require('./livegap');
const { kindOf } = require('./pinngap');

const BASE = process.env.S365_URL || 'https://webws.365scores.com/web/games/';
const BOOK = 14; // Bet365
const LIST_MS = 3 * 60000;

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]+/g, ' ').replace(/\b(fc|f c|cf|sc|ac|afc|cd|ud|sd|fk|sk|club|calcio|de|the)\b/g, ' ').replace(/\s+/g, ' ').trim();

const state = { days: new Map(), checks: {}, err: null };

async function fetchDay(ymd) {
  const [y, m, d] = ymd.split('-');
  const url = `${BASE}?appTypeId=5&langId=1&timezoneName=UTC&userCountryId=1&sports=1&startDate=${d}/${m}/${y}&endDate=${d}/${m}/${y}&showOdds=true`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return parseGames(await r.json());
}

// → [{ h, a, lg, ko, p: [home, draw, away] }] for games with Bet365's 1X2.
function parseGames(j) {
  const out = [];
  for (const x of j?.games || []) {
    const o = x.odds;
    if (!o || o.bookmakerId !== BOOK || o.lineTypeId !== 1) continue;
    const p = (o.options || []).map(z => +z?.rate?.decimal);
    if (p.length !== 3 || p.some(v => !(v > 1))) continue;
    const lg = x.competitionDisplayName || '';
    out.push({ h: x.homeCompetitor?.name, a: x.awayCompetitor?.name, lg, ko: Date.parse(x.startTime), p, kind: [kindOf(x.homeCompetitor?.name, lg), kindOf(x.awayCompetitor?.name, lg)] });
  }
  return out;
}

async function gamesFor(koMs, now = Date.now()) {
  const ymd = new Date(koMs).toISOString().slice(0, 10);
  const c = state.days.get(ymd);
  if (c && now - c.at < LIST_MS) return c.games;
  const games = await fetchDay(ymd);
  state.days.set(ymd, { at: now, games });
  for (const [k, v] of state.days) if (now - v.at > 60 * 60000) state.days.delete(k);
  return games;
}

// Matching (widened 2027-01-02 after a check of 25 not-found matches): 365Scores' kick-off can be an
// hour off 7msport's (Olympique Khouribga v USM Oujda 13:30 vs 14:30) — accepted up to ±3 h when
// both names match closely; and it names youth / B sides without the age ("Juventus Next Gen" for
// 7msport's "Juventus(U23)") — an age / reserve mismatch is accepted when 365Scores' name marks a
// second team and the opponent matches. Women vs men must always match.
const SECOND = /\b(next gen|u-?2[0-3]|u-?1[5-9]|ii|b|primavera|reserves?|youth|academy|futures?|atletic)\b/;
function findGame(games, home, away, koMs, league = '') {
  const h = norm(home), a = norm(away), kh = kindOf(home, league), ka = kindOf(away, league);
  let best = null;
  for (const g of games || []) {
    const dt = Math.abs(g.ko - koMs);
    if (dt > 3 * 3600000) continue;
    const sh = dice(h, norm(g.h)), sa = dice(a, norm(g.a));
    if (Math.min(sh, sa) < 0.4) continue;
    let s = (sh + sa) / 2, need = 0.6;
    if (dt > 45 * 60000) { if (Math.min(sh, sa) < 0.7) continue; need = 0.85; }
    const kindOk = (k7, k3, name3, other) => {
      if (k7 === k3) return true;
      const [w7] = k7.split('|'), [w3] = k3.split('|');
      if (w7 !== w3) return false;                       // women vs men: never
      return other >= 0.85 && SECOND.test(String(name3).toLowerCase());
    };
    if (!kindOk(kh, g.kind[0], g.h, sa) || !kindOk(ka, g.kind[1], g.a, sh)) continue;
    if (s < need) continue;
    if (!best || s > best.s) best = { g, s };
  }
  return best ? best.g : null;
}

// Largest |ln(ours / 365Scores')| over the three sides.
const diff = (x2, p) => Math.max(...['home', 'draw', 'away'].map((k, i) => Math.abs(Math.log(+x2[`${k}_c`] / p[i]))));

function verdict(x2, game, tol = 0.03) {
  if (!x2 || !(+x2.home_c > 1 && +x2.draw_c > 1 && +x2.away_c > 1)) return { st: 'nx' };
  if (!game) return { st: 'nf' };
  const d = diff(x2, game.p);
  return { st: d > tol ? 'stale' : 'ok', d: +d.toFixed(4), p365: game.p };
}

async function checkMatch(match, o = {}) {
  if (!match.x2_odds) return { st: 'nx' };
  const koMs = Date.parse(match.kickoff_time || '');
  if (!isFinite(koMs)) return { st: 'nf' };
  try {
    const g = findGame(await gamesFor(koMs), match.home_team, match.away_team, koMs, match.league);
    state.err = null;
    return verdict(match.x2_odds, g, o.tol);
  } catch (e) { state.err = e.message; return { st: 'err', why: e.message }; }
}

const count = st => { state.checks[st] = (state.checks[st] || 0) + 1; };
const statusLine = () => `365Scores check: ${Object.entries(state.checks).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no checks yet'}${state.err ? ` · error ${state.err}` : ''}`;

module.exports = { checkMatch, verdict, findGame, parseGames, diff, count, statusLine, norm, _state: state };
