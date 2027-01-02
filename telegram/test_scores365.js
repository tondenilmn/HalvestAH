'use strict';
// Unit tests for scores365.js (no network unless --live).
const assert = require('assert');
const S = require('./scores365');

const j = { games: [
  { homeCompetitor: { name: 'Bamber Bridge' }, awayCompetitor: { name: 'Warrington Rylands' }, competitionDisplayName: 'Northern Premier League', startTime: '2027-01-03T15:00:00+00:00',
    odds: { bookmakerId: 14, lineTypeId: 1, options: [{ rate: { decimal: 4.1 } }, { rate: { decimal: 4 } }, { rate: { decimal: 1.6 } }] } },
  { homeCompetitor: { name: 'Arsenal Women' }, awayCompetitor: { name: 'Chelsea Women' }, competitionDisplayName: 'WSL', startTime: '2027-01-03T15:00:00+00:00',
    odds: { bookmakerId: 14, lineTypeId: 1, options: [{ rate: { decimal: 2 } }, { rate: { decimal: 3.5 } }, { rate: { decimal: 3.4 } }] } },
  { homeCompetitor: { name: 'X' }, awayCompetitor: { name: 'Y' }, startTime: '2027-01-03T15:00:00+00:00', odds: { bookmakerId: 16, lineTypeId: 1, options: [] } },
] };
const g = S.parseGames(j);
assert.strictEqual(g.length, 2);
const ko = Date.parse('2027-01-03T15:00:00Z');
const hit = S.findGame(g, 'Bamber Bridge FC', 'Warrington Rylands', ko, 'Northern Premier League');
assert(hit && hit.p[2] === 1.6);
assert.strictEqual(S.findGame(g, 'Bamber Bridge', 'Warrington Rylands', ko + 3 * 3600e3, ''), null, 'kick-off too far');
assert.strictEqual(S.findGame(g, 'Arsenal', 'Chelsea', ko, 'Premier League'), null, "men's match must not pair with women's");

const stale = S.verdict({ home_c: 4.75, draw_c: 4.2, away_c: 1.48 }, hit);
assert.strictEqual(stale.st, 'stale'); assert(stale.d > 0.07);
assert.strictEqual(S.verdict({ home_c: 4.1, draw_c: 4, away_c: 1.61 }, hit).st, 'ok');
assert.strictEqual(S.verdict({ home_c: 4.1, draw_c: 4, away_c: 1.6 }, null).st, 'nf');
assert.strictEqual(S.verdict(null, hit).st, 'nx');

if (process.argv.includes('--live')) {
  (async () => {
    const F = require('./sevenm_feed');
    const res = await F.scan(0, 24 * 60, Date.now(), { maxReq: 150 });
    const ms = (res.matches || res).filter(m => m && m.x2_odds);
    const c = {};
    for (const m of ms) { const v = await S.checkMatch(m); c[v.st] = (c[v.st] || 0) + 1; if (v.st === 'stale') console.log('  stale', m.league, '|', m.home_team, 'v', m.away_team, JSON.stringify([m.x2_odds.home_c, m.x2_odds.draw_c, m.x2_odds.away_c]), 'vs', v.p365.join('/')); }
    console.log('live:', ms.length, 'matches', JSON.stringify(c));
  })();
} else console.log('scores365: all tests passed');
