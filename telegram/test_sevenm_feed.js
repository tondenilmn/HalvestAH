'use strict';
// Unit tests for sevenm_feed.js's parsers (no network). node test_sevenm_feed.js
const assert = require('assert');
const F = require('./sevenm_feed');

// JS array literals with quotes, escapes, numbers, null
assert.deepStrictEqual(F.parseJsArray(` 5125654,'2027,01,01,12,00,0','Newcastle Jets Women\\'s', -0.25, null `),
  [5125654, '2027,01,01,12,00,0', "Newcastle Jets Women's", -0.25, null]);

// fixture page → ids, names, league code, kick-off GMT+8 → UTC
const page = `var live_bh_Arr = [ 5125654,5220525];\nvar Start_time_Arr = [ '2027,01,01,12,00,0','2027,01,01,12,45,0'];\nvar Team_A_Arr = [ 'Auckland FC','Kashima Antlers(N)'];\nvar Team_B_Arr = [ 'Wellington','X'];\nvar Match_name_Arr = [ 'AUS D1','JE Cup'];`;
const fx = F.parseFixturePage(page);
assert.strictEqual(fx.length, 2);
assert.deepStrictEqual(fx[0], { id: '5125654', home: 'Auckland FC', away: 'Wellington', lgCode: 'AUS D1', ko: Date.UTC(2027, 0, 1, 4, 0) });

// live list: status, score, HT, kick-off
const live = F.parseLiveList(`var SplitLive = 2;sDt2[5142674]=[4,2,1,0,0,'','0-1','','2026,12,31,20,40,0','1','0.00','0.99','0.83',1,'','','','','',4,''];sDt2[5090529]=[17,0,0,0,0,'','','','2027,01,01,23,00,0','0','0.75','1.01','0.87',2,'','','','','',17,''];`);
assert.deepStrictEqual(live.get('5142674'), { id: '5142674', status: 4, hg: 2, ag: 1, ht: '0-1', ko: Date.UTC(2026, 11, 31, 12, 40) });
assert.strictEqual(live.get('5090529').status, 17);
assert.strictEqual(live.get('5090529').ht, null);

// gameinfo
const gi = F.parseGameInfo(`var gameInfo = {"time":"1798698600000","taname":"Garhwal Heroes FC","tbname":"Hindustan","mname":"India Delhi Premier League","neutral":"0"}`);
assert.deepStrictEqual(gi, { home: 'Garhwal Heroes FC', away: 'Hindustan', league: 'India Delhi Premier League', ko: 1798698600000, neutral: false });

// history → odds: newest current, tag_id 1 = opening, in-play rows ignored, locked current = market off
const row = (t, p1, p2, p3, extra = {}) => ({ updateTime: t, p_1: p1, p_2: p2, p_3: p3, time: '', tag_id: null, is_lock: 0, ...extra });
const d2 = { 2: { data: [row(300, 1.88, -0.25, 1.93), row(100, 1.9, -0.75, 1.9, { tag_id: 1 }), row(400, 1.5, 0, 2.5, { time: "12'" })] },
  16: { data: [row(200, 1.85, -0.25, 2.05, { is_lock: 1 }), row(150, 1.8, -0.25, 2.1, { tag_id: 1 })] } };
const d3 = { 2: { data: [row(250, 1.8, 3, 2), row(90, 1.83, 3, 1.98, { tag_id: 1 })] } };
const ah = F.curOpen(F.preRows(d2, '2')), ou = F.curOpen(F.preRows(d3, '2'));
assert.deepStrictEqual(F.buildOdds(ah, ou), { ah_hc: -0.25, ah_ho: -0.75, ho_c: 1.88, ho_o: 1.9, ao_c: 1.93, ao_o: 1.9, tl_c: 3, tl_o: 3, ov_c: 1.8, ov_o: 1.83, un_c: 2, un_o: 1.98 });
assert.strictEqual(F.curOpen(F.preRows(d2, '16')), null, 'locked current row → no market');
assert.strictEqual(F.buildOdds(null, null), null);
const onlyOu = F.buildOdds(null, ou);
assert.strictEqual(onlyOu.ah_hc, null); assert.strictEqual(onlyOu.tl_c, 3);

// cadence by time to kick-off
assert.strictEqual(F.cadenceMs(60), F._opt.hotMin * 60000);
assert.strictEqual(F.cadenceMs(600), F._opt.nearMin * 60000);
assert.strictEqual(F.cadenceMs(3000), F._opt.farMin * 60000);
assert.ok(F.isSevenMId('5222400') && !F.isSevenMId('a1b2c3d4e5f6a1b2c3d4e5f6'));

console.log('test_sevenm_feed: all passed');
