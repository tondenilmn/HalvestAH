'use strict';
// Unit tests for diretta.js (bet365.it check) — no network. `node test_diretta.js`
const assert = require('assert');
const D = require('./diretta');

// Match list feed (shape checked on the live feed 2026-12-31).
const feed = 'SA÷1¬~ZA÷ITALY: Serie A¬ZEE÷x¬~AA÷beL9jok1¬AD÷1798889400¬AB÷1¬AE÷Cagliari¬JA÷CMTmTaBb¬AF÷Genoa¬JB÷pzSeRwtB¬~'
  + 'ZA÷ENGLAND: Premier League Women¬~AA÷Wxxxxxx1¬AD÷1798889400¬AE÷Arsenal¬JA÷h1¬AF÷Chelsea¬JB÷a1¬~';
const idx = D.parseFeed(feed);
assert.strictEqual(idx.length, 2);
assert.deepStrictEqual([idx[0].id, idx[0].home, idx[0].away, idx[0].ko, idx[0].ja, idx[0].jb, idx[0].league],
  ['beL9jok1', 'Cagliari', 'Genoa', 1798889400000, 'CMTmTaBb', 'pzSeRwtB', 'ITALY: Serie A']);

// Pairing: kick-off ± 45 min, names, women's side kept apart.
const ko = 1798889400000;
assert.strictEqual(D.findMatch(idx, 'Cagliari Calcio', 'Genoa CFC', ko + 10 * 60000)?.id, 'beL9jok1');
assert.strictEqual(D.findMatch(idx, 'Cagliari', 'Genoa', ko + 3 * 3600000), null);
assert.strictEqual(D.findMatch(idx, 'Arsenal', 'Chelsea', ko), null, "men's fixture must not pair with the women's");
assert.strictEqual(D.findMatch(idx, 'Arsenal (W)', 'Chelsea (W)', ko)?.id, 'Wxxxxxx1');

// Odds: each AH item carries its own team's handicap → keyed by the home handicap.
const item = (pid, hc, v, sel = null, active = true) => ({ eventParticipantId: pid, value: String(v), opening: String(v), active, handicap: hc == null ? null : { value: String(hc) }, selection: sel });
const json = { data: { findOddsByEventId: { odds: [
  { bookmakerId: 419, bettingType: 'ASIAN_HANDICAP', bettingScope: 'FULL_TIME', odds: [
    item('CMTmTaBb', 0, 1.85), item('pzSeRwtB', 0, 2.0), item('CMTmTaBb', -0.25, 2.1), item('pzSeRwtB', 0.25, 1.63), item('CMTmTaBb', 0.5, 1.43, null, false)] },
  { bookmakerId: 419, bettingType: 'OVER_UNDER', bettingScope: 'FULL_TIME', odds: [item(null, 2.25, 2.2, 'OVER'), item(null, 2.25, 1.65, 'UNDER')] },
  { bookmakerId: 419, bettingType: 'OVER_UNDER', bettingScope: 'FIRST_HALF', odds: [item(null, 0.5, 1.4, 'OVER')] },
  { bookmakerId: 16, bettingType: 'HOME_DRAW_AWAY', bettingScope: 'FULL_TIME', odds: [item('CMTmTaBb', null, 2.6)] },
] } } };
const o = D.parseOdds(json, idx[0]);
assert.ok(o.listed);
assert.deepStrictEqual(o.AH.get(0), { home: 1.85, homeOpen: 1.85, away: 2.0, awayOpen: 2.0 });
assert.deepStrictEqual(o.AH.get(-0.25), { home: 2.1, homeOpen: 2.1, away: 1.63, awayOpen: 1.63 });
assert.ok(!o.AH.has(0.5), 'inactive items skipped');
assert.strictEqual(o.OU.get(2.25).over, 2.2);
assert.ok(!o.OU.has(0.5), 'first-half lines are not full-time lines');

// Verdicts.
const r = (market, side, line, price) => ({ market, side, line, price });
assert.strictEqual(D.verdict(r('AH', 'away', -0.25, 1.62), o, 1.55).st, 'ok');
assert.deepStrictEqual(D.verdict(r('AH', 'away', -0.25, 1.70), o, 1.60), { st: 'adj', pD: 1.63 });
assert.deepStrictEqual(D.verdict(r('AH', 'away', -0.25, 1.75), o, 1.66), { st: 'lower', pD: 1.63 });
assert.strictEqual(D.verdict(r('AH', 'home', -1, 3.0), o, 2.8).st, 'line');
assert.strictEqual(D.verdict(r('OU', 'under', 2.25, 1.65), o, 1.6).st, 'ok');
assert.strictEqual(D.verdict(r('OU', 'over', 2.5, 2.4), o, 2.3).st, 'line');
// bet365.it lists nothing while another book does → 'off'; nothing at all → 'nf'.
const off = D.parseOdds({ data: { findOddsByEventId: { odds: [json.data.findOddsByEventId.odds[3]] } } }, idx[0]);
assert.strictEqual(D.verdict(r('AH', 'home', 0, 2), off, 1.9).st, 'off');
assert.strictEqual(D.verdict(r('AH', 'home', 0, 2), D.parseOdds({ data: { findOddsByEventId: { odds: [] } } }, idx[0]), 1.9).st, 'nf');
assert.strictEqual(D.verdict(r('AH', 'home', 0, 2), null, 1.9).st, 'nf');

console.log('diretta: all tests passed');
