'use strict';
/**
 * 7msport pre-match price feed for PRICEGAP / OPENWATCH (added 2026-12-31).
 *
 * asianbetsoccer put its live data behind a login on 2026-12-24, which left the
 * bot without Bet365 / Sbobet prices (no PRICEGAP / OPENWATCH alerts since).
 * 7msport serves every bookmaker's price history per match, timestamped to the
 * second, with no login: this module turns it into the same match objects
 * livescore.js's fetchTablenextDays used to return, so the scans run unchanged.
 *
 * Sources (all plain GET, gzip, checked 2026-12-31):
 *   fixtures  data.7msport.com/fixture/en_<1..7>.js   ids, names, league code, kick-off (GMT+8) — from 13:00 GMT+8 tomorrow
 *   today     js-live.7mdt.com/livedts/csxl.js        today's ids, status, score, HT score, kick-off (GMT+8)
 *             live.7msport.com                         today's names (sevenm.js's livePageEntries)
 *   per match px-analyse.7mdt.com/<id>/data/gameinfo_en.js   names, full league name, kick-off (once per match)
 *             static-data-expansion.7mdt.com/football/luck/info/sdt/<id>.json   which books quote which market
 *             static-data-expansion.7mdt.com/football/luck/type/<1|2|3>/sdt/<id>.json   price history:
 *               { "<company>": { data: [{ p_1, p_2, p_3, updateTime, tag_id, is_lock, time }] } }
 *               company 2 = Bet365, 16 = Sbobet; type 2 AH (p_2 = home handicap, p_1 home, p_3 away),
 *               3 goal line (p_2 = total, p_1 over, p_3 under), 1 = 1X2 (p_1 / p_2 / p_3).
 *               Pre-match rows have an empty `time`; tag_id 1 marks the opening row.
 *
 * There is no file with every match's current price (the company list holds
 * only ~40 matches, mostly in play), so each match is read on its own, more
 * often near kick-off: ≤ 3 h every SEVENM_FEED_HOT_MIN, ≤ 24 h every
 * SEVENM_FEED_NEAR_MIN, later every SEVENM_FEED_FAR_MIN, at most
 * SEVENM_FEED_MAX_REQ requests per scan. A scan returns only the matches it
 * read, with `_refreshMs` (their cadence, for the scans' consecutive-scan
 * gates) and `odds_t` (when Bet365 last changed each market).
 *
 * Unofficial source: parsed as text (no eval), every fetch with a timeout.
 */
const sevenM = require('./sevenm');

const UA = { 'User-Agent': 'Mozilla/5.0', 'Accept-Encoding': 'gzip' };
const B365 = '2', SBO = '16';
const MIN = 60000;

const opt = {
  hotMin: +(process.env.SEVENM_FEED_HOT_MIN || 2),
  nearMin: +(process.env.SEVENM_FEED_NEAR_MIN || 10),
  farMin: +(process.env.SEVENM_FEED_FAR_MIN || 60),
  maxReq: +(process.env.SEVENM_FEED_MAX_REQ || 150),
  x12: process.env.SEVENM_FEED_X12 !== 'false', // on since 2027-01-02 (OPENWATCH's Bet365 1X2 recorder)
  conc: 6,
};

async function getText(url, ms = 10000) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } }));
}

// ── safe parsing of the JS data files (no eval) ──
// One JS array literal of numbers / quoted strings → array.
function parseJsArray(src) {
  const out = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "'" || c === '"') {
      let s = ''; i++;
      while (i < src.length && src[i] !== c) { if (src[i] === '\\' && i + 1 < src.length) { s += src[i + 1]; i += 2; } else s += src[i++]; }
      out.push(s); i++;
    } else if (/[-0-9.]/.test(c)) {
      const m = src.slice(i).match(/^-?[0-9.]+(e-?\d+)?/i); out.push(+m[0]); i += m[0].length;
    } else if (src.startsWith('null', i)) { out.push(null); i += 4; } else i++;
  }
  return out;
}
const jsVarArray = (txt, name) => {
  const m = txt.match(new RegExp(`var ${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`));
  return m ? parseJsArray(m[1]) : [];
};
const gmt8 = s => { const p = String(s || '').split(',').map(Number); return p.length >= 5 && p[0] > 2000 ? Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4]) - 8 * 3600e3 : null; };

function parseFixturePage(txt) {
  const ids = jsVarArray(txt, 'live_bh_Arr'), st = jsVarArray(txt, 'Start_time_Arr'), A = jsVarArray(txt, 'Team_A_Arr'),
    B = jsVarArray(txt, 'Team_B_Arr'), L = jsVarArray(txt, 'Match_name_Arr');
  return ids.map((id, i) => ({ id: String(id), home: A[i], away: B[i], lgCode: L[i], ko: gmt8(st[i]) }));
}
// csxl.js: sDt2[id]=[status, homeGoals, awayGoals, ?, ?, 2H start, 'HT score', ?, 'kick-off GMT+8', …]
// status 17 not started, 1 first half, 2 half-time, 3 second half, 4 finished (others: postponed / abandoned / …).
function parseLiveList(txt) {
  const out = new Map(), re = /sDt2\[(\d+)\]\s*=\s*\[([^\]]*)\]/g;
  let m;
  while ((m = re.exec(txt))) {
    const a = parseJsArray(m[2]);
    out.set(m[1], { id: m[1], status: +a[0], hg: +a[1], ag: +a[2], ht: /^\d+-\d+$/.test(a[6] || '') ? a[6] : null, ko: gmt8(a[8]) });
  }
  return out;
}
function parseGameInfo(txt) {
  const m = txt.match(/gameInfo\s*=\s*(\{[\s\S]*\})/);
  if (!m) return null;
  try { const g = JSON.parse(m[1]); return { home: g.taname, away: g.tbname, league: g.mname, ko: +g.time || null, neutral: g.neutral === '1' }; } catch { return null; }
}

// ── price history → the bot's odds shape ──
function preRows(d, company) {
  return (d?.[company]?.data || []).filter(r => !r.time && r.p_1 > 1 && r.p_3 > 1 && r.updateTime);
}
// { cur, open } rows, or null. A locked current row = market off.
function curOpen(rows) {
  if (!rows.length) return null;
  let cur = rows[0], open = null, first = rows[0];
  for (const r of rows) { if (r.updateTime > cur.updateTime) cur = r; if (r.updateTime < first.updateTime) first = r; if (r.tag_id === 1 && (!open || r.updateTime < open.updateTime)) open = r; }
  if (cur.is_lock) return null;
  return { cur, open: open || first };
}
function buildOdds(ah, ou) {
  if (!ah && !ou) return null;
  const o = {};
  if (ah) Object.assign(o, { ah_hc: +ah.cur.p_2, ah_ho: +ah.open.p_2, ho_c: +ah.cur.p_1, ho_o: +ah.open.p_1, ao_c: +ah.cur.p_3, ao_o: +ah.open.p_3 });
  else Object.assign(o, { ah_hc: null, ah_ho: null, ho_c: null, ho_o: null, ao_c: null, ao_o: null });
  if (ou) Object.assign(o, { tl_c: +ou.cur.p_2, tl_o: +ou.open.p_2, ov_c: +ou.cur.p_1, ov_o: +ou.open.p_1, un_c: +ou.cur.p_3, un_o: +ou.open.p_3 });
  else Object.assign(o, { tl_c: null, tl_o: null, ov_c: null, ov_o: null, un_c: null, un_o: null });
  return o;
}
const buildX12 = x => x ? { home_c: +x.cur.p_1, draw_c: +x.cur.p_2, away_c: +x.cur.p_3, home_o: +x.open.p_1, draw_o: +x.open.p_2, away_o: +x.open.p_3 } : null;

// ── state ──
const st = {
  fix: new Map(),        // id → { id, home, away, league, lgCode, ko }
  live: new Map(),       // id → csxl entry
  liveAt: 0, fixAt: 0, building: null,
  info: new Map(),       // id → { at, b365: bool, sbo: bool, x12: bool }
  meta: new Map(),       // id → gameinfo (names / league), permanent
  last: new Map(),       // id → { at, due, match, sbo } latest read
  stats: { req: 0, err: 0, lastErr: null, scans: 0 },
};

async function refreshLiveList(now = Date.now()) {
  if (now - st.liveAt < MIN && st.live.size) return st.live;
  try {
    const m = parseLiveList(await getText(`https://js-live.7mdt.com/livedts/csxl.js?nocache=${Math.floor(now / 1000)}`, 15000));
    if (m.size) { st.live = m; st.liveAt = now; }
  } catch (e) { st.stats.lastErr = `live list: ${e.message}`; }
  return st.live;
}

async function refreshFixtures(now = Date.now()) {
  if (now - st.fixAt < 30 * MIN && st.fix.size) return st.fix;
  if (st.building) return st.building;
  st.building = (async () => {
    const pages = await Promise.allSettled([1, 2, 3, 4, 5, 6, 7].map(n => getText(`https://data.7msport.com/fixture/en_${n}.js`, 15000).then(parseFixturePage)));
    const live = await Promise.allSettled([sevenM._livePageEntries ? sevenM._livePageEntries(now) : Promise.resolve([]), refreshLiveList(now)]);
    const fix = new Map();
    for (const p of pages) if (p.status === 'fulfilled') for (const e of p.value) if (e.ko) fix.set(e.id, e);
    const names = live[0].status === 'fulfilled' ? new Map(live[0].value.map(e => [e.id, e])) : new Map();
    for (const [id, l] of st.live) {
      if (l.status !== 17 || !l.ko || fix.has(id)) continue;
      const n = names.get(id);
      fix.set(id, { id, home: n?.rawH || null, away: n?.rawA || null, lgCode: null, ko: l.ko });
    }
    if (fix.size) { st.fix = fix; st.fixAt = now; }
    return st.fix;
  })().finally(() => { st.building = null; });
  return st.building;
}

const cadenceMs = toKoMin => (toKoMin <= 180 ? opt.hotMin : toKoMin <= 1440 ? opt.nearMin : opt.farMin) * MIN;

async function fetchJson(url) {
  st.stats.req++;
  try { return JSON.parse(await getText(url, 10000)); } catch (e) { st.stats.err++; st.stats.lastErr = `${url.split('/').slice(-3).join('/')}: ${e.message}`; return null; }
}

// Reads one match (info once per 2 h, gameinfo once, AH + goal line [+ 1X2]); returns requests used.
async function readMatch(f, now) {
  let used = 0;
  let inf = st.info.get(f.id);
  if (!inf || now - inf.at > 120 * MIN) {
    const j = await fetchJson(`https://static-data-expansion.7mdt.com/football/luck/info/sdt/${f.id}.json`); used++;
    inf = j ? { at: now, b365: !!(j['2']?.[B365] || j['3']?.[B365]), sbo: !!(j['2']?.[SBO] || j['3']?.[SBO]), x12: !!j['1']?.[B365] } : { at: now - 110 * MIN, b365: false };
    st.info.set(f.id, inf);
  }
  if (!inf.b365) return { used, match: null };
  let meta = st.meta.get(f.id);
  if (!meta) {
    try { meta = parseGameInfo(await getText(`https://px-analyse.7mdt.com/${f.id}/data/gameinfo_en.js`, 10000)); } catch { meta = null; }
    used++; st.stats.req++;
    if (meta) st.meta.set(f.id, meta);
  }
  const home = meta?.home || f.home, away = meta?.away || f.away;
  if (!home || !away) return { used, match: null };
  const ty = [2, 3, ...(opt.x12 && inf.x12 ? [1] : [])];
  const D = await Promise.all(ty.map(t => fetchJson(`https://static-data-expansion.7mdt.com/football/luck/type/${t}/sdt/${f.id}.json?d=${Math.floor(now / 30000)}`)));
  used += ty.length;
  const [d2, d3, d1] = D;
  if (!d2 && !d3) return { used, match: null };
  const bAh = curOpen(preRows(d2, B365)), bOu = curOpen(preRows(d3, B365)), sAh = curOpen(preRows(d2, SBO)), sOu = curOpen(preRows(d3, SBO));
  const odds = buildOdds(bAh, bOu);
  if (!odds) return { used, match: null };
  const ko = meta?.ko || f.ko;
  const base = { id: f.id, home_team: home, away_team: away, league: meta?.league || f.lgCode || '', kickoff_time: new Date(ko).toISOString(), minute: null, score: null,
    url: `https://analyse.7msport.com/${f.id}/index.shtml`, src: '7m' };
  const bX = d1 ? curOpen(preRows(d1, B365)) : null;
  const match = { ...base, odds, bet365_odds: odds, x2_odds: bX ? buildX12(bX) : null,
    odds_t: { AH: bAh ? bAh.cur.updateTime * 1000 : null, OU: bOu ? bOu.cur.updateTime * 1000 : null, X12: bX ? bX.cur.updateTime * 1000 : null } };
  const sOdds = buildOdds(sAh, sOu);
  const sbo = sOdds ? { ...base, odds: sOdds, x2_odds: d1 ? buildX12(curOpen(preRows(d1, SBO))) : null } : null;
  if (sbo) match.sbobet_odds = sOdds;
  return { used, match, sbo };
}

/**
 * One scan: matches with kick-off between koMinMin and koMaxMin from now that are
 * due a read. Returns { matches, sboMatches, stats } in fetchTablenextDays' shape
 * (plus src, odds_t, _refreshMs on each match).
 */
async function scan(koMinMin, koMaxMin, now = Date.now(), o = {}) {
  const maxReq = o.maxReq ?? opt.maxReq;
  await refreshFixtures(now);
  st.stats.scans++;
  const cand = [];
  for (const f of st.fix.values()) {
    const toKo = (f.ko - now) / MIN;
    if (toKo <= koMinMin || toKo > koMaxMin) continue;
    const inf = st.info.get(f.id);
    if (inf && !inf.b365 && now - inf.at <= 120 * MIN) continue;
    const l = st.last.get(f.id);
    if (l && now < l.due) continue;
    cand.push({ f, toKo, due: l ? l.due : 0 });
  }
  cand.sort((a, b) => a.due - b.due || a.toKo - b.toKo);
  const matches = [], sboMatches = [];
  let used = 0, read = 0;
  const take = [];
  for (const c of cand) { const cost = (opt.x12 ? 3 : 2) + (st.info.has(c.f.id) ? 0 : 1) + (st.meta.has(c.f.id) ? 0 : 1); if (used + cost > maxReq) break; used += cost; take.push(c); }
  await pool(take, opt.conc, async c => {
    const r = await readMatch(c.f, now);
    read++;
    const ms = cadenceMs(c.toKo);
    st.last.set(c.f.id, { at: now, due: now + ms - 15000, match: r.match || null });
    if (!r.match) return;
    r.match._refreshMs = ms;
    matches.push(r.match);
    if (r.sbo) sboMatches.push(r.sbo);
  });
  for (const [id, l] of st.last) if (now - l.at > 2 * 86400e3) st.last.delete(id);
  if (st.meta.size > 20000) st.meta.clear();
  if (st.info.size > 20000) st.info.clear();
  return { matches, sboMatches, stats: { candidates: cand.length, read, used, fixtures: st.fix.size } };
}

// Results lists (data.7msport.com/result/<GMT+8 day>/index_en.js): finished matches, FT score.
const _res = new Map(); // day → { at, map: id → 'h-a' }
async function resultsDay(day, now) {
  const c = _res.get(day);
  if (c && now - c.at < 10 * MIN) return c.map;
  const map = new Map();
  try {
    const txt = await getText(`https://data.7msport.com/result/${day}/index_en.js`, 15000);
    const ids = jsVarArray(txt, 'live_bh_Arr'), A = jsVarArray(txt, 'live_a_Arr'), B = jsVarArray(txt, 'live_b_Arr');
    ids.forEach((x, i) => { if (Number.isFinite(A[i]) && Number.isFinite(B[i])) map.set(String(x), `${A[i]}-${B[i]}`); });
  } catch { /* not published yet */ }
  _res.set(day, { at: now, map });
  if (_res.size > 6) _res.delete(_res.keys().next().value);
  return map;
}

// FT result from the live list (finished matches stay on it for the day), else the results
// lists of the last two GMT+8 days — same shape as livegap_result.fetchResult.
async function fetchResult(id, now = Date.now()) {
  const live = await refreshLiveList(now);
  const l = live.get(String(id));
  if (!l) {
    for (const back of [0, 1, 2]) {
      const day = new Date(now + 8 * 3600e3 - back * 86400e3).toISOString().slice(0, 10);
      const sc = (await resultsDay(day, now)).get(String(id));
      if (sc) return { status: 'FT', score: sc, ht: null };
    }
    return { status: 'not listed' };
  }
  if (l.status === 4) return { status: 'FT', score: `${l.hg}-${l.ag}`, ht: l.ht };
  if (l.status === 17) return { status: 'PRE' };
  if ([1, 2, 3].includes(l.status)) return { status: 'LIVE' };
  return { status: `status ${l.status}` }; // postponed / abandoned / extra time: no result
}

// The latest read of every match kicking off within maxToKoMin, read within the last maxAgeMin
// (for notify.js's per-match pre-kick-off strategies, e.g. CROSSDOG).
function recent(maxToKoMin, now = Date.now(), maxAgeMin = 6) {
  const out = [];
  for (const l of st.last.values()) {
    const m = l.match; if (!m || now - l.at > maxAgeMin * MIN) continue;
    const toKo = (Date.parse(m.kickoff_time) - now) / MIN;
    if (toKo > 0 && toKo <= maxToKoMin) out.push(m);
  }
  return out;
}

const isSevenMId = id => /^\d{6,9}$/.test(String(id || ''));
const statusLine = () => `7msport feed: ${st.fix.size} fixtures, ${[...st.info.values()].filter(i => i.b365).length} with Bet365, ${st.stats.req} requests (${st.stats.err} failed)${st.stats.lastErr ? `, last error ${st.stats.lastErr}` : ''}`;

module.exports = { scan, fetchResult, recent, isSevenMId, statusLine, refreshFixtures, refreshLiveList, parseJsArray, parseFixturePage, parseLiveList, parseGameInfo, curOpen, buildOdds, preRows, cadenceMs, _st: st, _opt: opt };
