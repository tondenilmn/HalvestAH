'use strict';
// ── HalvestAH Telegram Notifier ───────────────────────────────────────────────
// Runs a single strategy: L123 — Layer 1/2/3 consensus (see config.js for the
// full description). Polls the live match feed every SCAN_INTERVAL_MINUTES
// (default 2 min) and fires as soon as the match is live and >= L123_MIN_AGREE
// of the 3 layers agree on the same bet.
//
// Usage:
//   node notify.js          — start scheduler (runs every N minutes)
//   node notify.js --once   — single scan + exit (for testing)
//   node notify.js --verbose — verbose logging (skip reasons)

const path = require('path');
const fs = require('fs');
const http = require('http');
const cron = require('node-cron');
const cfg  = require('./config');
const {
  classifyLeague,
  loadDatabase,
  loadDatabaseFromUrl,
  buildCfgFromMatch,
  applyConfig,
  applyBaselineConfig,
  applyGameState,
  scoreBets,
  mergeCrossFit,
  BETS,
  VALID_LINES,
  pct,
  wilsonCI,
} = require('./engine');
const sevenFeed = require('./sevenm_feed');
const feedback = require('./feedback');
const { fetchBet365LiveOddsMap, fetchLiveMatches, fetchNextMatches, fetchOpenlineMatches, fetchSbobetMatches, fetchTablenextDays, syncHashesFromApp, refreshHashes, getCurrentHashes, checkStaleHashHeuristic, checkBet365LiveHash } = require('./livescore');
const priceGap = require('./pricegap');
const pinnRelay = require('./pinnacle_relay');
const liveGap = require('./livegap');
const liveGapResult = require('./livegap_result');
const liveModel = require('./livemodel');
const crossMarket = require('./crossmarket');
const pinnGap = require('./pinngap');
const oddsMon = require('./oddsmonitor');
const bfPort = require('./bfport');
const openWatch = require('./openwatch');
const ODDSMON_DIR = path.join(__dirname, 'data', 'oddsmonitor');
const _bfStats = { paired: 0, blocked: 0, since: Date.now(), last: [] };
const { verifyBet365Price } = require('./apifootball');
const crossdogLib = require('./crossdog_lib');
const { recordAlert, settlePendingAlerts, settleFromMatchPages } = require('./track_record');
const { computeLiveOdd, computeLive1HOdd, computeLiveResult2H, computeLiveBtts2H, _2hResultField, _2H_RESULT_KEYS, mcLiveLo, mcLiveHi } = require('./live_odds');
const focusLib = require('./focus_lib');
const focusSelect = require('./focus_select');
// 2026-08-29: switched from `require('../static/...')` to local copies —
// Railway's Docker build context is scoped to telegram/ only, so a require
// reaching outside it (`../static/`) throws MODULE_NOT_FOUND in production
// even though it works locally. See telegram/live_model.js's header "Sync
// requirement" note for the hand-mirroring convention this now follows
// (same one telegram/live_odds.js already used).
const LM = require('./live_model.js'); // E8 — new pricing engine, see Strategy NEWMODEL below
const { solveLambdaFromOdds } = require('./live_lambda_solver.js'); // AH+O/U-only per-match implied lambda (fixes the lambda_lookup.json bucket-fallback circularity — see runStrategyNewModel)

const VERBOSE = process.argv.includes('--verbose') || process.env.VERBOSE === 'true';
const verbose = VERBOSE ? (...a) => console.log(...a) : () => {};

let _scanAlerts = 0;

// Format: [min'] Match  Strategy  reason
function flog(liveMin, label, strat, msg) {
  const m = liveMin != null ? `[${liveMin}']` : '[—]';
  console.log(`${m.padEnd(6)} ${label}  ${strat}  ${msg}`);
}
function flogv(liveMin, label, strat, msg) {
  if (VERBOSE) flog(liveMin, label, strat, msg);
}

// ── Telegram ──────────────────────────────────────────────────────────────────
// Kick-off time for the track record: the feed's, else (in play) estimated from the
// minute — the match-page settlement only needs it to know when to start checking.
function kickoffFor(match, liveMin, now = Date.now()) {
  if (match.kickoff_time) return match.kickoff_time;
  if (liveMin == null) return null;
  return new Date(now - (liveMin + (liveMin > 45 ? 15 : 0)) * 60000).toISOString();
}

// Strategies switched to silent (FOCUS / LIVEWATCH / OPENLINE since 2026-10-10)
// still build their alert; it goes to data/silent_alerts/YYYY-MM-DD.jsonl instead.
const SILENT_ALERTS_DIR = path.join(__dirname, 'data', 'silent_alerts');
async function sendOrLog(strategy, on, text, match) {
  if (on) return sendTelegram(text);
  const plain = text.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  try {
    fs.mkdirSync(SILENT_ALERTS_DIR, { recursive: true });
    fs.appendFileSync(path.join(SILENT_ALERTS_DIR, `${new Date().toISOString().slice(0, 10)}.jsonl`),
      JSON.stringify({ t: Date.now(), strategy, id: match?.id || null, m: match ? `${match.home_team} v ${match.away_team}` : null, lg: match?.league || null, text: plain }) + '\n');
  } catch (e) { console.error(`silent alert log failed: ${e.message}`); }
  console.log(`[SILENT] ${strategy} alert logged, not sent → "${plain.replace(/\s+/g, ' ').trim().slice(0, 100)}…"`);
}
async function sendTelegram(text, extra) {
  const url = `https://api.telegram.org/bot${cfg.TELEGRAM_TOKEN}/sendMessage`;
  const preview = text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
  console.log(`[TELEGRAM] Sending notification → "${preview}…"`);
  try {
    const res = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ chat_id: cfg.TELEGRAM_CHAT_ID, text, parse_mode: 'HTML', ...(extra || {}) }),
      signal:  AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      console.error(`[TELEGRAM] Send FAILED: ${await res.text()}`);
    } else {
      console.log(`[TELEGRAM] Sent OK`);
      _scanAlerts++;
      try { const j = await res.json(); return j.result ? j.result.message_id : null; } catch { return null; }
    }
  } catch (e) {
    console.error(`[TELEGRAM] Fetch failed: ${e.message}`);
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────────

// Escape HTML special chars (team/league names may contain < >)
function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Parse live minute from match.minute. Returns null if upcoming/not started.
// Phase 0 fix 0.4 (mirrors static/app.js's parseLiveMinute): keeps the "+N"
// stoppage-time offset instead of discarding it — "90+4" -> 94, "45+2" -> 47
// — so live_odds.js's stoppage-time decay (_STOP_MIN_2H) actually receives a
// minute that keeps advancing through injury time instead of being frozen
// at 90 for its entire duration.
function parseLiveMinute(minute) {
  if (minute == null) return null;
  const s = String(minute).replace(/'/g, '').trim();
  if (s === 'HT') return 45;
  const m = s.match(/^(\d+)(?:\+(\d+))?$/);
  if (!m) return null;
  const base = parseInt(m[1], 10);
  const extra = m[2] ? parseInt(m[2], 10) : 0;
  return isNaN(base) ? null : base + extra;
}

// Returns true if matchTier is allowed under stratTier setting.
function tierAllowed(matchTier, stratTier) {
  if (!stratTier || stratTier === 'ALL') return true;
  if (stratTier === 'TOP')       return matchTier === 'TOP';
  if (stratTier === 'MAJOR')     return matchTier === 'MAJOR';
  if (stratTier === 'TOP+MAJOR') return matchTier === 'TOP' || matchTier === 'MAJOR';
  return true;
}

// Minutes from now until kickoff, or null if kickoff_time is missing/unparseable.
// Negative once the match has actually started (kept as-is — callers gate on
// liveMin for "already live" separately).
function minutesToKickoff(kickoffTime) {
  if (!kickoffTime) return null;
  const t = new Date(kickoffTime).getTime();
  if (isNaN(t)) return null;
  return (t - Date.now()) / 60000;
}

// L123 fires PRE-MATCH now, in the window from kickoff down to 10 minutes
// before it — not once the match is already live. Rationale: firing before
// kickoff gives time to actually place the bet at a stable price, instead of
// needing fast in-play execution once the match has started. Note this is a
// real methodology shift from how L123 was walk-forward validated (see
// CLAUDE.md) — Layer 3 ("closing odds only") was validated against the
// TRUE closing line at kickoff, and the price up to 10 minutes early can
// still move before then, so it's a same-idea-different-timing approximation
// of "closing", not the exact thing that was backtested.
const PRE_MATCH_WINDOW_MIN = 10;

// Compute window flags and common fields for a match once per scan iteration.
function matchContext(match) {
  const liveMin = parseLiveMinute(match.minute);
  const toKickoff = liveMin == null ? minutesToKickoff(match.kickoff_time) : null;
  return {
    matchId:    match.id || `${match.home_team}:${match.away_team}`,
    label:      `${match.home_team} vs ${match.away_team}`,
    tier:       classifyLeague(match.league || ''),
    liveMin,
    toKickoff,
    isL123Fire:      liveMin == null && toKickoff != null && toKickoff >= 0 && toKickoff <= PRE_MATCH_WINDOW_MIN,
    isDashboardFire: liveMin == null && toKickoff != null && toKickoff >= 0 && toKickoff <= cfg.DASHBOARD_WINDOW_MIN,
    isFocusPreFire:  liveMin == null && toKickoff != null && toKickoff >= 0 && toKickoff <= cfg.FOCUS_PRE_WINDOW_MIN,
    isCrossDogFire:  liveMin == null && toKickoff != null && toKickoff >= 0 && toKickoff <= cfg.CROSSDOG_WINDOW_MIN,
  };
}

// ── Deduplication ─────────────────────────────────────────────────────────────
class Dedup {
  constructor(ttlMs) {
    this._map = new Map();
    this._ttl = ttlMs;
  }

  has(key) {
    const ts = this._map.get(key);
    if (!ts) return false;
    if (Date.now() - ts > this._ttl) { this._map.delete(key); return false; }
    return true;
  }

  mark(key) { this._map.set(key, Date.now()); }
}

// ── Message builder ────────────────────────────────────────────────────────────
// Common message frame — match info first, then the strategy's bet lines
// (the actionable part).
function buildMessage(strategyName, match, minuteScore, betLines) {
  return [
    `🎯 <b>${strategyName}</b>`,
    ``,
    `⚽ <b>${esc(match.home_team)} vs ${esc(match.away_team)}</b>`,
    `🏆 ${esc(match.league) || '—'}`,
    `⏱ ${minuteScore}`,
    ``,
    ...betLines,
  ].join('\n');
}

// Short layout shared by the Telegram alerts (2026-10-10, user request — same
// shape as PRICEGAP's): header · match · time, then one line for the bet and
// one for min / price / stake, then a single check-the-price line.
function shortMessage(title, match, timeLine, betLines, footer = 'Check the price on Bet365 first — skip it below the min.') {
  const links = priceGap.linksLine(match, esc);
  return [
    `${title} · ${esc(match.league) || '—'}`,
    `⚽ <b>${esc(match.home_team)} vs ${esc(match.away_team)}</b>`,
    timeLine,
    ``,
    ...betLines,
    ``,
    footer,
    ...(links ? [links] : []),
  ].join('\n');
}
// ¼-Kelly stake % at `price` on the conservative probability `loPct` (null if no edge or no price).
function stakePct(price, loPct, fraction = 4) {
  if (!(price > 1) || loPct == null) return null;
  const p = loPct / 100, f = p - (1 - p) / (price - 1);
  return f > 0 ? (f * 100) / fraction : null;
}
// "min 1.60 · Bet365 1.75 ✓ · stake 1.2% of bankroll" (or "· price not found — check Bet365").
function minPriceStakeLine(minOdds, price, loPct) {
  const min = minOdds != null ? `min ${(+minOdds).toFixed(2)}` : 'min —';
  if (!(price > 1)) return `   ${min} · price not found — check Bet365`;
  const ok = minOdds == null || price >= minOdds, st = ok ? stakePct(price, loPct) : null;
  return `   ${min} · Bet365 ${price.toFixed(2)} ${ok ? '✓' : '✗ below min — skip'}${st ? ` · stake ${st.toFixed(1)}% of bankroll` : ''}`;
}

// ── Database ──────────────────────────────────────────────────────────────────
let _dbAll = null;

async function loadDb() {
  try {
    if (cfg.DATA_URL) {
      console.log(`[DB] Loading Bet365 dataset from ${cfg.DATA_URL}…`);
      _dbAll = await loadDatabaseFromUrl(cfg.DATA_URL);
    } else {
      const dataDir = path.resolve(__dirname, cfg.DATA_DIR);
      console.log(`[DB] Loading Bet365 dataset from ${dataDir}…`);
      _dbAll = loadDatabase(dataDir);
    }
    console.log(`[DB] Ready — ${_dbAll.length} rows`);
  } catch (e) {
    console.error(`[DB] Load failed: ${e.message}`);
    _dbAll = [];
  }
}

// ── Strategy L123: Layer 1/2/3 consensus ─────────────────────────────────────
// Layer 1 — opening odds only (fav opening odds band + opening TL band)
// Layer 2 — movement only (line_move, fav/dog odds move, tl_move)
// Layer 3 — closing odds only (fav closing odds band + closing TL band)
// Each layer independently queries the historical Bet365 DB using only its
// own slice of information, mirroring telegram/layer_analysis.js's
// layer1Rec/layer2Rec/layer3Rec. Fires when the match is live (2–4') and
// >= L123_MIN_AGREE layers land on the same bet — the "2/3 agree" / "3/3
// agree" convergence signal. Compares against match.bet365_odds (not
// Pinnacle) to stay consistent with the Bet365-priced historical pool.

const ODDS_BANDS = [
  [null, 1.60], [1.60, 1.75], [1.75, 1.90], [1.90, 2.05],
  [2.05, 2.30], [2.30, 2.70], [2.70, null],
];
const TL_BANDS = {
  '<2':    [null, 2.0],
  '2-2.5': [2.0,  2.5],
  '2.5-3': [2.5,  3.0],
  '>3':    [3.0,  null],
};
function inBand(v, band) {
  if (v == null || !band) return false;
  const [lo, hi] = band;
  return (lo == null || v >= lo) && (hi == null || v < hi);
}
function tlBandOf(v) {
  return Object.entries(TL_BANDS).find(([, b]) => inBand(v, b))?.[0] ?? null;
}

// Qualifies on the Wilson CI *lower bound* (b.lo) rather than the raw point
// estimate (b.p/b.edge) — the point estimate is inflated by winner's-curse
// selection (each layer picks the single best-scoring cell out of thousands
// swept), so gating on it prices bets off a number that regresses toward
// baseline out-of-sample. Gating on the pessimistic end of the CI bakes that
// regression in up front instead of getting surprised by it after the fact.
function l123Qualifies(b) {
  return b.n >= cfg.L123_MIN_N && b.z >= cfg.L123_MIN_Z && (b.lo - b.bl) >= cfg.L123_MIN_EDGE && b.bl >= cfg.L123_MIN_BASELINE;
}
function l123BestQualifying(bets) {
  const q = bets.filter(l123Qualifies);
  if (!q.length) return null;
  q.sort((a, b) => (b.z * b.lo / 100) - (a.z * a.lo / 100));
  return q[0];
}

function layer1Live(favLine, favSide, favOo, tlO) {
  if (favOo == null) return null;
  const base = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  if (base.length < cfg.L123_MIN_N) return null;
  const oddsBand = ODDS_BANDS.find(b => inBand(favOo, b));
  const tlBand   = Object.values(TL_BANDS).find(b => inBand(tlO, b));
  const cfgRows  = base.filter(r => inBand(r.fav_oo, oddsBand) && (tlBand ? inBand(r.tl_o, tlBand) : true));
  if (cfgRows.length < cfg.L123_MIN_N) return null;
  return l123BestQualifying(scoreBets(cfgRows, base, base, cfg.L123_MIN_N));
}

function layer2Live(l2Cfg) {
  const base = _dbAll.filter(r => r.fav_line === l2Cfg.fav_line && r.fav_side === l2Cfg.fav_side);
  if (base.length < cfg.L123_MIN_N) return null;
  const cfgRows = applyConfig(base, l2Cfg);
  if (cfgRows.length < cfg.L123_MIN_N) return null;
  return l123BestQualifying(scoreBets(cfgRows, base, base, cfg.L123_MIN_N));
}

function layer3Live(favLine, favSide, favOc, tlC) {
  if (favOc == null) return null;
  const base = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  if (base.length < cfg.L123_MIN_N) return null;
  const oddsBand = ODDS_BANDS.find(b => inBand(favOc, b));
  const tlBand   = Object.values(TL_BANDS).find(b => inBand(tlC, b));
  const cfgRows  = base.filter(r => inBand(r.fav_oc, oddsBand) && (tlBand ? inBand(r.tl_c, tlBand) : true));
  if (cfgRows.length < cfg.L123_MIN_N) return null;
  return l123BestQualifying(scoreBets(cfgRows, base, base, cfg.L123_MIN_N));
}

const l123Dedup = new Dedup(24 * 60 * 60 * 1000);

// Shows the two numbers needed to decide/size the bet as explicit, separate
// figures — the minimum odds to check for (`minOdds`, the target/mo_lo or
// fair-odds floor) and the actual live price found (`odds`) — rather than
// folding them into one prose sentence. `marketLabel` names the market the
// price is actually FOR (may differ from the bet's own label — e.g.
// "Over 2.5 FT" standing in for "Over 0.5 2H").
function realPriceVerdict(marketLabel, odds, minOdds) {
  const targetStr = minOdds != null ? `@${minOdds.toFixed(2)}` : '—';
  if (odds == null) {
    return `🎯 Target: ${targetStr}  ·  📖 Bet365 ${marketLabel}: not found — check manually`;
  }
  const clears = minOdds == null || odds >= minOdds;
  return `${clears ? '✅' : '❌'} 🎯 Target: ${targetStr}  ·  📖 Bet365 ${marketLabel}: @${odds.toFixed(2)}${clears ? '' : ' (below target — skip)'}`;
}

// Track-record recording gate: only log an alert to track_record.js if we
// actually have a real, verified price AND it clears the advised/target
// fair odds — an alert that fires but shows a price below target (or no
// price at all) still gets sent to Telegram (so the user sees it and can
// check Bet365 manually), but is deliberately excluded from the track
// record so hit-rate/ROI reporting only reflects genuinely bettable picks.
function verifiedGoodPrice(price, minOdds) {
  return price != null && minOdds != null && price >= minOdds;
}

// apiFootballCheck: null (not attempted/configured), or { supported, odds }
// from verifyBet365Price. marketLabel is what to call the market in the
// message (may be a substituted equivalent market, not the bet's own name).
function apiFootballVerdictLine(marketLabel, minOdds, apiFootballCheck) {
  if (!apiFootballCheck) return null;
  if (!apiFootballCheck.supported) return `ℹ️ No automated price check for this market — check Bet365 yourself.`;
  return realPriceVerdict(marketLabel, apiFootballCheck.odds, minOdds);
}

// Kelly stake %, computed off the actual price found (not the target/mo_lo)
// and the Wilson CI *lower-bound* probability (bet.lo), not the raw point
// estimate (bet.p) — bet.p is winner's-curse-inflated (same reason mo_lo
// uses the CI lower bound instead of bet.p for the "clears the target"
// gate), so feeding it straight into Kelly would systematically overstake.
// f* = p - (1-p)/b, where b = decimal odds - 1. Returns null if there's no
// price to size against or the CI-lower-bound edge doesn't clear this price
// (can happen even when the price "clears the target," since mo_lo is a
// break-even floor, not the price Kelly needs to show a positive edge).
// fraction: divisor applied to full Kelly (4 = quarter-Kelly, the default
// used by every strategy except OPENLINE, which asks for 2 = half-Kelly).
function kellyLine(price, loPct, fraction = 4) {
  if (price == null || loPct == null) return null;
  const b = price - 1;
  if (b <= 0) return null;
  const p = loPct / 100;
  const f = p - (1 - p) / b;
  if (f <= 0) {
    return `💰 Kelly: no edge at this price on the conservative (CI-lower) ${loPct.toFixed(0)}% estimate — sizing not advised.`;
  }
  const full = f * 100;
  const fracLabel = fraction === 2 ? '½' : fraction === 4 ? '¼' : `1/${fraction}`;
  return `💰 Kelly stake (${fracLabel}): ${(full / fraction).toFixed(1)}% of bankroll — based on CI-lower ${loPct.toFixed(0)}% @ ${price.toFixed(2)}`;
}

// Standalone probability line, always shown (unlike kellyLine, which only
// prints once a real price has been found) — so there's always a number to
// manually plug into a Kelly calculator/tracker even when no verified price
// was available for this alert, or the user wants to size against a
// different bookmaker's price than the one checked. Prints the same
// CI-lower-bound probability kellyLine() itself sizes off (bet.lo for L123,
// the CI-lower live-decayed rate for LATEGOAL/QUIET2H) — not the raw
// point-estimate historical rate in the "📊 x% historically" line, which is
// winner's-curse-inflated and would overstake if used directly for Kelly.
function modelProbLine(pct) {
  if (pct == null) return null;
  return `🎲 Model probability (for manual Kelly): ${pct.toFixed(1)}%`;
}

function l123Format(match, agreeCount, bet, votes, toKickoff, liveOdds, apiFootballCheck, odds) {
  const actualPrice = liveOdds != null ? liveOdds : (apiFootballCheck?.supported ? apiFootballCheck.odds : null);
  const verdictLine = liveOdds != null
    ? realPriceVerdict(bet.label, liveOdds, bet.mo_lo)
    : apiFootballVerdictLine(bet.label, bet.mo_lo, apiFootballCheck) ?? realPriceVerdict(bet.label, null, bet.mo_lo);
  const kellyLn = kellyLine(actualPrice, bet.lo);
  const kickoffLine = toKickoff != null
    ? `Kickoff in ${Math.max(0, Math.round(toKickoff))} min`
    : 'Kickoff imminent';
  const moveLine = lineMovementLine(odds);
  return buildMessage(
    `L123 — pre-match pick (${agreeCount}/3 signals agree)`,
    match,
    kickoffLine,
    [
      `👉 <b>${esc(bet.label)}</b>`,
      verdictLine,
      ...(bet.lo != null ? [modelProbLine(bet.lo)] : []),
      ...(kellyLn ? [kellyLn] : []),
      ...(moveLine ? [moveLine] : []),
      `📊 ${bet.p.toFixed(0)}% historically vs ${bet.bl.toFixed(0)}% baseline (n=${bet.n}) · agreed by ${votes.join(', ')}`,
    ],
  );
}

// Formats the AH line and Total Line's opening-vs-current movement as one
// compact line — the raw home-team-oriented values (sign as Bet365 itself
// shows: negative = home favoured), not fav/dog-reoriented, so it reads
// exactly like what's on the bookmaker screen.
function lineMovementLine(odds) {
  if (!odds) return null;
  const fmtAh = v => v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(2);
  const fmtTl = v => v == null ? '—' : v.toFixed(2);
  const ahText = (odds.ah_ho != null || odds.ah_hc != null) ? `AH ${fmtAh(odds.ah_ho)} → ${fmtAh(odds.ah_hc)}` : null;
  const tlText = (odds.tl_o != null || odds.tl_c != null) ? `TL ${fmtTl(odds.tl_o)} → ${fmtTl(odds.tl_c)}` : null;
  const parts = [ahText, tlText].filter(Boolean);
  return parts.length ? `📈 ${parts.join('   ')}` : null;
}

// The only bet types with a live Bet365 price already in the feed
// (match.bet365_odds) — the 4 with a 1:1 marketOddsKey in engine.js's BETS.
// For everything else there is no live price to check against.
function liveOddsForBet(betKey, odds, favSide) {
  if (betKey === 'ahCover')  return favSide === 'HOME' ? odds.ho_c : odds.ao_c;
  if (betKey === 'dogCover') return favSide === 'HOME' ? odds.ao_c : odds.ho_c;
  if (betKey === 'overTL')   return odds.ov_c;
  if (betKey === 'underTL')  return odds.un_c;
  return null;
}

async function runStrategyL123(match, ctx) {
  const { matchId, label, tier, liveMin, toKickoff, isL123Fire } = ctx;

  if (!cfg.L123_ENABLED) return;
  if (!isL123Fire) {
    flogv(liveMin, label, 'L123', `SKIP: not in the pre-match window (toKickoff=${toKickoff != null ? Math.round(toKickoff) + 'm' : '—'})`);
    return;
  }
  if (!tierAllowed(tier, cfg.L123_TIER)) { flogv(liveMin, label, 'L123', `SKIP: tier=${tier} not in ${cfg.L123_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) { flog(liveMin, label, 'L123', 'SKIP: DB empty'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'L123', 'SKIP: no Bet365 odds'); return; }

  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true });
  if (!matchCfg) { flogv(liveMin, label, 'L123', 'SKIP: odds incomplete'); return; }

  const favLine = matchCfg.signals.favLine;
  const favSide = matchCfg.signals.favSide;
  const favOc   = favSide === 'HOME' ? odds.ho_c : odds.ao_c;
  const favOo   = favSide === 'HOME' ? odds.ho_o : odds.ao_o;
  const tlO     = odds.tl_o;
  const tlC     = odds.tl_c;

  const r1 = layer1Live(favLine, favSide, favOo, tlO);
  const r2 = layer2Live({
    fav_line: matchCfg.fav_line, fav_side: favSide,
    line_move: matchCfg.line_move, fav_odds_move: matchCfg.fav_odds_move,
    dog_odds_move: matchCfg.dog_odds_move, tl_move: matchCfg.tl_move,
  });
  const r3 = layer3Live(favLine, favSide, favOc, tlC);

  const recs = [
    r1 && { rec: r1, name: 'L1(open)' },
    r2 && { rec: r2, name: 'L2(move)' },
    r3 && { rec: r3, name: 'L3(close)' },
  ].filter(Boolean);

  if (recs.length < cfg.L123_MIN_AGREE) {
    flogv(liveMin, label, 'L123', `SKIP: only ${recs.length}/3 layers have a qualifying rec (L1=${r1 ? r1.k : '—'} L2=${r2 ? r2.k : '—'} L3=${r3 ? r3.k : '—'})`);
    return;
  }

  const counts = {};
  for (const { rec } of recs) counts[rec.k] = (counts[rec.k] || 0) + 1;
  const [topKey, topCount] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];

  if (topCount < cfg.L123_MIN_AGREE) {
    flogv(liveMin, label, 'L123', `SKIP: no agreement (best=${topCount}/3 on ${topKey})`);
    return;
  }

  const agreeing = recs.filter(x => x.rec.k === topKey);
  const bet      = agreeing[0].rec;
  const votes    = agreeing.map(x => x.name);

  // For the 4 bet types with a live Bet365 price in the feed, require the
  // actual live price to still clear the conservative (Wilson lower-bound)
  // min odds before alerting — otherwise the "edge" only existed on paper.
  const liveOdds = liveOddsForBet(topKey, odds, favSide);
  if (liveOdds != null && bet.mo_lo != null && liveOdds < bet.mo_lo) {
    flogv(liveMin, label, 'L123', `SKIP: live price @${liveOdds.toFixed(2)} below conservative min @${bet.mo_lo} for ${topKey}`);
    return;
  }

  const dedupKey = `${matchId}:l123:${topKey}`;
  if (l123Dedup.has(dedupKey)) { flogv(liveMin, label, 'L123', 'SKIP: already notified'); return; }

  // Informational only — does NOT change whether the alert fires (that
  // decision is already made above). Just fetches an independent live price
  // so the message can tell you "odds OK"/"odds lower" directly, without
  // touching L123's own picking/gating logic. Only called here, right before
  // sending, never on every scan cycle — see config.js's APIFOOTBALL_KEY note.
  let apiFootballCheck = null;
  if (cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price(topKey, {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: bet.avgTl,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(liveMin, label, 'L123', `api-football check failed: ${e.message}`);
    }
  }

  const msg = l123Format(match, topCount, bet, votes, toKickoff, liveOdds, apiFootballCheck, odds);
  await sendTelegram(msg);
  l123Dedup.mark(dedupKey);
  flog(liveMin, label, 'L123', `ALERT: ${topCount}/3 agree on ${topKey} edge=${bet.edge.toFixed(1)}pp z=${bet.z.toFixed(2)} n=${bet.n} tier=${tier}`);

  // Log this alert so the track record can settle it once the match ends and
  // report back on how it actually did — see track_record.js. Never affects
  // whether the alert fired; purely a record for later reporting. Only
  // recorded if we have a real, verified price that actually clears the
  // target — see verifiedGoodPrice's comment.
  const l123Price = liveOdds ?? (apiFootballCheck?.supported ? apiFootballCheck.odds : null);
  if (verifiedGoodPrice(l123Price, bet.mo_lo)) {
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null,
      betKey: topKey, betLabel: bet.label,
      favSide, favLine, tlLine: tlC,
      priceAtAlert: l123Price,
      mo: bet.mo, mo_lo: bet.mo_lo,
      strategy: 'L123', venue: 'soft', minute: null,
      state: { score: null, redCards: 0, half: null },
    });
  } else {
    flogv(liveMin, label, 'L123', 'Not recorded to track record — no verified price clearing target.');
  }
}

// ── Strategy CROSSDOG — back the dog when Sbobet's line disagrees ───────────
// See config.js's CROSSDOG_* block for the full backtest story
// (backtest_book_disagreement.js + crossdog_lib.js/crossdog_config_search.js).
// Fires in the same pre-kickoff window as L123, when Sbobet's live fav_line
// is lower than Bet365's (Sbobet leans more toward the underdog) AND the
// matching historical (fav_line, fav_side, tier) cell's Wilson CI-lower hit
// rate implies a price still below the real live dog_oc price on offer.
const _crossdogCells = crossdogLib.loadCells();
const crossdogDedup = new Dedup(24 * 60 * 60 * 1000);

async function runStrategyCrossDog(match, ctx) {
  const { matchId, label, tier, liveMin, toKickoff, isCrossDogFire } = ctx;

  if (!cfg.CROSSDOG_ENABLED) return;
  if (!isCrossDogFire) {
    flogv(liveMin, label, 'CROSSDOG', `SKIP: not in the pre-match window (toKickoff=${toKickoff != null ? Math.round(toKickoff) + 'm' : '—'})`);
    return;
  }
  if (!tierAllowed(tier, cfg.CROSSDOG_TIER)) { flogv(liveMin, label, 'CROSSDOG', `SKIP: tier=${tier} not in ${cfg.CROSSDOG_TIER}`); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'CROSSDOG', 'SKIP: no Bet365 odds'); return; }
  if (!match.sbobet_odds) { flogv(liveMin, label, 'CROSSDOG', 'SKIP: no matching Sbobet listing found'); return; }

  const b365Cfg = buildCfgFromMatch(odds, {});
  const sboCfg  = buildCfgFromMatch(match.sbobet_odds, {});
  if (!b365Cfg || !sboCfg) { flogv(liveMin, label, 'CROSSDOG', 'SKIP: odds incomplete on one side'); return; }

  const favSide = b365Cfg.signals.favSide;
  const favLine = b365Cfg.signals.favLine;
  if (sboCfg.signals.favSide !== favSide) {
    flogv(liveMin, label, 'CROSSDOG', `SKIP: books disagree on WHICH side is favoured (Bet365=${favSide} Sbobet=${sboCfg.signals.favSide}) — not comparable`);
    return;
  }

  const lineDelta = sboCfg.signals.favLine - favLine;
  if (lineDelta > -crossdogLib.LINE_DELTA_THRESH) {
    flogv(liveMin, label, 'CROSSDOG', `SKIP: Sbobet fav_line (${sboCfg.signals.favLine}) not meaningfully lower than Bet365's (${favLine}) — delta=${lineDelta.toFixed(2)}`);
    return;
  }

  const cellKey = crossdogLib.cellKey(favLine, favSide, tier);
  const cell = _crossdogCells.cells?.[cellKey];
  if (!cell || cell.n < cfg.CROSSDOG_GATE_MIN_N) {
    flogv(liveMin, label, 'CROSSDOG', `SKIP: no qualifying historical cell for ${cellKey} (n=${cell?.n ?? 0} < ${cfg.CROSSDOG_GATE_MIN_N})`);
    return;
  }

  const impliedPrice = 100 / cell.ciLo;
  const liveDogPrice = liveOddsForBet('dogCover', odds, favSide);
  if (liveDogPrice == null) { flogv(liveMin, label, 'CROSSDOG', 'SKIP: no live dog price in feed'); return; }
  if (liveDogPrice < impliedPrice) {
    flogv(liveMin, label, 'CROSSDOG', `SKIP: live dog price @${liveDogPrice.toFixed(2)} below cell's conservative min @${impliedPrice.toFixed(2)}`);
    return;
  }

  const dedupKey = `${matchId}:crossdog:dogCover`;
  if (crossdogDedup.has(dedupKey)) { flogv(liveMin, label, 'CROSSDOG', 'SKIP: already notified'); return; }

  // Informational cross-check only, same as L123's own apiFootballCheck use —
  // does NOT change whether the alert fires (the live feed price above
  // already IS the real market price this decision is made on).
  let apiFootballCheck = null;
  if (cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price('dogCover', {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: odds.tl_c,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(liveMin, label, 'CROSSDOG', `api-football check failed: ${e.message}`);
    }
  }

  // Short layout (2026-10-10): the dog as a team + Asian line, Bet365's price, the minimum, the stake.
  const dogTeam = favSide === 'HOME' ? match.away_team : match.home_team;
  const dogLine = favLine === 0 ? '0' : `+${favLine}`;
  const msg = shortMessage(
    `🔵 <b>CROSSDOG</b>`,
    match,
    toKickoff != null ? `📅 Kick-off in ${Math.max(0, Math.round(toKickoff))} min` : '📅 Kick-off imminent',
    [
      `👉 <b>${esc(dogTeam)} ${dogLine}</b> (Asian handicap) @ <b>${liveDogPrice.toFixed(2)}</b>`,
      minPriceStakeLine(impliedPrice, liveDogPrice, cell.ciLo).replace(/ · Bet365 [\d.]+ ✓/, ''),
    ],
  );
  await sendTelegram(msg);
  crossdogDedup.mark(dedupKey);
  flog(liveMin, label, 'CROSSDOG', `ALERT: dogCover @${liveDogPrice.toFixed(2)} (target @${impliedPrice.toFixed(2)}) cell=${cellKey} n=${cell.n} tier=${tier}`);

  recordAlert({
    matchId, homeTeam: match.home_team, awayTeam: match.away_team,
    league: match.league, tier,
    fixtureId: apiFootballCheck?.fixtureId ?? null,
    betKey: 'dogCover', betLabel: 'AH Cover (Dog)',
    favSide, favLine, tlLine: odds.tl_c,
    priceAtAlert: liveDogPrice, verified: true, minOdds: +impliedPrice.toFixed(3), pModel: cell.ciLo,
    mo: impliedPrice, mo_lo: impliedPrice, kickoff_time: match.kickoff_time || null, sent: true,
    strategy: 'CROSSDOG', venue: 'soft', minute: null,
    state: { score: null, redCards: 0, half: null },
  });
}

// ── Strategy OPENLINE — opening-signal pick, priced at the current price ────
// See config.js's OPENLINE_* block for the full validation story. Candidate
// set is fixed to homeWinsFT/awayWinsFT only (drawFT and O/U showed no
// consistent edge in the backtests this is based on). Cross-fit at alert
// time (row.fold A/B, price the pick with the OTHER fold) — this is what was
// actually walk-forward validated; a plain single-pool estimate (like L123's
// layer1Live) was not.
// Revised 2026-10-04: decided ONCE per match, at first sight (the first scan
// with its Bet365 AH + 1X2 prices), at any distance from kick-off — bucket
// from the opening odds, gate/price on Bet365's CURRENT price. See
// config.js's OPENLINE_RESTART_MIN_DAYS for why it never re-checks later.
// ── OPENLINE opening-odds snapshot store ────────────────────────────────────
// Persisted to disk (survives restarts if telegram/data is on a volume): the
// opening snapshot the bucket/bet pick uses, and `decided` once the match has
// had its one first-sight check — so it is never alerted (or re-checked) later.
const OPENLINE_STORE_FILE = path.join(__dirname, 'data', 'openline_opening.json');

function loadOpenlineOpening() {
  try { return JSON.parse(fs.readFileSync(OPENLINE_STORE_FILE, 'utf8')); } catch { return {}; }
}
function saveOpenlineOpening(store) {
  try {
    fs.mkdirSync(path.dirname(OPENLINE_STORE_FILE), { recursive: true });
    fs.writeFileSync(OPENLINE_STORE_FILE, JSON.stringify(store, null, 2));
  } catch (e) { console.error(`OpenLine: failed to persist opening-odds store: ${e.message}`); }
}
let _openlineOpening = loadOpenlineOpening();
let _openlineFirstScan = true; // see config.js's OPENLINE_RESTART_MIN_DAYS

// Drop stored entries for matches that have already kicked off so the store
// doesn't grow forever with dead entries.
function pruneOpenlineOpening() {
  const now = Date.now();
  let changed = false;
  for (const [matchId, entry] of Object.entries(_openlineOpening)) {
    const kt = entry.kickoff_time ? new Date(entry.kickoff_time).getTime() : NaN;
    if (isNaN(kt) || kt < now) { delete _openlineOpening[matchId]; changed = true; }
  }
  if (changed) saveOpenlineOpening(_openlineOpening);
}

const OPENLINE_BETS = BETS.filter(b => b.k === 'homeWinsFT' || b.k === 'awayWinsFT');

function openlineQualifies(b) {
  return b.n >= cfg.OPENLINE_MIN_N && b.z >= cfg.OPENLINE_MIN_Z && (b.lo - b.bl) >= cfg.OPENLINE_MIN_EDGE;
}

function openlineScoreFold(pool, favLine, favSide, favOo, tlO) {
  const base = pool.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  if (base.length < cfg.OPENLINE_MIN_N) return [];
  const oddsBand = ODDS_BANDS.find(b => inBand(favOo, b));
  const tlBand   = Object.values(TL_BANDS).find(b => inBand(tlO, b));
  const cfgRows  = base.filter(r => inBand(r.fav_oo, oddsBand) && (tlBand ? inBand(r.tl_o, tlBand) : true));
  if (cfgRows.length < cfg.OPENLINE_MIN_N) return [];
  return scoreBets(cfgRows, base, base, cfg.OPENLINE_MIN_N).filter(b => b.k === 'homeWinsFT' || b.k === 'awayWinsFT');
}

function openlineBet(favLine, favSide, favOo, tlO) {
  if (favOo == null) return null;
  const poolA = _dbAll.filter(r => r.fold === 'A');
  const poolB = _dbAll.filter(r => r.fold === 'B');
  const scoredA = openlineScoreFold(poolA, favLine, favSide, favOo, tlO);
  const scoredB = openlineScoreFold(poolB, favLine, favSide, favOo, tlO);
  const crossFit = (scoredA.length && scoredB.length)
    ? mergeCrossFit(scoredA, scoredB, OPENLINE_BETS, openlineQualifies)
    : [];
  let candidates = crossFit.filter(openlineQualifies);
  if (!candidates.length) {
    // Either fold too thin — fall back to the single unsplit pool, same as
    // every backtest script's crossFitL1().
    candidates = openlineScoreFold(_dbAll, favLine, favSide, favOo, tlO).filter(openlineQualifies);
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.z * b.lo / 100) - (a.z * a.lo / 100));
  return candidates[0];
}

const openlineDedup = new Dedup(14 * 24 * 60 * 60 * 1000); // 14 days — longer than OPENLINE_WINDOW_DAYS; backs up the store's `decided` flag

// "Opened @3.05 → now @2.90 (−4.9%)" — the backtest priced this signal at the
// OPENING price; the further the current price has fallen below it, the less
// of the measured edge is left.
function openingVsNowLine(openOdds, nowOdds) {
  const ch = (nowOdds / openOdds - 1) * 100;
  const tag = ch >= -0.5 ? '✅ at/above the opening price the backtest used'
    : ch >= -5 ? '⚠️ below opening — thinner edge than backtested'
    : '❌ well below opening — most of the backtested edge is gone';
  return `📉 Bet365 opened @${openOdds.toFixed(2)} → now @${nowOdds.toFixed(2)} (${ch >= 0 ? '+' : ''}${ch.toFixed(1)}%) ${tag}`;
}

async function runStrategyOpenline(match, ctx) {
  const { matchId, label, tier, liveMin, toKickoff } = ctx;

  if (!cfg.OPENLINE_ENABLED) return;
  if (!tierAllowed(tier, cfg.OPENLINE_TIER)) { flogv(liveMin, label, 'OPENLINE', `SKIP: tier=${tier} not in ${cfg.OPENLINE_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) { flog(liveMin, label, 'OPENLINE', 'SKIP: DB empty'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'OPENLINE', 'SKIP: no Bet365 odds'); return; }

  const matchCfg = buildCfgFromMatch(odds, {});
  if (!matchCfg) { flogv(liveMin, label, 'OPENLINE', 'SKIP: AH odds incomplete'); return; }

  // Record the opening snapshot the first time this match is seen with AH
  // prices. Never overwritten once set.
  if (!_openlineOpening[matchId]) {
    _openlineOpening[matchId] = {
      favLine: matchCfg.signals.favLine,
      favSide: matchCfg.signals.favSide,
      favOo:   matchCfg.signals.favSide === 'HOME' ? odds.ho_o : odds.ao_o,
      tlO:     odds.tl_o,
      capturedAt: new Date().toISOString(),
      kickoff_time: match.kickoff_time || null,
      firstScanOk: !_openlineFirstScan,
    };
    saveOpenlineOpening(_openlineOpening);
  }

  // One decision per match (first sight) — never re-checked closer to kick-off.
  const entry = _openlineOpening[matchId];
  if (entry.decided) { flogv(liveMin, label, 'OPENLINE', 'SKIP: already decided at first sight'); return; }
  if (toKickoff == null || toKickoff <= 0) { flogv(liveMin, label, 'OPENLINE', 'SKIP: no kickoff_time or already kicked off'); return; }
  const daysToKickoff = toKickoff / (24 * 60);
  const decide = () => { entry.decided = true; entry.decidedAt = new Date().toISOString(); saveOpenlineOpening(_openlineOpening); };
  if (_openlineFirstScan && !entry.firstScanOk && daysToKickoff < cfg.OPENLINE_RESTART_MIN_DAYS) {
    decide();
    flogv(liveMin, label, 'OPENLINE', `SKIP: first scan after start, ${daysToKickoff.toFixed(1)}d out — may have been listed before the restart`);
    return;
  }

  const x2 = match.x2_odds;
  // x2 *_c = Bet365's CURRENT 1X2 price, *_o = its OPENING price (checked
  // against the match page's tablematch1 rows 2026-10-04 — until then this
  // read *_o and called it "current").
  if (!x2 || (x2.home_c == null && x2.away_c == null)) { flogv(liveMin, label, 'OPENLINE', 'SKIP: no current 1X2 odds'); return; }

  // Bucket/bet pick is driven by the STORED opening snapshot (falls back to
  // this scan's own AH signals if a match somehow never got captured earlier —
  // shouldn't normally happen since capture above always runs first).
  const opening = _openlineOpening[matchId] || {
    favLine: matchCfg.signals.favLine,
    favSide: matchCfg.signals.favSide,
    favOo:   matchCfg.signals.favSide === 'HOME' ? odds.ho_o : odds.ao_o,
    tlO:     odds.tl_o,
  };
  const favLine = opening.favLine;
  const favSide = opening.favSide;

  const bet = openlineBet(favLine, favSide, opening.favOo, opening.tlO);
  if (!bet) { decide(); flogv(liveMin, label, 'OPENLINE', 'SKIP: no qualifying homeWinsFT/awayWinsFT pick (decided)'); return; }

  // The price actually checked/shown is whatever Bet365/asianbetsoccer is
  // CURRENTLY quoting at fire time (this scan) — not the opening price used
  // only to pick the bucket above.
  const marketOdds = bet.k === 'homeWinsFT' ? x2.home_c : x2.away_c;
  const openOdds   = bet.k === 'homeWinsFT' ? x2.home_o : x2.away_o;
  if (marketOdds == null) { flogv(liveMin, label, 'OPENLINE', `SKIP: no current price for ${bet.k}`); return; }
  // Gate on the conservative CI-lower min odds (bet.mo_lo), not the
  // winner's-curse-prone fair odds (bet.mo) — this is also what kellyLine()
  // sizes against, so the displayed target and the Kelly verdict always agree.
  if (marketOdds < bet.mo_lo) { decide(); flogv(liveMin, label, 'OPENLINE', `SKIP: current price @${marketOdds.toFixed(2)} below conservative min @${bet.mo_lo} for ${bet.k} (decided)`); return; }

  const dedupKey = `${matchId}:openline:${bet.k}`;
  if (openlineDedup.has(dedupKey)) { flogv(liveMin, label, 'OPENLINE', 'SKIP: already notified'); return; }

  const kickoffStr = match.kickoff_time
    ? new Date(match.kickoff_time).toLocaleString('it-IT', { timeZone: cfg.DISPLAY_TZ, weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
    : '—';
  const betLabel = bet.k === 'homeWinsFT' ? 'Home wins FT' : 'Away wins FT';
  const kellyLn = kellyLine(marketOdds, bet.lo, 2);
  const msg = buildMessage(
    'OPENLINE — opening-signal value',
    match,
    `Kickoff ${kickoffStr} (${daysToKickoff.toFixed(1)}d)`,
    [
      `🏷 ${esc(betLabel)}`,
      `📊 ${bet.p.toFixed(1)}% historically (n=${bet.n}, baseline ${bet.bl.toFixed(1)}%) — bucketed on opening odds`,
      `🎯 Conservative min odds: @${bet.mo_lo}`,
      `📖 Current Bet365 price: @${marketOdds.toFixed(2)}${marketOdds >= bet.mo_lo ? ' ✅' : ''}`,
      ...(openOdds > 1 ? [openingVsNowLine(openOdds, marketOdds)] : []),
      ...(kellyLn ? [kellyLn] : []),
    ]
  );
  await sendOrLog('OPENLINE', cfg.OPENLINE_ALERTS, msg, match);
  openlineDedup.mark(dedupKey);
  decide();
  flog(liveMin, label, 'OPENLINE', `ALERT: ${bet.k} n=${bet.n} z=${bet.z.toFixed(2)} edge=${(bet.lo - bet.bl).toFixed(1)}pp current=@${marketOdds.toFixed(2)} mo_lo=@${bet.mo_lo} tier=${tier} daysToKickoff=${daysToKickoff.toFixed(1)}`);

  if (verifiedGoodPrice(marketOdds, bet.mo_lo)) {
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: null,
      betKey: bet.k, betLabel,
      favSide, favLine, tlLine: opening.tlO,
      priceAtAlert: marketOdds, openPrice: openOdds ?? null, kickoff_time: match.kickoff_time || null,
      daysToKickoff: +daysToKickoff.toFixed(2),
      mo: bet.mo, mo_lo: bet.mo_lo, verified: true, minOdds: bet.mo_lo, pModel: bet.lo, sent: !!cfg.OPENLINE_ALERTS,
      strategy: 'OPENLINE', venue: 'soft', minute: null, ...(cfg.OPENLINE_ALERTS ? {} : { silent: true }),
      state: { score: null, redCards: 0, half: null },
    });
  } else {
    flogv(liveMin, label, 'OPENLINE', 'Not recorded to track record — current price does not clear the conservative min-odds.');
  }
}

// Separate scan loop from runScan() — OPENLINE reads a different botbot3
// endpoint (tablenext across day0..OPENLINE_WINDOW_DAYS, not just the live
// feed + day0 runScan already fetches) on its own coarser cadence (see
// config.js's OPENLINE_SCAN_INTERVAL_MINUTES), since new matches only enter
// this week-out window a handful of times a day.
async function runOpenlineScan() {
  if (!cfg.OPENLINE_ENABLED) return;
  console.log(`[${new Date().toISOString()}] OpenLine scanning (day0-${cfg.OPENLINE_WINDOW_DAYS})…`);
  let matches;
  try { matches = (await fetchOpenlineMatches(cfg.OPENLINE_WINDOW_DAYS)).matches; }
  catch (e) { console.error(`OpenLine fetch failed: ${e.message}`); return; }
  if (!matches.length) { console.log('OpenLine: no matches found.'); return; }

  for (const match of matches) {
    const ctx = matchContext(match);
    await runStrategyOpenline(match, ctx);
  }
  pruneOpenlineOpening();
  _openlineFirstScan = false;
  console.log(`OpenLine scan done — ${matches.length} matches checked.`);
}

// ── Strategy PRICEGAP — pre-match Bet365 ≥ X% above Sbobet fair, same line ─
// The web app's SCANNER tab as an alert (see telegram/pricegap.js and
// config.js's PRICEGAP_* block). Two scopes on their own crons:
//   near — kick-off within PRICEGAP_NEAR_HOURS (tablenext day0..day1), every minute by default;
//   far  — kick-off after that up to PRICEGAP_FAR_DAYS (day1..dayN), every 15 min by default.
// Bet365 + Sbobet fixtures are paired by match id (shared between the books' files).
// ── Strategy LIVEGAP — Bet365 in-play above Pinnacle live, same line ────────
// See telegram/livegap.js and config.js's LIVEGAP_* block. Runs every minute,
// right after the Pinnacle relay poll (so Pinnacle's lists are as fresh as
// they get), never overlapping itself.
const liveGapDedup = new Dedup(cfg.LIVEGAP_DEDUP_MIN * 60 * 1000);
const LIVEGAP_LOG_DIR = path.join(__dirname, 'data', 'livegap');
const _liveGapState = new Map(); // matchId → livegap.updateMatchState state
// Recorded/alerted matches waiting for a confirmed full-time score from the
// match page (livegap_result.js) — re-queued from the recordings on start-up.
const _liveGapPending = cfg.LIVEGAP_RECORD ? liveGapResult.recoverPending(LIVEGAP_LOG_DIR, Date.now()) : new Map();
const LIVEGAP_GONE_MS = 5 * 60000;
// LIVEMODEL shadow recorder (livemodel.js): its own log dir and result queue.
const LIVEMODEL_LOG_DIR = path.join(__dirname, 'data', 'livemodel');
const liveModelDedup = new Dedup(6 * 3600 * 1000); // one LIVEMODEL alert per match
const _liveModelPending = cfg.LIVEMODEL_RECORD ? liveGapResult.recoverPending(LIVEMODEL_LOG_DIR, Date.now()) : new Map();
// One match-page read serves both queues within 5 min.
const _resultCache = new Map();
const cachedResult = async id => {
  const c = _resultCache.get(id);
  if (c && Date.now() - c.at < 5 * 60000) return c.r;
  const r = await liveGapResult.fetchResult(id);
  _resultCache.set(id, { r, at: Date.now() });
  if (_resultCache.size > 500) _resultCache.delete(_resultCache.keys().next().value);
  return r;
};
// Overlap guards hold the start time of the running scan, not a flag: a scan
// stuck on a request that never returns (seen 2026-10-09 — every recorder
// stopped overnight while the server kept answering) would otherwise block
// every later scan until a restart. After SCAN_STUCK_MS a new scan starts
// anyway; the stuck one can no longer clear the guard (token check).
const LIVEGAP_STUCK_MS = 10 * 60000, PRICEGAP_STUCK_MS = 30 * 60000;
function takeGuard(holder, key, stuckMs, label) {
  const now = Date.now(), held = holder[key];
  if (held && now - held < stuckMs) return null;
  if (held) console.error(`${label}: previous scan running for ${Math.round((now - held) / 60000)} min — treating it as stuck and starting a new one`);
  holder[key] = now;
  return now;
}
const releaseGuard = (holder, key, token) => { if (holder[key] === token) holder[key] = 0; };
const _liveGapGuard = { scan: 0 };

async function runLiveGapScan() {
  if (!cfg.LIVEGAP_ENABLED) return;
  const token = takeGuard(_liveGapGuard, 'scan', LIVEGAP_STUCK_MS, 'LiveGap');
  if (!token) return;
  try {
    const now = Date.now();
    const [lm, b365] = await Promise.all([fetchLiveMatches(), fetchBet365LiveOddsMap()]);
    const live = (lm.matches || []).filter(m => m.minute);
    const pin = pinnRelay.relayPayload();
    const pinAgeS = pin.age?.markets;
    const sheets = pin.ok ? liveGap.pinnacleSheets(pin.markets, pin.matchups) : [];
    const minEdge = cfg.LIVEGAP_MIN_EDGE_PCT / 100, recMin = cfg.LIVEGAP_RECORD_MIN_PCT / 100;
    const rec = [], recModel = [];
    let withB365 = 0, paired = 0, alerts = 0, modelRows = 0;
    const seenIds = new Set();
    for (const match of live) {
      const ctx = matchContext(match);
      const id = ctx.matchId;
      seenIds.add(id);
      const sc = /^(\d+)-(\d+)$/.exec(String(match.score || ''));
      const score = sc ? { home: +sc[1], away: +sc[2] } : null;
      const odds = match.id ? b365.map.get(match.id) : null;
      if (odds) withB365++;
      const pm = odds && score ? liveGap.findPinnacle(sheets, match.home_team, match.away_team, score) : null;
      const s = liveGap.updateMatchState(_liveGapState, id, score, pm ? pm.red : null, now);
      s.lastSeen = now; s.lastScore = match.score; s.lastMinute = ctx.liveMin; s.label = ctx.label; s.missingSince = null; s.gone = false;
      if (s.recorded) liveGapResult.noteSeen(_liveGapPending, id, ctx.label, match.score, ctx.liveMin, now);
      // Stale Bet365 Live prices (from before a goal): their own contradictions, or
      // Bet365's live 1X2 far from Betfair's at the same score (oddsmonitor.js).
      const bfEv = cfg.ODDSMONITOR_ENABLED && odds && score && (oddsMon.ageS(now) ?? 1e9) <= cfg.ODDSMONITOR_MAX_AGE_S
        ? oddsMon.findEvent(oddsMon._st.events, match.home_team, match.away_team, score, match.league) : null;
      if (bfEv) _bfStats.paired++;
      const bfStale = bfEv ? oddsMon.staleVsBetfair(odds, bfEv, { maxRatio: cfg.ODDSMONITOR_STALE_RATIO }) : null;
      const stale = odds ? (liveModel.staleReason(odds, score, ctx.liveMin) || bfStale) : null;
      if (bfStale) { _bfStats.blocked++; _bfStats.last.unshift(`${new Date(now).toISOString().slice(0, 16)} ${ctx.label} ${match.minute} ${match.score}: ${bfStale}`); _bfStats.last.length = Math.min(_bfStats.last.length, 30); }
      // LIVEMODEL: Bet365 live price vs similar historical matches (records only).
      if (cfg.LIVEMODEL_RECORD && odds && score && _dbAll?.length) {
        try {
          const isHT = /HT/i.test(String(match.minute || ''));
          const htm = /^(\d+)-(\d+)$/.exec(String(match.ht_score || ''));
          const st = { minute: ctx.liveMin, isHT, score, ht: htm ? { home: +htm[1], away: +htm[2] } : null };
          const dist = liveModel.remainingDist(_dbAll, match.bet365_odds, st);
          if (stale) flogv(ctx.liveMin, ctx.label, 'LIVEMODEL', `stale Bet365 Live prices: ${stale}`);
          if (!dist.error) {
            const gr = pm ? liveGap.gapRows(odds, pm, { home: match.home_team, away: match.away_team }) : [];
            const last = s.modelLast || (s.modelLast = new Map());
            let logged = false;
            for (const r of liveModel.priceSides(dist, odds, score)) {
              // Above the threshold: when it first gets there, when Bet365's price or the
              // model's fair price moves, else every 5 min. Below: every 15 min (calibration).
              const L = last.get(r.key), hot = r.edge * 100 >= cfg.LIVEMODEL_RECORD_MIN_PCT;
              const due = !L || (hot ? (!L.hot || L.p !== r.price || Math.abs(r.fair / L.f - 1) > 0.02 || now - L.t >= 5 * 60000) : now - L.t >= 15 * 60000);
              if (!due) continue;
              last.set(r.key, { t: now, p: r.price, f: r.fair, hot }); logged = true;
              const pf = liveModel.pinnacleFairOf(gr, r);
              recModel.push({ t: now, id, min: ctx.liveMin, sc: match.score, ht: match.ht_score || null, k: r.key, mk: r.mk, side: r.side, line: r.line,
                p: r.price, f: +r.fair.toFixed(3), e: +(r.edge * 100).toFixed(2), se: +(r.se * 100).toFixed(2), ne: Math.round(dist.neff), lv: dist.level,
                pf: pf ? +pf.toFixed(3) : null, rc: pm ? pm.red : null, m: ctx.label, lg: match.league || '', ...(stale ? { st: 1 } : {}), ...(bfEv ? { bf: [bfEv.home_odd, bfEv.draw_odd, bfEv.away_odd] } : {}) });
            }
            if (logged) { s.modelRec = true; modelRows++; }
            // Alert: the first side of this match passing the gate (one per match).
            // Silent unless LIVEMODEL_ALERTS (since 2026-10-10): the would-be alert is still picked, logged and settled.
            if (!liveModelDedup.has(id) && !stale && now - s.changedAt >= cfg.LIVEMODEL_QUIET_MIN * 60000) {
              const o = { minEdge: cfg.LIVEMODEL_MIN_EDGE_PCT, maxEdge: cfg.LIVEMODEL_MAX_EDGE_PCT, useSe: cfg.LIVEMODEL_USE_SE, skipFrom: cfg.LIVEMODEL_SKIP_FROM_PCT, skipTo: cfg.LIVEMODEL_SKIP_TO_PCT,
                          minOdds: cfg.LIVEMODEL_MIN_ODDS, maxOdds: cfg.LIVEMODEL_MAX_ODDS, maxMinute: cfg.LIVEMODEL_MAX_MINUTE, kellyFraction: cfg.LIVEMODEL_KELLY_FRACTION, bankroll: cfg.LIVEMODEL_BANKROLL };
              const pick = liveModel.priceSides(dist, odds, score).filter(r => !liveModel.alertBlock(r, ctx.liveMin, o)).sort((a, b) => b.edge - a.edge)[0];
              if (pick) {
                liveModelDedup.mark(id);
                const pf = liveModel.pinnacleFairOf(gr, pick);
                const bfLine = bfEv ? `\n🔁 Betfair 1X2 now: ${bfEv.home_odd} / ${bfEv.draw_odd} / ${bfEv.away_odd} (${Math.round(bfEv.total_matched).toLocaleString('it-IT')} matched)` : '';
                if (cfg.LIVEMODEL_ALERTS) await sendTelegram(liveModel.formatAlert(match, match.minute ? String(match.minute).replace(/\\'/g, "'") : '', pick, dist, pf, esc, liveGap.betText, liveGap.kelly, o) + bfLine);
                recModel.push({ alert: { t: now, id, min: ctx.liveMin, sc: match.score, ht: match.ht_score || null, k: pick.key, mk: pick.mk, side: pick.side, line: pick.line,
                  p: pick.price, f: +pick.fair.toFixed(3), e: +(pick.edge * 100).toFixed(2), se: +(pick.se * 100).toFixed(2), ne: Math.round(dist.neff), pf: pf ? +pf.toFixed(3) : null,
                  mo: +liveModel.minPrice(pick, o).toFixed(3), m: ctx.label, lg: match.league || '', ...(bfEv ? { bf: [bfEv.home_odd, bfEv.draw_odd, bfEv.away_odd] } : {}), ...(cfg.LIVEMODEL_ALERTS ? {} : { silent: true }) } });
                flog(ctx.liveMin, ctx.label, 'LIVEMODEL', `${cfg.LIVEMODEL_ALERTS ? 'ALERT' : 'SILENT (not sent)'}: ${pick.key} @${pick.price} fair ${pick.fair.toFixed(2)} (+${(pick.edge * 100).toFixed(1)}% ±${(pick.se * 100).toFixed(1)})`);
              }
            }
          }
        } catch (e) { console.error(`LiveModel ${ctx.label}: ${e.message}`); }
      }
      if (s.modelRec) liveGapResult.noteSeen(_liveModelPending, id, ctx.label, match.score, ctx.liveMin, now);
      if (!pm) continue;
      paired++;
      const rows = liveGap.gapRows(odds, pm, { home: match.home_team, away: match.away_team });
      liveGap.trackGaps(s, rows, minEdge, now, 2.5 * 60000);

      // Recorder: follow a match for 15 min after it last showed a gap ≥ the floor.
      if (rows.some(r => r.edge >= recMin)) s.recordUntil = now + 15 * 60000;
      if (cfg.LIVEGAP_RECORD && s.recordUntil >= now) {
        if (!s.recorded) liveGapResult.noteSeen(_liveGapPending, id, ctx.label, match.score, ctx.liveMin, now);
        s.recorded = true;
        for (const r of rows) rec.push(liveGap.recordRow(now, match, ctx.liveMin, r, pinAgeS));
      }

      if (!tierAllowed(ctx.tier, cfg.LIVEGAP_TIER)) continue;
      if (stale) continue; // Bet365 Live price from before a goal
      const opts = { minEdge, maxEdge: cfg.LIVEGAP_MAX_EDGE_PCT / 100, minOdds: cfg.LIVEGAP_MIN_ODDS, maxOdds: cfg.LIVEGAP_MAX_ODDS, minScans: cfg.LIVEGAP_MIN_SCANS, quietMs: cfg.LIVEGAP_QUIET_MIN * 60000,
                     maxMinute: cfg.LIVEGAP_MAX_MINUTE, pinAgeS, maxPinAgeS: cfg.LIVEGAP_MAX_PIN_AGE_S };
      const send = [];
      for (const r of rows) {
        const why = liveGap.blockReason(r, s, ctx.liveMin, now, opts);
        if (why) { if (r.edge >= minEdge) flogv(ctx.liveMin, ctx.label, 'LIVEGAP', `SKIP ${r.label} +${(r.edge * 100).toFixed(1)}%: ${why}`); continue; }
        const dk = `${id}:livegap:${r.key}`;
        if (liveGapDedup.has(dk)) continue;
        send.push(r); liveGapDedup.mark(dk);
      }
      if (!send.length) continue;
      // Silent unless LIVEGAP_ALERTS: the would-be alert is still logged and settled.
      if (cfg.LIVEGAP_ALERTS) await sendTelegram(liveGap.formatAlert(match, match.minute ? String(match.minute).replace(/\\'/g, "'") : '', send, pinAgeS, esc,
        { threshold: cfg.LIVEGAP_MIN_EDGE_PCT, kellyFraction: cfg.LIVEGAP_KELLY_FRACTION, bankroll: cfg.LIVEGAP_BANKROLL }));
      alerts += send.length;
      // Log what was sent, so livegap_report.js can settle the alerts themselves
      // (price shown and the "bet at X or higher" minimum).
      for (const r of send) rec.push({ alert: { ...liveGap.recordRow(now, match, ctx.liveMin, r, pinAgeS), mo: +(r.fair * (1 + cfg.LIVEGAP_MIN_EDGE_PCT / 100)).toFixed(3), ...(cfg.LIVEGAP_ALERTS ? {} : { silent: true }) } });
      flog(ctx.liveMin, ctx.label, 'LIVEGAP', `${cfg.LIVEGAP_ALERTS ? 'ALERT' : 'SILENT (not sent)'}: ${send.map(r => `${r.label} @${r.price} vs fair ${r.fair.toFixed(2)} (+${(r.edge * 100).toFixed(1)}%)`).join('; ')} · Pinnacle ${Math.round(pinAgeS)} s old`);
    }
    // Recorded matches that left the live list. Not a result — botbot3
    // blackouts (every feed empty for ~1 min) and extra time also drop a
    // match — so a match only counts as gone after LIVEGAP_GONE_MS missing
    // while other matches are listed, and is tracked again if it comes back.
    // Gone = its match page is checked for a confirmed result (below).
    const othersListed = live.length >= 3;
    for (const [id, s] of _liveGapState) {
      if (seenIds.has(id)) continue;
      if (othersListed && s.missingSince == null) s.missingSince = now;
      if ((s.recorded || s.modelRec) && othersListed && s.missingSince != null && now - s.missingSince >= LIVEGAP_GONE_MS && !s.gone) {
        s.gone = true;
        const gone = { t: now, id, gone: s.lastScore, min: s.lastMinute, m: s.label };
        if (s.recorded) { liveGapResult.markGone(_liveGapPending, id, now); rec.push(gone); }
        if (s.modelRec) { liveGapResult.markGone(_liveModelPending, id, now); recModel.push(gone); }
      }
      if (now - (s.lastSeen || 0) > 2 * 3600000) _liveGapState.delete(id);
    }
    // Confirmed full-time scores from the match pages (the only thing settled on).
    if (cfg.LIVEGAP_RECORD && _liveGapPending.size) {
      const done = await liveGapResult.settleDue(_liveGapPending, now, cachedResult);
      for (const l of done) console.log(`[${new Date(now).toISOString()}] LiveGap result: ${l.m} ${l.res != null ? `FT ${l.res}${l.et ? ` (extra time; 90' ${l.reg ?? 'unknown'})` : ''}` : `no result found (${l.status})`}`);
      rec.push(...done);
    }
    if (cfg.LIVEMODEL_RECORD && _liveModelPending.size) recModel.push(...await liveGapResult.settleDue(_liveModelPending, now, cachedResult));
    if (cfg.LIVEMODEL_RECORD && recModel.length) liveGap.appendRecords(LIVEMODEL_LOG_DIR, now, recModel);
    if (cfg.LIVEGAP_RECORD) liveGap.appendRecords(LIVEGAP_LOG_DIR, now, [{ hb: { t: now, live: live.length, withB365, paired, pinAge: pinAgeS ?? null, alerts } }, ...rec]);
    if (alerts || (now / 60000 | 0) % 10 === 0) console.log(`[${new Date(now).toISOString()}] LiveGap: ${live.length} live · ${withB365} with Bet365 live prices · ${paired} paired with Pinnacle (${pinAgeS != null ? Math.round(pinAgeS) + ' s old' : 'no Pinnacle data'}) · ${alerts} alert(s)${cfg.LIVEMODEL_RECORD ? ` · LiveModel: ${modelRows} match(es) recorded, ${_liveModelPending.size} awaiting FT` : ''}`);
  } catch (e) {
    console.error('LiveGap scan error:', e.message);
  } finally {
    releaseGuard(_liveGapGuard, 'scan', token);
  }
}

// PRICEGAP + OPENWATCH dedup (24 h per match+market+side+line), price-aware since 2026-12-31 (user:
// "if I couldn't bet it, alert it again with a new gap"): the same bet alerts again once its price has
// changed by ≥ PRICEGAP_REALERT_STEP since the last alert, ≥ PRICEGAP_REALERT_MIN minutes later, still
// clearing the edge, at most PRICEGAP_REALERT_MAX extra times. A gap on another line is a new key anyway.
class PriceDedup {
  constructor(ttlMs) { this._map = new Map(); this._ttl = ttlMs; }
  last(key, now = Date.now()) {
    const e = this._map.get(key);
    if (e && now - e.first > this._ttl) { this._map.delete(key); return null; }
    return e || null;
  }
  has(key, price, now = Date.now()) {
    const e = this.last(key, now);
    if (!e) return false;
    if (price == null || e.n > cfg.PRICEGAP_REALERT_MAX) return true;
    return !(Math.abs(price - e.price) >= cfg.PRICEGAP_REALERT_STEP - 1e-9 && now - e.t >= cfg.PRICEGAP_REALERT_MIN * 60000);
  }
  mark(key, price, now = Date.now()) {
    const e = this.last(key, now);
    this._map.set(key, e ? { first: e.first, t: now, price, n: e.n + 1 } : { first: now, t: now, price, n: 1 });
    if (this._map.size > 50000) for (const [k, v] of this._map) if (now - v.first > this._ttl) this._map.delete(k);
  }
}
const priceGapDedup = new PriceDedup(24 * 60 * 60 * 1000);
// Feedback buttons (feedback.js): ✅ / ❌ / 🚫 per bet under PRICEGAP / OPENWATCH alerts.
async function sendGapAlert(text, strategy, match, gaps, now) {
  if (!cfg.FEEDBACK_ENABLED) { await sendTelegram(text); return null; }
  const code = feedback.newCode(now);
  const msg = await sendTelegram(text, { reply_markup: feedback.keyboard(code, gaps.length) });
  feedback.register(code, msg, {
    strategy, id: match.id, m: `${match.home_team} v ${match.away_team}`, lg: match.league || '',
    ko: match.kickoff_time ? Date.parse(match.kickoff_time) : null,
    bets: gaps.map(r => ({ mk: r.market, side: r.side, line: r.line, label: r.label, p: r.price,
      mo: +(r.fair * (1 + (strategy === 'OPENWATCH' ? cfg.OPENWATCH_ALERT_MIN_PCT : cfg.PRICEGAP_MIN_EDGE_PCT) / 100)).toFixed(3),
      ref: r.ref || null, a7: r._v7 ? r._v7.ageS ?? null : null, re: r._re || 0, vD: r._vD ? r._vD.st : null })),
  }, now);
  for (const r of gaps) r._fb = code;
  return code;
}
// Before sending: tag rows that repeat an earlier alert with the price it was sent at.
function tagRealert(key, r) { const e = priceGapDedup.last(key); if (e) { r._prev = e.price; r._re = e.n; } }
const PRICEGAP_LOG_DIR = path.join(__dirname, 'data', 'pricegap');
const _priceGapRunning = { near: 0, far: 0 };

// CROSSMARKET shadow recorder (crossmarket.js): Bet365's AH vs its own 1X2 +
// goal line (and back), same-moment prices from the same tablenext files this
// scan already reads — no extra requests. Never alerts.
const CROSSMARKET_LOG_DIR = path.join(__dirname, 'data', 'crossmarket');
const _crossPending = cfg.CROSSMARKET_RECORD ? crossMarket.recoverPending(CROSSMARKET_LOG_DIR) : new Map();
const _crossLast = new Map(); // `${id}|${k}` → { t, p, f }
function crossMarketRows(match, ctx, now) {
  if (!cfg.CROSSMARKET_RECORD || !match.id || !match.kickoff_time) return [];
  const koMs = Date.parse(match.kickoff_time);
  if (!isFinite(koMs)) return [];
  let rows;
  try { rows = crossMarket.analyse(match.odds, match.x2_odds); } catch (e) { return []; }
  const out = [];
  const closing = ctx.toKickoff <= 30;
  for (const r of rows) {
    const key = `${match.id}|${r.ty}|${r.mk}|${r.side}|${r.line ?? ''}`, L = _crossLast.get(key);
    const hot = r.edge * 100 >= cfg.CROSSMARKET_RECORD_MIN_PCT;
    // Hot sides when first seen, when the price/line or fair (> 1%) moves, else
    // hourly; every side every 6 h and once in the last 30 min (closing snapshot).
    const due = !L || (closing && !L.closing) || (hot && (!L.hot || L.p !== r.price || Math.abs(r.fair / L.f - 1) > 0.01 || now - L.t >= 3600000)) || now - L.t >= 6 * 3600000;
    if (!due) continue;
    _crossLast.set(key, { t: now, p: r.price, f: r.fair, hot, closing: closing || L?.closing });
    out.push({ ...crossMarket.recordRow(now, match, koMs, r), cl: closing });
  }
  if (_crossLast.size > 60000) for (const [k, v] of _crossLast) if (now - v.t > 9 * 86400000) _crossLast.delete(k);
  if (out.length) crossMarket.queue(_crossPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
  return out;
}

// PRICEGAP alert tracking: alerts sent, their closing snapshot, FT results.
const PRICEGAP_BETS_DIR = path.join(__dirname, 'data', 'pricegap_bets');
const _pgPending = cfg.PRICEGAP_TRACK ? crossMarket.recoverPending(PRICEGAP_BETS_DIR) : new Map();
const _pgAlerted = new Map(); // `${id}|${market}|${side}|${line}` (PRICEGAP's own row key) → { koMs, cl, row }
(function recoverPgAlerted() {
  if (!cfg.PRICEGAP_TRACK || !fs.existsSync(PRICEGAP_BETS_DIR)) return;
  const now = Date.now(), seen = new Map();
  for (const f of fs.readdirSync(PRICEGAP_BETS_DIR).filter(f => f.endsWith('.jsonl')).sort().slice(-9)) {
    for (const line of fs.readFileSync(path.join(PRICEGAP_BETS_DIR, f), 'utf8').split('\n')) {
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o.ev === 'alert' && o.ko > now) seen.set(o.pk, { koMs: o.ko, cl: false, row: o });
      else if (o.ev === 'cl' && seen.has(o.pk)) seen.get(o.pk).cl = true;
      else if (o.ev === 'nx' && seen.has(o.pk)) seen.get(o.pk).nx = true;
    }
  }
  for (const [k, v] of seen) _pgAlerted.set(k, v);
})();
const pgRowKey = (id, r) => `${id}|${r.market}|${r.side}|${r.line}`;
const sevenM = require('./sevenm');
const diretta = require('./diretta');
const scores365 = require('./scores365');

// bet365.it check (DIRETTA_CHECK, diretta.js): bet365.it's own price for the
// alert's exact market on Diretta.it. Below the minimum / line not quoted →
// blocked (onBlock logs it); bet365.it lists nothing for the match (Italy's
// approved events) → blocked when DIRETTA_BLOCK_OFF; found → sent at
// bet365.it's price; not found / unreachable → sent as before.
const direttaBlocks = v => v.st === 'lower' || v.st === 'line' || (v.st === 'off' && cfg.DIRETTA_BLOCK_OFF);
async function direttaFilter(match, gaps, moOf, now, keyOf, onBlock) {
  if (!cfg.DIRETTA_CHECK) return gaps;
  const keep = [];
  for (const r of gaps) {
    if (r.market !== 'AH' && r.market !== 'OU') { keep.push(r); continue; }
    const bk = `D|${keyOf(r)}`, seen = _pg7Block.get(bk);
    if (seen && now - seen < 10 * 60000) continue;
    const v = await diretta.checkGap(match, r, moOf(r), { tol: cfg.PRICEGAP_7M_TOL });
    diretta.count(v.st); r._vD = v;
    if (direttaBlocks(v)) { _pg7Block.set(bk, now); onBlock(r, v); continue; }
    if (v.pD) { if (r._pFeed == null) r._pFeed = r.price; r.price = v.pD; r.edge = v.pD / r.fair - 1; }
    keep.push(r);
  }
  return keep;
}
// 365Scores check (scores365.js, since 2027-01-02): 7msport's Bet365 1X2 for the match vs 365Scores'
// Bet365 1X2 — apart by more than S365_TOL → 7msport missed a Bet365 move on this match, so every
// gap of the match is blocked (onBlock per row). Not found / unreachable / no 1X2 → sent as before.
async function s365Filter(match, gaps, now, onBlock) {
  if (!cfg.S365_CHECK || !gaps.length) return gaps;
  const bk = `S365|${match.id}`, seen = _pg7Block.get(bk);
  if (seen && now - seen < 10 * 60000) return [];
  const v = await scores365.checkMatch(match, { tol: cfg.S365_TOL });
  scores365.count(v.st);
  for (const r of gaps) r._v365 = v;
  if (v.st !== 'stale') return gaps;
  _pg7Block.set(bk, now);
  for (const r of gaps) onBlock(r, v);
  return [];
}
const v365Fields = r => (r._v365 ? { v365: r._v365.st, ...(r._v365.d != null ? { d365: r._v365.d } : {}), ...(r._v365.p365 ? { p365: r._v365.p365 } : {}) } : {});
const s365Note = v => `7msport 1X2 ${v.p365 ? `vs 365Scores ${v.p365.join('/')}` : ''} (apart ${(v.d * 100).toFixed(1)}%)`;
const vDFields = r => (r._vD ? { vD: r._vD.st, pD: r._vD.pD ?? null, ...(r._pFeed ? { pf: r._pFeed } : {}) } : {});
const direttaNote = v => `bet365.it ${v.st === 'line' ? `doesn't quote that line${v.lines?.length ? ` (has ${v.lines.join(', ')})` : ''}` : v.st === 'off' ? 'does not offer this match' : `@${v.pD}`}`;
const _pg7Block = new Map(); // gap key → time 7msport last blocked it (re-checked after 10 min)
const _pgStreak = new Map(); // `${scope}|${pk}` → { n, first, last }: consecutive scans a side stayed ≥ the alert edge
const pgBetRow = (t, ev, match, koMs, r, extra = {}) => ({
  t, ev, id: match.id, ko: koMs, kmin: Math.round((koMs - t) / 60000), pk: pgRowKey(match.id, r),
  k: `${r.market}|${r.side}|${r.line ?? ''}`, mk: r.market === 'X12' ? '1X2' : r.market, side: r.side,
  line: r.market === 'AH' && r.side === 'away' ? -r.line : r.line, // the side's own line (settlement)
  p: r.price, f: +r.fair.toFixed(3), e: +(r.edge * 100).toFixed(2), u: r.unmoved ? 1 : 0, sc: '0-0',
  ref: r.ref || 'sbo', // reference book: Sbobet, or Pinnacle (PRICEGAP_PINNACLE)
  m: `${match.home_team} v ${match.away_team}`, lg: match.league || '', ...extra,
});

// PINNGAP shadow recorder (pinngap.js) — Pinnacle pre-match lists from pinnacle_relay.js.
const PINNGAP_LOG_DIR = path.join(__dirname, 'data', 'pinngap');
const _pinnPending = cfg.PINNGAP_RECORD ? crossMarket.recoverPending(PINNGAP_LOG_DIR) : new Map();
const _pinnState = new Map();
let _pinnIdx = { src: null, idx: null };
function pinnIndex() {
  const pp = pinnRelay.prematchPayload();
  if (!pp.ok) return { idx: null, age: null };
  if (_pinnIdx.src !== pp.markets) _pinnIdx = { src: pp.markets, idx: pinnGap.prematchIndex(pp.markets, pp.matchups) };
  return { idx: _pinnIdx.idx, age: pp.age };
}

// OPENWATCH shadow recorder (openwatch.js): Bet365 pre-match vs the predicted Pinnacle close.
const OPENWATCH_LOG_DIR = path.join(__dirname, 'data', 'openwatch');
const _owPending = cfg.OPENWATCH_RECORD ? crossMarket.recoverPending(OPENWATCH_LOG_DIR) : new Map();
const _owState = new Map();
const _owStreak = new Map(); // `${scope}|${id}|${key}` → { n, first, last }: consecutive scans a side stayed ≥ the alert edge
let _owAlerts = 0;
// OPENWATCH exchange leg: Betfair 1X2 back (net of commission) vs the same predicted close.
const OPENWATCH_BF_LOG_DIR = path.join(__dirname, 'data', 'openwatch_bf');
const _owBfPending = cfg.OPENWATCH_BF_RECORD ? crossMarket.recoverPending(OPENWATCH_BF_LOG_DIR) : new Map();
const _owBfState = new Map();
// OPENWATCH Bet365 1X2 leg: Bet365's current 1X2 vs the same predicted close.
const OPENWATCH_X12_LOG_DIR = path.join(__dirname, 'data', 'openwatch_x12');
const _owX12Pending = cfg.OPENWATCH_X12_RECORD ? crossMarket.recoverPending(OPENWATCH_X12_LOG_DIR) : new Map();
const _owX12State = new Map();

// Alert gate: the old feed needed the gap on N consecutive scans (it could be a refresh behind
// Bet365); 7msport prices carry Bet365's own change time, so there the price must have stood
// unchanged for PRICEGAP_7M_MIN_AGE_S instead (sevenm_feed.js's odds_t) — but no longer than
// PRICEGAP_7M_MAX_AGE_S: 7msport stops refreshing Bet365 on some matches, and a frozen copy looks like a gap.
function price7mAgeS(match, r, now) {
  const t = match.odds_t && match.odds_t[r.market === 'AH' ? 'AH' : r.market === 'X12' ? 'X12' : 'OU'];
  return t ? Math.round((now - t) / 1000) : null;
}
function gateOk(match, r, now, minScans) {
  if (cfg.PRICEGAP_SKIP_LEAGUES && new RegExp(cfg.PRICEGAP_SKIP_LEAGUES, 'i').test(match.league || '')) return false;
  if (match.src !== '7m') return r._scans >= minScans;
  const age = price7mAgeS(match, r, now);
  return age != null && age >= cfg.PRICEGAP_7M_MIN_AGE_S && (!cfg.PRICEGAP_7M_MAX_AGE_S || age <= cfg.PRICEGAP_7M_MAX_AGE_S);
}

// OPENWATCH alert: sides ≥ OPENWATCH_ALERT_MIN_PCT on OPENWATCH_ALERT_MIN_SCANS
// consecutive scans of this scope (7msport feed: price unchanged ≥ PRICEGAP_7M_MIN_AGE_S), not alerted in 24 h by OPENWATCH or PRICEGAP,
// checked on 7msport like PRICEGAP. Returns the rows to log (alert / blk7).
// rows = ow.rows (AH / goal line) or the Bet365 1X2 leg (x12Rows, since 2027-01-02); pending = the
// settlement queue of the recorder the rows are logged to.
async function openWatchAlert(match, ctx, ow, now, scope, koMs, pinAge, rows = ow.rows, pending = _owPending) {
  const out = [], intervalMs = (scope === 'near' ? cfg.PRICEGAP_SCAN_INTERVAL_MINUTES : cfg.PRICEGAP_FAR_SCAN_INTERVAL_MINUTES) * 60000;
  const teams = { home: match.home_team, away: match.away_team };
  const dkey = r => `${match.id}:${r.market}:${r.side}:${r.line}`;
  let gaps = [];
  for (const o of rows) {
    if (!(o.edge * 100 >= cfg.OPENWATCH_ALERT_MIN_PCT && o.edge * 100 < cfg.OPENWATCH_ALERT_MAX_PCT)) continue;
    if (!openWatch.alertTimeOk(ctx.toKickoff / 60, o.edge * 100, { minHours: cfg.OPENWATCH_ALERT_MIN_HOURS, midHours: cfg.OPENWATCH_ALERT_MID_HOURS, midEdgePct: cfg.OPENWATCH_ALERT_MID_EDGE_PCT })) continue;
    const sk = `${scope}|${match.id}|${o.key}`;
    let st = _owStreak.get(sk);
    if (st && now - st.last <= 2.5 * Math.max(intervalMs, match._refreshMs || 0)) st.n++; else st = { n: 1, first: now };
    st.last = now; _owStreak.set(sk, st);
    const r = openWatch.toAlertRow(o, teams, priceGap.fmtLine);
    r._scans = st.n; r._first = st.first;
    if (gateOk(match, r, now, cfg.OPENWATCH_ALERT_MIN_SCANS) && !priceGapDedup.has(dkey(r), r.price, now)) gaps.push(r);
  }
  if (_owStreak.size > 20000) for (const [k, v] of _owStreak) if (now - v.last > 3600000) _owStreak.delete(k);
  if (!gaps.length) return out;
  const moOf = r => r.fair * (1 + cfg.OPENWATCH_ALERT_MIN_PCT / 100);
  const row = (ev, r, extra, extra2) => ({ ...pinnGap.recordRow(now, match, koMs, { ev, r: r._ow }, pinAge), op: r._ow.op ? 1 : 0, hs: ow.pred.hs ? 1 : 0, mo: +moOf(r).toFixed(3), scans: r._scans, first: r._first, ...extra, ...extra2 });
  if (cfg.PRICEGAP_7M && match.src === '7m') for (const r of gaps) r._v7 = { st: 'src', p7: r.price, ageS: price7mAgeS(match, r, now) };
  else if (cfg.PRICEGAP_7M) {
    const keep = [];
    for (const r of gaps) {
      const bk = `ow|${dkey(r)}`, seen = _pg7Block.get(bk);
      if (seen && now - seen < 10 * 60000) continue;
      const v = await sevenM.checkGap(match, r, moOf(r), { tol: cfg.PRICEGAP_7M_TOL });
      sevenM.count(v.st); r._v7 = v;
      if (v.st === 'line' || v.st === 'lower') {
        _pg7Block.set(bk, now);
        flog(null, ctx.label, 'OPENWATCH', `blocked by 7msport (${v.st}): ${r.label} @${r.price}`);
        out.push(row('blk7', r, { v7: v.st, p7: v.p7 ?? null, line7: v.line7 ?? null, a7: v.ageS ?? null }));
        continue;
      }
      if (v.st === 'adj') { r._pFeed = r.price; r.price = v.p7; r.edge = v.p7 / r.fair - 1; r._ow = { ...r._ow, price: v.p7, edge: r.edge }; }
      keep.push(r);
    }
    gaps = keep;
    if (!gaps.length) return out;
  }
  gaps = await s365Filter(match, gaps, now, (r, v) => {
    flog(null, ctx.label, 'OPENWATCH', `blocked by 365Scores (7msport behind Bet365): ${r.label} @${r.price} — ${s365Note(v)}`);
    out.push(row('blk365', r, v365Fields(r), r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null } : {}));
  });
  if (!gaps.length) return out;
  gaps = await direttaFilter(match, gaps, moOf, now, r => `ow|${dkey(r)}`, (r, v) => {
    flog(null, ctx.label, 'OPENWATCH', `blocked by bet365.it (${v.st}): ${r.label} @${r.price} — ${direttaNote(v)}`);
    out.push(row('blkD', r, vDFields(r), r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null } : {}));
  });
  if (!gaps.length) return out;
  gaps.sort((a, b) => b.edge - a.edge);
  for (const r of gaps) { tagRealert(dkey(r), r); priceGapDedup.mark(dkey(r), r.price, now); }
  flog(null, ctx.label, 'OPENWATCH', gaps.map(r => `${r.label} @${r.price} fair ${r.fair.toFixed(2)} +${(r.edge * 100).toFixed(1)}%`).join(' | '));
  await sendGapAlert(priceGap.formatAlert(match, gaps, ctx.toKickoff, esc, {
    header: gaps[0].market === 'X12' ? '🟠 <b>OPENWATCH 1X2</b>' : '🟣 <b>OPENWATCH</b>', edgeNote: 'vs the predicted close', threshold: cfg.OPENWATCH_ALERT_MIN_PCT,
    kellyFraction: cfg.PRICEGAP_KELLY_FRACTION, bankroll: cfg.PRICEGAP_BANKROLL, appUrl: cfg.APP_URL, displayTz: cfg.DISPLAY_TZ,
  }), 'OPENWATCH', match, gaps, now);
  _owAlerts++;
  for (const r of gaps) out.push(row('alert', r, { ...(r._re ? { re: r._re, pp: r._prev } : {}), ...(r._fb ? { fb: r._fb } : {}), ...vDFields(r), ...v365Fields(r) }, r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null, ...(r._pFeed ? { pf: r._pFeed } : {}) } : {}));
  crossMarket.queue(pending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
  return out;
}

// BFPORT paper portfolio (bfport.js): Betfair 1X2 back (oddsmonitor) net of
// commission vs Pinnacle's pre-match fair; one paper bet per fixture.
const BFPORT_LOG_DIR = path.join(__dirname, 'data', 'bfport');
const _bfPending = cfg.BFPORT_RECORD ? crossMarket.recoverPending(BFPORT_LOG_DIR) : new Map();
const _bf = (() => {
  const st = { last: new Map(), cl: new Set(), betIds: new Set(), bets: [], fin: new Map(), scalp: new Map() };
  if (!cfg.BFPORT_RECORD) return st;
  try {
    const d = require('./bfport_report').load(BFPORT_LOG_DIR);
    if (d) { st.bets = d.bets; st.fin = d.fin; for (const b of d.bets) st.betIds.add(b.id); for (const o of d.rows) if (o.ev === 'cl') st.cl.add(o.id); }
  } catch (e) { console.error(`BFPORT: could not read past records (${e.message})`); }
  return st;
})();
const bfOpts = () => ({ minEdge: cfg.BFPORT_MIN_EDGE_PCT, maxEdge: cfg.BFPORT_MAX_EDGE_PCT, minOdds: cfg.BFPORT_MIN_ODDS, maxOdds: cfg.BFPORT_MAX_ODDS,
  minMatched: cfg.BFPORT_MIN_MATCHED, maxBook: cfg.BFPORT_MAX_BOOK, maxPinAge: cfg.BFPORT_MAX_PIN_AGE_S, kellyFraction: cfg.BFPORT_KELLY_FRACTION, maxStakePct: cfg.BFPORT_MAX_STAKE_PCT });
// Rows to log for one Bet365 fixture; null when it isn't paired with both Pinnacle and Betfair.
function bfPortRows(match, ctx, now, pin) {
  const koMs = Date.parse(match.kickoff_time || '');
  if (!match.id || !isFinite(koMs) || !pin.idx) return null;
  const pm = pinnGap.findPrematch(pin.idx, match.home_team, match.away_team, koMs, match.league);
  const ev = pm && bfPort.findPrematchEvent(oddsMon._st.events, match.home_team, match.away_team, koMs, match.league);
  if (!ev) return null;
  const rows = bfPort.sideRows(ev, pm, cfg.BFPORT_COMMISSION);
  if (!rows.length) return null;
  const o = bfOpts(), out = [];
  const closing = ctx.toKickoff <= 30 && !_bf.cl.has(match.id);
  if (closing) _bf.cl.add(match.id);
  for (const r of rows) {
    const ok = !bfPort.blockReason(r, ctx.toKickoff, pin.age, { ...o, minEdge: -1e9 });
    if (closing) out.push(bfPort.recordRow(now, 'cl', match, koMs, r, pin.age, match.x2_odds));
    const key = `${match.id}|${r.key}`, L = _bf.last.get(key);
    if (r.edge >= 0.01 && (!L || L.bf !== r.bf || Math.abs(r.fair / L.f - 1) > 0.01 || now - L.t >= 30 * 60000)) {
      _bf.last.set(key, { t: now, bf: r.bf, f: r.fair });
      out.push(bfPort.recordRow(now, 'c', match, koMs, r, pin.age, match.x2_odds, { ok }));
    }
  }
  if (cfg.BFPORT_SCALP) {
    for (const e of bfPort.scalpTrack(_bf.scalp, match.id, rows, now, ctx.toKickoff, { minPct: cfg.BFPORT_SCALP_MIN_PCT, commission: cfg.BFPORT_COMMISSION, extra: { tier: classifyLeague(match.league || '') } }))
      out.push({ t: now, ...e, id: match.id, ko: koMs, pa: pin.age == null ? null : Math.round(pin.age), m: `${match.home_team} v ${match.away_team}`, lg: match.league || '' });
    if (_bf.scalp.size > 20000) for (const [k, v] of _bf.scalp) if (now - v.t > 2 * 86400000) _bf.scalp.delete(k);
  }
  if (!_bf.betIds.has(match.id)) {
    const pick = rows.filter(r => !bfPort.blockReason(r, ctx.toKickoff, pin.age, o)).sort((a, b) => b.edge - a.edge)[0];
    if (pick) {
      const bank = bfPort.bankrollOf(cfg.BFPORT_START_BANKROLL, _bf.bets, _bf.fin);
      const stake = +(bfPort.stakeFrac(pick, o) * bank).toFixed(2);
      if (stake > 0) {
        const b = bfPort.recordRow(now, 'bet', match, koMs, pick, pin.age, match.x2_odds, { stake, bank: +bank.toFixed(2) });
        _bf.bets.push(b); _bf.betIds.add(match.id); out.push(b);
      }
    }
  }
  if (_bf.last.size > 50000) for (const [k, v] of _bf.last) if (now - v.t > 2 * 86400000) _bf.last.delete(k);
  if (out.length) crossMarket.queue(_bfPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
  return out;
}

async function runPriceGapScan(scope = 'near') {
  if (!cfg.PRICEGAP_ENABLED) return;
  const token = takeGuard(_priceGapRunning, scope, PRICEGAP_STUCK_MS, `PriceGap(${scope})`);
  if (!token) return;
  try {
    const nearMin = cfg.PRICEGAP_NEAR_HOURS * 60;
    const [fromDay, toDay, koMin, koMax] = scope === 'near'
      ? [0, Math.max(0, Math.ceil(cfg.PRICEGAP_NEAR_HOURS / 24)), 0, nearMin]
      : [Math.max(1, Math.floor(cfg.PRICEGAP_NEAR_HOURS / 24)), cfg.PRICEGAP_FAR_DAYS, nearMin, (cfg.PRICEGAP_FAR_DAYS + 1) * 1440];
    let b365, sbo, feedStats = null;
    if (cfg.PRICE_FEED === '7m') {
      // 7msport (sevenm_feed.js): only the matches due a read this scan come back.
      try {
        const r = await sevenFeed.scan(koMin, koMax, Date.now(), { maxReq: scope === 'near' ? cfg.SEVENM_FEED_MAX_REQ : cfg.SEVENM_FEED_FAR_MAX_REQ });
        b365 = { matches: r.matches }; sbo = { matches: r.sboMatches }; feedStats = r.stats;
      } catch (e) { console.error(`PriceGap(${scope}) 7msport feed failed: ${e.message}`); return; }
    } else {
      try {
        [b365, sbo] = await Promise.all([fetchTablenextDays('bet365', fromDay, toDay), fetchTablenextDays('sbobet', fromDay, toDay)]);
      } catch (e) { console.error(`PriceGap(${scope}) fetch failed: ${e.message}`); return; }
    }
    const sboById = new Map(sbo.matches.filter(m => m.id).map(m => [m.id, m]));
    const now = Date.now();
    let compared = 0, alerts = 0;
    const record = [];
    const crossRec = [], pgRec = [], pinnRec = [];
    const pin = cfg.PINNGAP_RECORD || cfg.BFPORT_RECORD || cfg.OPENWATCH_RECORD || cfg.PRICEGAP_PINNACLE ? pinnIndex() : { idx: null };
    // PRICEGAP's second reference: Pinnacle's pre-match price, only while its copy is fresh.
    const pgPinOn = cfg.PRICEGAP_PINNACLE && pin.idx && pin.age != null && pin.age <= cfg.PRICEGAP_PIN_MAX_AGE_S;
    let pgPinPaired = 0, pgPinAlerts = 0;
    const owOn = cfg.OPENWATCH_RECORD && pin.idx && pin.age != null && pin.age <= cfg.OPENWATCH_MAX_PIN_AGE_S;
    const owRec = []; let owPaired = 0;
    const owBfOn = owOn && cfg.OPENWATCH_BF_RECORD && cfg.ODDSMONITOR_ENABLED && (oddsMon.ageS(now) ?? 1e9) <= cfg.ODDSMONITOR_MAX_AGE_S;
    const owBfRec = []; let owBfPaired = 0;
    const owX12Rec = []; let owX12Paired = 0;
    const bfOn = cfg.BFPORT_RECORD && cfg.ODDSMONITOR_ENABLED && scope === 'near' && pin.idx && pin.age != null && pin.age <= cfg.BFPORT_MAX_PIN_AGE_S
      && (oddsMon.ageS(now) ?? 1e9) <= cfg.ODDSMONITOR_MAX_AGE_S;
    const bfRec = []; let bfPaired = 0;
    const pinFresh = cfg.PINNGAP_RECORD && pin.idx && pin.age != null && pin.age <= cfg.PINNGAP_MAX_PIN_AGE_S;
    let pinPaired = 0;
    for (const match of b365.matches) {
      const ctx = matchContext(match);
      if (ctx.liveMin != null || ctx.toKickoff == null || ctx.toKickoff <= koMin || ctx.toKickoff > koMax) continue;
      crossRec.push(...crossMarketRows(match, ctx, now));
      if (bfOn) { const r = bfPortRows(match, ctx, now, pin); if (r) { bfPaired++; bfRec.push(...r); } }
      if (owOn && match.id && match.kickoff_time && match.odds) {
        const koMs = Date.parse(match.kickoff_time);
        const pm = pinnGap.findPrematch(pin.idx, match.home_team, match.away_team, koMs, match.league);
        if (pm) {
          let ow;
          try { ow = openWatch.rowsFor(match.odds, pm, sboById.get(match.id)?.odds, ctx.toKickoff / 60); } catch (e) { ow = { rows: [] }; }
          if (ow.rows.length) {
            owPaired++;
            const evs = pinnGap.track(_owState, match.id, ow.rows, now, ctx.toKickoff,
              { minEdge: cfg.OPENWATCH_MIN_EDGE_PCT / 100, maxEdge: cfg.OPENWATCH_MAX_EDGE_PCT / 100 });
            for (const ev of evs) owRec.push({ ...pinnGap.recordRow(now, match, koMs, ev, pin.age), op: ev.r.op ? 1 : 0, hs: ow.pred.hs ? 1 : 0, pl: ow.pinLines });
            if (evs.some(e => e.ev === 'open')) crossMarket.queue(_owPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
            if (cfg.OPENWATCH_ALERTS) owRec.push(...await openWatchAlert(match, ctx, ow, now, scope, koMs, pin.age));
            const xr = cfg.OPENWATCH_X12_RECORD ? openWatch.x12Rows(ow.pred, match.x2_odds) : [];
            if (xr.length) {
              owX12Paired++;
              const xevs = pinnGap.track(_owX12State, match.id, xr, now, ctx.toKickoff,
                { minEdge: cfg.OPENWATCH_MIN_EDGE_PCT / 100, maxEdge: cfg.OPENWATCH_MAX_EDGE_PCT / 100 });
              for (const ev of xevs) owX12Rec.push({ ...pinnGap.recordRow(now, match, koMs, ev, pin.age), op: ev.r.op ? 1 : 0, hs: ow.pred.hs ? 1 : 0 });
              if (xevs.some(e => e.ev === 'open')) crossMarket.queue(_owX12Pending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
              if (cfg.OPENWATCH_ALERTS && cfg.OPENWATCH_X12_ALERTS) owX12Rec.push(...await openWatchAlert(match, ctx, ow, now, scope, koMs, pin.age, xr, _owX12Pending));
            }
            const bfEv = owBfOn && bfPort.findPrematchEvent(oddsMon._st.events, match.home_team, match.away_team, koMs, match.league);
            const bx = bfEv ? openWatch.exchangeRows(ow.pred, bfEv, { commission: cfg.BFPORT_COMMISSION, minMatched: cfg.BFPORT_MIN_MATCHED, maxBook: cfg.BFPORT_MAX_BOOK }) : [];
            if (bx.length) {
              owBfPaired++;
              const bevs = pinnGap.track(_owBfState, match.id, bx, now, ctx.toKickoff,
                { minEdge: cfg.OPENWATCH_BF_MIN_EDGE_PCT / 100, maxEdge: cfg.OPENWATCH_MAX_EDGE_PCT / 100 });
              for (const ev of bevs) owBfRec.push({ ...pinnGap.recordRow(now, match, koMs, ev, pin.age), bf: ev.r.bf, mt: ev.r.mt, book: ev.r.book, hs: ow.pred.hs ? 1 : 0, b3: +match.x2_odds?.[`${ev.r.side}_c`] || null });
              if (bevs.some(e => e.ev === 'open')) crossMarket.queue(_owBfPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
            }
          }
        }
      }
      // PINNGAP: same fixture on Pinnacle (kick-off ± 20 min, names, same kind of side).
      if (pinFresh && match.id && match.kickoff_time) {
        const koMs = Date.parse(match.kickoff_time);
        const pm = pinnGap.findPrematch(pin.idx, match.home_team, match.away_team, koMs, match.league);
        if (pm) {
          pinPaired++;
          const evs = pinnGap.track(_pinnState, match.id, pinnGap.gapRows(match.odds, match.x2_odds, pm), now, ctx.toKickoff,
            { minEdge: cfg.PINNGAP_MIN_EDGE_PCT / 100, maxEdge: cfg.PINNGAP_MAX_EDGE_PCT / 100 });
          for (const ev of evs) pinnRec.push(pinnGap.recordRow(now, match, koMs, ev, pin.age));
          if (evs.some(e => e.ev === 'open')) crossMarket.queue(_pinnPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
        }
      }
      const s = match.id && sboById.get(match.id);
      const pmPg = pgPinOn && match.id && match.kickoff_time
        ? pinnGap.findPrematch(pin.idx, match.home_team, match.away_team, Date.parse(match.kickoff_time), match.league) : null;
      if (!s && !pmPg) continue;
      if (!tierAllowed(ctx.tier, cfg.PRICEGAP_TIER)) continue;
      const teams = { home: match.home_team, away: match.away_team };
      // x2_odds (1X2) comes from getDatanext1, match.odds (AH/TL/O-U) from
      // getData2 — two different rows of the same tablenext file, so they are
      // passed separately. See pricegap.js's header for the 1X2 gates.
      const rows = s ? priceGap.findGaps(
        match.odds, s.odds, teams,
        cfg.PRICEGAP_X12 ? { b: match.x2_odds, s: s.x2_odds } : {},
      ) : [];
      // Second reference: Pinnacle's same-line AH / goal-line price (no 1X2) — see config.js's PRICEGAP_PINNACLE.
      const pinRows = pmPg ? priceGap.pinnacleGaps(match.odds, pmPg, teams) : [];
      if (pinRows.length) pgPinPaired++;
      const rowsOf = ref => (ref === 'pin' ? pinRows : rows);
      compared += rows.length + pinRows.length;
      if (cfg.PRICEGAP_RECORD) for (const r of rows) if (r.edge * 100 >= cfg.PRICEGAP_RECORD_MIN_PCT) record.push(priceGap.recordRow(match, r, ctx.toKickoff));
      // Closing snapshot (last 30 min) for every side this bot alerted: same line, or 'moved'.
      if (cfg.PRICEGAP_TRACK && ctx.toKickoff <= 30) for (const [pk, a] of _pgAlerted) {
        if (a.cl || !pk.startsWith(match.id + '|')) continue;
        a.cl = true;
        const r = rowsOf(a.row.ref).find(x => pgRowKey(match.id, x) === pk);
        pgRec.push(r ? pgBetRow(now, 'cl', match, a.koMs, r) : { t: now, ev: 'cl', id: match.id, ko: a.koMs, pk, k: a.row.k, ref: a.row.ref, moved: true, m: a.row.m });
      }
      // Next-scan check of each alert sent: is the price still ≥ the minimum odds? (gone = feed lag / fast correction)
      if (cfg.PRICEGAP_TRACK) for (const [pk, a] of _pgAlerted) {
        if (a.nx || !pk.startsWith(match.id + '|') || now - a.row.t < 30000) continue;
        a.nx = true;
        const r = rowsOf(a.row.ref).find(x => pgRowKey(match.id, x) === pk);
        pgRec.push({ t: now, ev: 'nx', id: match.id, ko: a.koMs, pk, k: a.row.k, p: r ? r.price : null, held: r && r.price >= a.row.mo ? 1 : 0, mins: +((now - a.row.t) / 60000).toFixed(1), m: a.row.m });
      }
      // A gap alerts only after PRICEGAP_MIN_SCANS consecutive scans of this scope (a one-scan gap is
      // usually the feed one refresh behind Bet365).
      const intervalMs = Math.max((scope === 'near' ? cfg.PRICEGAP_SCAN_INTERVAL_MINUTES : cfg.PRICEGAP_FAR_SCAN_INTERVAL_MINUTES) * 60000, match._refreshMs || 0);
      // Sbobet first; Pinnacle adds the sides Sbobet doesn't flag (not listed, other line, or below the edge).
      const qS = priceGap.qualifyingGaps(rows, cfg.PRICEGAP_MIN_EDGE_PCT, cfg.PRICEGAP_MAX_EDGE_PCT);
      const sKeys = new Set(qS.map(r => pgRowKey(match.id, r)));
      const qual = [...qS, ...priceGap.qualifyingGaps(pinRows, cfg.PRICEGAP_MIN_EDGE_PCT, cfg.PRICEGAP_MAX_EDGE_PCT)
        .filter(r => !sKeys.has(pgRowKey(match.id, r)))].sort((a, b) => b.edge - a.edge);
      for (const r of qual) {
        const sk = `${scope}|${r.ref || 'sbo'}|${pgRowKey(match.id, r)}`;
        let st = _pgStreak.get(sk);
        if (st && now - st.last <= 2.5 * intervalMs) st.n++; else st = { n: 1, first: now };
        st.last = now; _pgStreak.set(sk, st);
        r._scans = st.n; r._first = st.first;
      }
      // Kick-off filter (added 2027-01-01, user request — same rule as OPENWATCH): far enough ahead for bet365.it to still have the price.
      let gaps = qual.filter(r => openWatch.alertTimeOk(ctx.toKickoff / 60, r.edge * 100, { minHours: cfg.PRICEGAP_ALERT_MIN_HOURS, midHours: cfg.PRICEGAP_ALERT_MID_HOURS, midEdgePct: cfg.PRICEGAP_ALERT_MID_EDGE_PCT }))
        .filter(r => gateOk(match, r, now, cfg.PRICEGAP_MIN_SCANS))
        .filter(r => !priceGapDedup.has(`${match.id}:${r.market}:${r.side}:${r.line}`, r.price, now));
      if (!gaps.length) continue;
      // 7msport check (PRICEGAP_7M, sevenm.js): Bet365's latest price there for the same market.
      // Another line, or a price below the minimum → blocked (our feed is behind Bet365);
      // lower but still ≥ the minimum → sent at that price; not found / unreachable → sent as before.
      if (cfg.PRICEGAP_7M && match.src === '7m') for (const r of gaps) r._v7 = { st: 'src', p7: r.price, ageS: price7mAgeS(match, r, now) };
      else if (cfg.PRICEGAP_7M) {
        const keep = [], koMs7 = match.kickoff_time ? Date.parse(match.kickoff_time) : null;
        for (const r of gaps) {
          const bk = `${match.id}|${r.market}|${r.side}|${r.line}`, seen = _pg7Block.get(bk);
          if (seen && now - seen < 10 * 60000) continue;
          const mo = r.fair * (1 + cfg.PRICEGAP_MIN_EDGE_PCT / 100);
          const v = await sevenM.checkGap(match, r, mo, { tol: cfg.PRICEGAP_7M_TOL });
          sevenM.count(v.st); r._v7 = v;
          if (v.st === 'line' || v.st === 'lower') {
            _pg7Block.set(bk, now);
            flog(null, ctx.label, 'PRICEGAP', `blocked by 7msport (${v.st}): ${r.label} @${r.price} — Bet365 there ${v.st === 'line' ? `on line ${v.line7}` : `@${v.p7}`}, ${v.ageS} s since its last change`);
            if (cfg.PRICEGAP_TRACK && koMs7) {
              pgRec.push(pgBetRow(now, 'blk7', match, koMs7, r, { mo: +mo.toFixed(3), b: priceGap.bucketOf(r).name, v7: v.st, p7: v.p7 ?? null, line7: v.line7 ?? null, a7: v.ageS ?? null }));
              crossMarket.queue(_pgPending, match.id, `${match.home_team} v ${match.away_team}`, koMs7);
            }
            continue;
          }
          if (v.st === 'adj') { r._pFeed = r.price; r.price = v.p7; r.edge = v.p7 / r.fair - 1; }
          keep.push(r);
        }
        gaps = keep;
        if (!gaps.length) continue;
      }
      {
        const koMsD = match.kickoff_time ? Date.parse(match.kickoff_time) : null;
        const moD = r => r.fair * (1 + cfg.PRICEGAP_MIN_EDGE_PCT / 100);
        gaps = await s365Filter(match, gaps, now, (r, v) => {
          flog(null, ctx.label, 'PRICEGAP', `blocked by 365Scores (7msport behind Bet365): ${r.label} @${r.price} — ${s365Note(v)}`);
          if (cfg.PRICEGAP_TRACK && koMsD) {
            pgRec.push(pgBetRow(now, 'blk365', match, koMsD, r, { mo: +moD(r).toFixed(3), b: priceGap.bucketOf(r).name, ...v365Fields(r), ...(r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null } : {}) }));
            crossMarket.queue(_pgPending, match.id, `${match.home_team} v ${match.away_team}`, koMsD);
          }
        });
        if (!gaps.length) continue;
        gaps = await direttaFilter(match, gaps, moD, now, r => `${match.id}|${r.market}|${r.side}|${r.line}`, (r, v) => {
          flog(null, ctx.label, 'PRICEGAP', `blocked by bet365.it (${v.st}): ${r.label} @${r.price} — ${direttaNote(v)}`);
          if (cfg.PRICEGAP_TRACK && koMsD) {
            pgRec.push(pgBetRow(now, 'blkD', match, koMsD, r, { mo: +moD(r).toFixed(3), b: priceGap.bucketOf(r).name, ...vDFields(r), ...(r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null } : {}) }));
            crossMarket.queue(_pgPending, match.id, `${match.home_team} v ${match.away_team}`, koMsD);
          }
        });
        if (!gaps.length) continue;
      }
      for (const r of gaps) { const k = `${match.id}:${r.market}:${r.side}:${r.line}`; tagRealert(k, r); priceGapDedup.mark(k, r.price, now); }
      flog(null, ctx.label, 'PRICEGAP', gaps.map(r => `${r.label} @${r.price} fair ${r.fair.toFixed(2)} +${(r.edge * 100).toFixed(1)}%${r.ref === 'pin' ? ' (vs Pinnacle)' : ''}`).join(' | '));
      if (gaps.some(r => r.ref === 'pin')) pgPinAlerts++;
      await sendGapAlert(priceGap.formatAlert(match, gaps, ctx.toKickoff, esc, {
        threshold: cfg.PRICEGAP_MIN_EDGE_PCT, kellyFraction: cfg.PRICEGAP_KELLY_FRACTION,
        bankroll: cfg.PRICEGAP_BANKROLL, appUrl: cfg.APP_URL, displayTz: cfg.DISPLAY_TZ,
      }), 'PRICEGAP', match, gaps, now);
      alerts++;
      if (cfg.PRICEGAP_TRACK && match.kickoff_time) {
        const koMs = Date.parse(match.kickoff_time);
        for (const r of gaps) {
          const row = pgBetRow(now, 'alert', match, koMs, r, { mo: +(r.fair * (1 + cfg.PRICEGAP_MIN_EDGE_PCT / 100)).toFixed(3), b: priceGap.bucketOf(r).name, scans: r._scans, first: r._first, ...(r._re ? { re: r._re, pp: r._prev } : {}), ...(r._fb ? { fb: r._fb } : {}),
            ...(r._v7 ? { v7: r._v7.st, p7: r._v7.p7 ?? null, a7: r._v7.ageS ?? null, ...(r._pFeed ? { pf: r._pFeed } : {}) } : {}), ...vDFields(r), ...v365Fields(r) });
          pgRec.push(row); _pgAlerted.set(row.pk, { koMs, cl: false, row });
        }
        crossMarket.queue(_pgPending, match.id, `${match.home_team} v ${match.away_team}`, koMs);
      }
    }
    // Heartbeat + gap rows, so pricegap_report.js can tell "gap closed" (absent
    // from a scan that covered it) from "not scanned".
    if (cfg.PRICEGAP_RECORD) {
      priceGap.appendRecord(PRICEGAP_LOG_DIR, now, { t: now, scope, koMin, koMax, compared, ok: !b365.hashFailed && !sbo.hashFailed && b365.matches.length > 0, ...(feedStats ? { feed: '7m', read: feedStats.read } : {}) }, record);
    }
    if (cfg.PRICEGAP_TRACK) {
      if (scope === 'near' && _pgPending.size) pgRec.push(...await liveGapResult.settleDue(_pgPending, now, cachedResult));
      if (pgRec.length) liveGap.appendRecords(PRICEGAP_BETS_DIR, now, pgRec);
      for (const [k, a] of _pgAlerted) if (now - a.koMs > 6 * 3600000) _pgAlerted.delete(k);
      if (_pgStreak.size > 20000) for (const [k, v] of _pgStreak) if (now - v.last > 3600000) _pgStreak.delete(k);
      for (const [k, t] of _pg7Block) if (now - t > 3600000) _pg7Block.delete(k);
    }
    if (cfg.PINNGAP_RECORD) {
      if (scope === 'near' && _pinnPending.size) pinnRec.push(...await liveGapResult.settleDue(_pinnPending, now, cachedResult));
      if (pinnRec.length || pin.idx) liveGap.appendRecords(PINNGAP_LOG_DIR, now, [{ hb: { t: now, scope, paired: pinPaired, pinAge: pin.age ?? null, fresh: !!pinFresh } }, ...pinnRec]);
      if (_pinnState.size > 80000) _pinnState.clear();
    }
    if (cfg.OPENWATCH_RECORD) {
      if (scope === 'near' && _owPending.size) owRec.push(...await liveGapResult.settleDue(_owPending, now, cachedResult));
      if (owRec.length || pin.idx) liveGap.appendRecords(OPENWATCH_LOG_DIR, now, [{ hb: { t: now, scope, paired: owPaired, pinAge: pin.age ?? null, fresh: !!owOn } }, ...owRec]);
      if (_owState.size > 80000) _owState.clear();
    }
    if (cfg.OPENWATCH_X12_RECORD) {
      if (scope === 'near' && _owX12Pending.size) owX12Rec.push(...await liveGapResult.settleDue(_owX12Pending, now, cachedResult));
      if (owX12Rec.length || owOn) liveGap.appendRecords(OPENWATCH_X12_LOG_DIR, now, [{ hb: { t: now, scope, paired: owX12Paired, pinAge: pin.age ?? null, fresh: !!owOn } }, ...owX12Rec]);
      if (_owX12State.size > 80000) _owX12State.clear();
    }
    if (cfg.OPENWATCH_BF_RECORD) {
      if (scope === 'near' && _owBfPending.size) owBfRec.push(...await liveGapResult.settleDue(_owBfPending, now, cachedResult));
      if (owBfRec.length || owOn) liveGap.appendRecords(OPENWATCH_BF_LOG_DIR, now, [{ hb: { t: now, scope, paired: owBfPaired, pinAge: pin.age ?? null, fresh: !!owBfOn } }, ...owBfRec]);
      if (_owBfState.size > 80000) _owBfState.clear();
    }
    if (cfg.BFPORT_RECORD && scope === 'near') {
      if (_bfPending.size) {
        const done = await liveGapResult.settleDue(_bfPending, now, cachedResult);
        for (const l of done) if (l.res !== undefined) _bf.fin.set(l.id, l.et ? l.reg : l.res);
        bfRec.push(...done);
      }
      liveGap.appendRecords(BFPORT_LOG_DIR, now, [{ hb: { t: now, paired: bfPaired, on: !!bfOn, pinAge: pin.age ?? null, omAge: oddsMon.ageS(now) == null ? null : Math.round(oddsMon.ageS(now)) } }, ...bfRec]);
    }
    if (cfg.CROSSMARKET_RECORD) {
      // Confirmed FT scores for recorded fixtures (from 1 h 50 min after kick-off).
      if (scope === 'near' && _crossPending.size) crossRec.push(...await liveGapResult.settleDue(_crossPending, now, cachedResult));
      if (crossRec.length) liveGap.appendRecords(CROSSMARKET_LOG_DIR, now, crossRec);
    }
    console.log(`PriceGap(${scope}) — ${feedStats ? `7msport read ${feedStats.read} of ${feedStats.candidates} due (${feedStats.used} req), ` : ''}${b365.matches.length} Bet365 / ${sbo.matches.length} Sbobet fixtures, ${compared} compared, ${record.length} gap(s) ≥${cfg.PRICEGAP_RECORD_MIN_PCT}%, ${alerts} alert(s)${cfg.CROSSMARKET_RECORD ? `, CrossMarket ${crossRec.length} row(s) / ${_crossPending.size} awaiting FT` : ''}${scope === 'near' && (now / 60000 | 0) % 10 === 0 ? ` [${feedStats ? sevenFeed.statusLine() : cfg.PRICEGAP_7M ? sevenM.statusLine() : ''}${cfg.DIRETTA_CHECK ? ` · ${diretta.statusLine()}` : ''}${cfg.S365_CHECK ? ` · ${scores365.statusLine()}` : ''}]` : ''}${cfg.PRICEGAP_PINNACLE ? `, Pinnacle ref ${pgPinOn ? `${pgPinPaired} paired / ${pgPinAlerts} alert(s)` : `off (copy ${pin.age ?? '—'} s old)`}` : ''}${cfg.PINNGAP_RECORD ? `, PinnGap ${pinPaired} paired (Pinnacle ${pin.age ?? '—'} s old${pinFresh ? '' : ', not used'}) ${pinnRec.length} row(s)` : ''}${owOn ? `, OpenWatch ${owPaired} paired ${owRec.length} row(s)${cfg.OPENWATCH_ALERTS ? ` / ${_owAlerts} alert(s) since start` : ''}${owBfOn ? ` (Betfair ${owBfPaired} paired)` : ''}` : ''}${bfOn ? `, BFPORT ${bfPaired} paired / ${_bf.bets.length} paper bet(s)` : ''}${b365.hashFailed || sbo.hashFailed ? ' (a hash failed — check FEEDS)' : ''}.`);
  } finally {
    releaseGuard(_priceGapRunning, scope, token);
  }
}

// ── Strategy DASHBOARD — cross-fit opening-odds pick ─────────────────────────
// Mirrors the Web UI's Daily Dashboard pick (static/app.js's
// openingOddsSignal) — see config.js's DASHBOARD_* block for the full design
// rationale and backtest numbers.
const dashboardDedup = new Dedup(24 * 60 * 60 * 1000);

// Same 13 FT/pre-match markets the Dashboard restricts itself to — everything
// else (AH cover, any 1H/2H market) needs either in-play state or a
// bookmaker line this signal doesn't have pre-match.
const _DASHBOARD_BET_KEYS = new Set([
  'homeWinsFT', 'drawFT', 'awayWinsFT',
  'over15FT', 'over25FT', 'under15FT', 'under25FT',
  'btts', 'noBtts',
  'homeOver05FT', 'homeOver15FT', 'awayOver05FT', 'awayOver15FT',
]);
const _DASHBOARD_BET_DEFS = BETS.filter(b => _DASHBOARD_BET_KEYS.has(b.k));

function dashboardQualifies(b) {
  return !!b && b.n >= cfg.DASHBOARD_MIN_N && b.z >= cfg.DASHBOARD_MIN_Z && (b.lo - b.bl) >= cfg.DASHBOARD_MIN_EDGE;
}

// pool -> the 13-key scored bet list for the opening-odds band + opening TL
// cluster this match falls into. Shared by the full pool and each fold.
function dashboardPickFromPool(pool, oddsBand, tlBand) {
  const cfgRows = pool.filter(r => inBand(r.fav_oo, oddsBand) && (tlBand ? inBand(r.tl_o, tlBand) : true));
  if (cfgRows.length < cfg.DASHBOARD_MIN_N) return [];
  return scoreBets(cfgRows, pool, pool, cfg.DASHBOARD_MIN_N).filter(b => _DASHBOARD_BET_KEYS.has(b.k));
}

function dashboardFormat(match, bet, toKickoff, apiFootballCheck, equivalent) {
  const marketLabel = equivalent ? equivalent.label : bet.label;
  const verdictLine = apiFootballVerdictLine(marketLabel, bet.mo_lo, apiFootballCheck) ?? realPriceVerdict(marketLabel, null, bet.mo_lo);
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  const kellyLn = kellyLine(actualPrice, bet.lo);
  const kickoffLine = toKickoff != null ? `Kickoff in ${Math.max(0, Math.round(toKickoff))} min` : 'Kickoff imminent';
  return buildMessage(
    `Dashboard — opening-odds pick`,
    match,
    kickoffLine,
    [
      `👉 <b>${esc(bet.label)}</b>`,
      verdictLine,
      ...(bet.lo != null ? [modelProbLine(bet.lo)] : []),
      ...(kellyLn ? [kellyLn] : []),
      `📊 ${bet.p.toFixed(0)}% historically vs ${bet.bl.toFixed(0)}% baseline (n=${bet.n})${bet._pricedFold ? ` · cross-fit priced by fold ${bet._pricedFold}` : ''}`,
    ],
  );
}

// homeWinsFT/awayWinsFT/drawFT/btts are directly in api-football's SUPPORTED
// set (verifyBet365Price) — no substitution needed. over15FT/over25FT and
// under15FT/under25FT re-express as Over/Under (fixed line) FT, which
// verifyBet365Price already knows how to look up via overTL/underTL.
// noBtts and the FT team-total markets (homeOver05FT etc.) have no
// equivalence — left unsupported, same fallback as LATEGOAL/QUIET2H/HTPICK.
function equivalentRealMarketDashboard(betKey) {
  if (betKey === 'homeWinsFT' || betKey === 'awayWinsFT' || betKey === 'drawFT' || betKey === 'btts') {
    const def = BETS.find(b => b.k === betKey);
    return { apiKey: betKey, avgTl: null, label: def ? def.label : betKey };
  }
  if (betKey === 'over15FT')  return { apiKey: 'overTL',  avgTl: 1.5, label: 'Over 1.5 FT' };
  if (betKey === 'over25FT')  return { apiKey: 'overTL',  avgTl: 2.5, label: 'Over 2.5 FT' };
  if (betKey === 'under15FT') return { apiKey: 'underTL', avgTl: 1.5, label: 'Under 1.5 FT' };
  if (betKey === 'under25FT') return { apiKey: 'underTL', avgTl: 2.5, label: 'Under 2.5 FT' };
  return null;
}

async function runStrategyDashboard(match, ctx) {
  const { matchId, label, tier, toKickoff } = ctx;

  if (!cfg.DASHBOARD_ENABLED) return;
  if (!tierAllowed(tier, cfg.DASHBOARD_TIER)) { flogv(null, label, 'DASHBOARD', `SKIP: tier=${tier} not in ${cfg.DASHBOARD_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) return;

  const dedupKey = `${matchId}:dashboard`;
  if (dashboardDedup.has(dedupKey)) return;

  const odds = match.bet365_odds;
  if (!odds) { flogv(null, label, 'DASHBOARD', 'SKIP: no Bet365 odds'); return; }
  if (odds.ah_ho == null) { flogv(null, label, 'DASHBOARD', 'SKIP: no opening AH line'); return; }

  // Opening-odds-only context — deliberately ignores current/closing fields,
  // even though the feed has them (see static/app.js's deriveOpeningContext,
  // this mirrors it), since the whole point is a pick knowable well before
  // near-kickoff price movement.
  const favLc = Math.abs(odds.ah_ho);
  const favLine = VALID_LINES.find(v => Math.abs(favLc - v) < 0.13);
  if (favLine === undefined) { flogv(null, label, 'DASHBOARD', 'SKIP: opening line not a valid AH value'); return; }
  const favSide = odds.ah_ho < -0.01 ? 'HOME' : odds.ah_ho > 0.01 ? 'AWAY'
    : (odds.ho_o != null && odds.ao_o != null && odds.ho_o <= odds.ao_o) ? 'HOME' : 'AWAY';
  const favOo = favSide === 'HOME' ? odds.ho_o : odds.ao_o;
  if (favOo == null) { flogv(null, label, 'DASHBOARD', 'SKIP: no opening odds for favourite'); return; }

  const base = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  if (base.length < cfg.DASHBOARD_MIN_N) { flogv(null, label, 'DASHBOARD', 'SKIP: base pool too small'); return; }

  const oddsBand = ODDS_BANDS.find(b => inBand(favOo, b));
  const tlBand = Object.values(TL_BANDS).find(b => inBand(odds.tl_o, b));

  const allBets = dashboardPickFromPool(base, oddsBand, tlBand);
  if (!allBets.length) { flogv(null, label, 'DASHBOARD', 'SKIP: no historical bets for this band'); return; }

  const foldBets = (fold) => {
    const fBase = base.filter(r => r.fold === fold);
    if (fBase.length < cfg.DASHBOARD_MIN_N) return [];
    return dashboardPickFromPool(fBase, oddsBand, tlBand);
  };
  const betsA = foldBets('A');
  const betsB = foldBets('B');
  const crossFit = (betsA.length && betsB.length) ? mergeCrossFit(betsA, betsB, _DASHBOARD_BET_DEFS, dashboardQualifies) : [];

  // Falls back to a plain single-pool qualifying check if either fold is too
  // thin (same discipline as static/app.js's openingOddsSignal) — but NEVER
  // to a non-qualifying "best guess" the way the Web UI dashboard does for
  // display purposes. A Telegram alert only ever fires on a real qualifying
  // bet.
  const qualifying = crossFit.length
    ? crossFit.sort((a, b) => (b.z * (b.lo / 100)) - (a.z * (a.lo / 100)))
    : allBets.filter(dashboardQualifies);
  if (!qualifying.length) { flogv(null, label, 'DASHBOARD', 'SKIP: no cross-fit qualifying bet'); return; }
  const bet = qualifying[0];

  const equivalent = equivalentRealMarketDashboard(bet.k);
  let apiFootballCheck = null;
  if (equivalent && cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: equivalent.avgTl,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(null, label, 'DASHBOARD', `api-football check failed: ${e.message}`);
    }
  }

  const msg = dashboardFormat(match, bet, toKickoff, apiFootballCheck, equivalent);
  await sendTelegram(msg);
  dashboardDedup.mark(dedupKey);
  flog(null, label, 'DASHBOARD', `ALERT: ${bet.k} p=${bet.p.toFixed(1)}% z=${bet.z.toFixed(2)} n=${bet.n} pricedFold=${bet._pricedFold ?? '—'} kickoffIn=${Math.round(toKickoff)}m tier=${tier}`);

  const dashboardPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  if (verifiedGoodPrice(dashboardPrice, bet.mo_lo)) {
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: bet.k, betLabel: bet.label,
      favSide, favLine, tlLine: odds.tl_o,
      priceAtAlert: dashboardPrice,
      mo: bet.mo, mo_lo: bet.mo_lo,
      strategy: 'DASHBOARD', venue: 'soft', minute: null,
      state: { score: null, redCards: 0, half: null },
    });
  } else {
    flogv(null, label, 'DASHBOARD', 'Not recorded to track record — no verified price clearing target.');
  }
}

// ── Strategy LATEGOAL — "still no 2H goal" watch ──────────────────────────────
// See config.js's LATEGOAL_* block for the full design rationale.

// matchId -> { home, away, ts } — the score captured the first time a match
// is observed at HT. Kept in memory only (like l123Dedup) — acceptable
// staleness on a process restart mid-match, same tradeoff L123 already makes.
const _htSnapshots = new Map();
const HT_SNAPSHOT_WINDOW = [44, 50]; // live-minute range in which to capture
const HT_SNAPSHOT_TTL = 4 * 60 * 60 * 1000; // 4h — generous, matches never run this long

function parseScoreStr(scoreStr) {
  const m = String(scoreStr || '').match(/^(\d+)\s*-\s*(\d+)$/);
  if (!m) return null;
  return { home: parseInt(m[1], 10), away: parseInt(m[2], 10) };
}

// 2026-08-29 fix: used to capture as soon as liveMin landed in the
// [44,50] window, which fires while the 1st half is still being played
// (normal time at 44'/45', or 1st-half stoppage at 45+1/45+2/...). A goal
// scored in that stoppage time *after* the snapshot was taken but *before*
// the ref actually blows for halftime made the "since-HT" anchor wrong —
// LATEGOAL/QUIET2H/HTPICK/NEWMODEL/FOCUS then reasoned from a scoreline
// that was already stale by the time 2H kicked off. The live feed reports
// a literal 'HT' status once the half has actually ended (see livescore.js's
// `isHT`), so wait for that instead of guessing off the raw minute.
// Fallback: some feed paths may never surface the literal 'HT' string —
// if we're still missing a snapshot once well into the 2nd half (>=55'),
// capture whatever score is showing rather than never getting one at all.
//
// 2026-09-05: prefer htScoreStr (livescore.js's `ht_score`, the real HT-score
// field baked into the raw getDatalive1() args — see that file's parsing
// comment) when present — it's genuine HT data for ANY match past halftime,
// unlike the isHT/>=55' fallback below, which only produces a correct anchor
// if a scan actually landed at the right moment (a missed cycle, or a process
// restart mid-match, previously meant no snapshot at all for that match, ever
// — _htSnapshots is in-memory only, see this map's own header comment).
function captureHtSnapshot(matchId, liveMin, scoreStr, isHT, htScoreStr) {
  if (_htSnapshots.has(matchId)) return;
  if (htScoreStr) {
    const htScore = parseScoreStr(htScoreStr);
    if (htScore) { _htSnapshots.set(matchId, { ...htScore, ts: Date.now() }); return; }
  }
  if (!isHT && liveMin < 55) return;
  const score = parseScoreStr(scoreStr);
  if (!score) return;
  _htSnapshots.set(matchId, { ...score, ts: Date.now() });
}

function cleanupHtSnapshots() {
  const now = Date.now();
  for (const [k, v] of _htSnapshots) {
    if (now - v.ts > HT_SNAPSHOT_TTL) _htSnapshots.delete(k);
  }
}

const lateGoalDedup = new Dedup(24 * 60 * 60 * 1000);

function lateGoalQualifies(b) {
  return b.n >= cfg.LATEGOAL_MIN_N && b.z >= cfg.LATEGOAL_MIN_Z
    && (b.lo - b.bl) >= cfg.LATEGOAL_MIN_EDGE && b.bl >= cfg.LATEGOAL_MIN_BASELINE;
}

// over05_2H ("any goal happens") isn't a market a bookmaker actually lists,
// but once you condition on the current (unchanged-since-HT) score it's
// always equivalent to a real, directly quotable one: "Over (current total +
// 0.5) FT" — e.g. still 0-0 -> Over 0.5 FT; still 0-2, 2-0, or 1-1 (3 goals
// so far either way) -> Over 2.5 FT; still 0-1 or 1-0 -> Over 1.5 FT. One
// more goal, by either side, crosses that line by construction, since the
// current total is fixed until it happens.
// (LATEGOAL_BETS only ever contains over05_2H as of 2026-08-24 — the
// favScored2H/homeScored2H/awayScored2H variants were dropped, see
// config.js's LATEGOAL_BETS comment — so this only needs to handle that one
// key. Returns { apiKey, avgTl, label } — the args verifyBet365Price needs
// plus what to call the market in the message.)
function equivalentRealMarket(betKey, htSnap) {
  if (betKey !== 'over05_2H') return null;
  const line = htSnap.home + htSnap.away + 0.5;
  return { apiKey: 'overTL', avgTl: line, label: `Over ${line} FT` };
}

function tlPaceLine(odds, htSnap) {
  if (odds.tl_c == null) return null;
  const goalsSoFar = htSnap.home + htSnap.away;
  const diff = odds.tl_c - goalsSoFar;
  const pace = diff <= 0 ? '🔥 already at/over TL' : diff < 1 ? '⚡ close to TL' : 'behind TL pace';
  return `⚽ Goals so far: ${goalsSoFar} vs. TL ${odds.tl_c} (${pace})`;
}

// 2026-08-29: simplified — dropped modelProbLine (redundant with the
// historical-rate line below and with kellyLine's own CI-lower mention) and
// lineMovementLine (pre-match open→close context, tangential to an in-play
// decision already conditioned on the real HT state).
function lateGoalFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, tlBandUsed) {
  // Short layout (2026-10-10): the bet as the real market it equals, the minimum
  // price (the live-decayed fair odds), Bet365's price when api-football found it.
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  return shortMessage(
    `🟡 <b>LATE GOAL</b>`,
    match,
    `⏱ ${liveMin}' · ${htSnap.home}-${htSnap.away}, no goal since half-time`,
    [
      `👉 <b>${esc(equivalent ? equivalent.label : bet.label)}</b>`,
      minPriceStakeLine(liveOdd.fair_odd, actualPrice, liveOddLo.live_p),
    ],
  );
}

async function runStrategyLateGoal(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;

  if (!cfg.LATEGOAL_ENABLED) return;
  if (liveMin == null || liveMin < cfg.LATEGOAL_TRIGGER_WINDOW[0] || liveMin > cfg.LATEGOAL_TRIGGER_WINDOW[1]) return;
  if (!tierAllowed(tier, cfg.LATEGOAL_TIER)) { flogv(liveMin, label, 'LATEGOAL', `SKIP: tier=${tier} not in ${cfg.LATEGOAL_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) return;

  const dedupKey = `${matchId}:lategoal`;
  if (lateGoalDedup.has(dedupKey)) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: no HT snapshot captured for this match'); return; }

  const curScore = parseScoreStr(match.score);
  if (!curScore) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: current score unparseable'); return; }
  if (curScore.home !== htSnap.home || curScore.away !== htSnap.away) {
    flogv(liveMin, label, 'LATEGOAL', `SKIP: already scored since HT (HT ${htSnap.home}-${htSnap.away} -> now ${curScore.home}-${curScore.away})`);
    return;
  }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true });
  if (!matchCfg) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: odds incomplete'); return; }

  const favLine = matchCfg.signals.favLine;
  const favSide = matchCfg.signals.favSide;

  const lineBase = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  if (lineBase.length < cfg.LATEGOAL_MIN_N) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: base pool too small'); return; }

  // Same HT scoreline means very different things depending on the match's
  // own pre-match TL — e.g. HT 0-0 with TL 3.5 (goal expectation barely
  // touched) vs HT 0-0 with TL 1.5 (already tracking under). Bucket the
  // historical pool by the match's own closing TL (same TL_BANDS L123 uses)
  // so "similar matches" also means "similar total-goals expectation," not
  // just similar favourite strength — confirmed empirically to matter
  // (over05_2H at HT 0-0 ranges 71%-83% across TL bands vs. the flat 75.4%
  // a TL-blind pool reports). Falls back to the TL-blind pool if the band is
  // unknown or too thin, rather than skip the alert outright.
  const tlBand = Object.values(TL_BANDS).find(b => inBand(odds.tl_c, b));
  const tlBase = tlBand ? lineBase.filter(r => inBand(r.tl_c, tlBand)) : [];
  const base = tlBase.length >= cfg.LATEGOAL_MIN_N ? tlBase : lineBase;
  flogv(liveMin, label, 'LATEGOAL', base === tlBase
    ? `TL band matched: tl_c=${odds.tl_c} -> n=${base.length}`
    : `TL band pool too thin (n=${tlBase.length}) — falling back to TL-blind pool (n=${lineBase.length})`);

  const gs = { trigger: 'HT', home_goals: String(htSnap.home), away_goals: String(htSnap.away) };
  const gsRows = applyGameState(base, gs);
  if (gsRows.length < cfg.LATEGOAL_MIN_N) { flogv(liveMin, label, 'LATEGOAL', `SKIP: only ${gsRows.length} historical matches reached this HT state`); return; }

  const allBets = scoreBets(gsRows, base, base, cfg.LATEGOAL_MIN_N);
  const candidates = allBets.filter(b => cfg.LATEGOAL_BETS.includes(b.k) && lateGoalQualifies(b));
  if (!candidates.length) { flogv(liveMin, label, 'LATEGOAL', 'SKIP: no qualifying goal-in-2H bet'); return; }

  candidates.sort((a, b) => (b.z * b.lo / 100) - (a.z * a.lo / 100));
  const bet = candidates[0];

  // favG2h/dogG2h are always 0 here — that's the entire trigger condition
  // (no goal since HT yet).
  const liveOdd = computeLiveOdd(bet.p, bet.k, liveMin, favLine, 0, 0, favSide);
  // Same time-decay applied to the Wilson CI *lower-bound* probability
  // (bet.lo) instead of the raw point estimate (bet.p) — gives a
  // conservative live probability to size Kelly stakes off, consistent with
  // why mo_lo/target odds elsewhere use the CI lower bound, not bet.p.
  const liveOddLo = computeLiveOdd(bet.lo, bet.k, liveMin, favLine, 0, 0, favSide);

  const equivalent = equivalentRealMarket(bet.k, htSnap);
  let apiFootballCheck = null;
  if (equivalent && cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: equivalent.avgTl,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(liveMin, label, 'LATEGOAL', `api-football check failed: ${e.message}`);
    }
  }

  const msg = lateGoalFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, base === tlBase);
  await sendTelegram(msg);
  lateGoalDedup.mark(dedupKey);
  flog(liveMin, label, 'LATEGOAL', `ALERT: ${bet.k} p=${bet.p.toFixed(1)}% z=${bet.z.toFixed(2)} n=${bet.n} liveOdd=${liveOdd.fair_odd} equiv=${equivalent ? equivalent.label : '—'} tier=${tier}`);

  // Every alert is recorded (2026-10-10) so alerts_report.js can settle all of
  // them: priceAtAlert = api-football's verified price when it found one, else
  // null (then P/L is shown at minOdds — the target price the message gave).
  const lateGoalPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  recordAlert({
    matchId, homeTeam: match.home_team, awayTeam: match.away_team,
    league: match.league, tier,
    fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: bet.k, betLabel: bet.label,
    favSide, favLine, tlLine: odds.tl_c,
    priceAtAlert: lateGoalPrice, verified: verifiedGoodPrice(lateGoalPrice, liveOdd.fair_odd),
    minOdds: liveOdd.fair_odd, pModel: liveOddLo.live_p, equivalent: equivalent ? equivalent.label : null,
    mo: bet.mo, mo_lo: bet.mo_lo, kickoff_time: kickoffFor(match, liveMin), sent: true,
    strategy: 'LATEGOAL', venue: 'soft', minute: liveMin,
    state: { score: `${htSnap.home}-${htSnap.away}`, redCards: 0, half: 2 },
  });
}

// ── Strategy QUIET2H — "expect a quiet 2nd half" watch ───────────────────────
const quiet2hDedup = new Dedup(24 * 60 * 60 * 1000);

function quiet2hQualifies(b) {
  return b.n >= cfg.QUIET2H_MIN_N && b.z >= cfg.QUIET2H_MIN_Z && (b.lo - b.bl) >= cfg.QUIET2H_MIN_EDGE;
}

// Same equivalence trick as LATEGOAL's equivalentRealMarket, run in reverse:
// QUIET2H fires the moment 2H starts, so the current score always equals the
// HT snapshot (no 2H goals possible yet) — "no more goals in 2H" therefore
// always equals "FT total stays at the current total", and "at most 1 more
// goal in 2H" always equals "FT total rises by at most 1". Both re-express as
// a standard, directly quotable Under-Total-Goals FT market:
//   under05_2H (0 more goals) -> Under (current total + 0.5) FT
//     e.g. HT 1-0 or 0-1 (total 1) -> Under 1.5 FT
//   under15_2H (<=1 more goal) -> Under (current total + 1.5) FT
//     e.g. HT 1-0 or 0-1 (total 1) -> Under 2.5 FT
function equivalentRealMarketQuiet2h(betKey, htSnap) {
  const total = htSnap.home + htSnap.away;
  if (betKey === 'under05_2H') return { apiKey: 'underTL', avgTl: total + 0.5, label: `Under ${total + 0.5} FT` };
  if (betKey === 'under15_2H') return { apiKey: 'underTL', avgTl: total + 1.5, label: `Under ${total + 1.5} FT` };
  return null;
}

// 2026-08-29: simplified — same rationale as lateGoalFormat above.
function quiet2hFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, tlBandUsed) {
  const marketLabel = equivalent ? equivalent.label : bet.label;
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  const verdictLine = realPriceVerdict(marketLabel, actualPrice, liveOdd.fair_odd);
  const kellyLn = kellyLine(actualPrice, liveOddLo.live_p);
  return buildMessage(
    `🔵 QUIET2H — quiet 2nd half expected`,
    match,
    `${liveMin}' · HT score ${htSnap.home}-${htSnap.away} · TL ${odds.tl_c ?? '—'}`,
    [
      `👉 <b>${esc(bet.label)}</b>`,
      verdictLine,
      ...(kellyLn ? [kellyLn] : []),
      `📊 ${bet.p.toFixed(0)}% historically vs ${bet.bl.toFixed(0)}% baseline (n=${bet.n}, same HT score${tlBandUsed ? ' + Total Line' : ''})`,
    ],
  );
}

async function runStrategyQuiet2H(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;

  if (!cfg.QUIET2H_ENABLED) return;
  if (liveMin == null || liveMin < HT_SNAPSHOT_WINDOW[0] || liveMin > HT_SNAPSHOT_WINDOW[1]) return;
  if (!tierAllowed(tier, cfg.QUIET2H_TIER)) { flogv(liveMin, label, 'QUIET2H', `SKIP: tier=${tier} not in ${cfg.QUIET2H_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) return;

  const dedupKey = `${matchId}:quiet2h`;
  if (quiet2hDedup.has(dedupKey)) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { flogv(liveMin, label, 'QUIET2H', 'SKIP: no HT snapshot captured for this match'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'QUIET2H', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true });
  if (!matchCfg) { flogv(liveMin, label, 'QUIET2H', 'SKIP: odds incomplete'); return; }

  const favLine = matchCfg.signals.favLine;
  const favSide = matchCfg.signals.favSide;

  // Only TL<2 and TL 2-2.5 showed a validated edge for a quiet 2nd half —
  // TL>=2.5 matches showed no elevation over baseline at all (see config.js
  // comment), so skip outright rather than fire a false-confidence alert.
  const tlBand = tlBandOf(odds.tl_c);
  if (!cfg.QUIET2H_TL_BANDS.includes(tlBand)) { flogv(liveMin, label, 'QUIET2H', `SKIP: TL band ${tlBand} not in ${cfg.QUIET2H_TL_BANDS}`); return; }

  const lineBase = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);
  const bandBase = lineBase.filter(r => tlBandOf(r.tl_c) === tlBand);
  const base = bandBase.length >= cfg.QUIET2H_MIN_N ? bandBase : lineBase;
  if (base.length < cfg.QUIET2H_MIN_N) { flogv(liveMin, label, 'QUIET2H', 'SKIP: base pool too small'); return; }

  const gs = { trigger: 'HT', home_goals: String(htSnap.home), away_goals: String(htSnap.away) };
  const gsRows = applyGameState(base, gs);
  if (gsRows.length < cfg.QUIET2H_MIN_N) { flogv(liveMin, label, 'QUIET2H', `SKIP: only ${gsRows.length} historical matches reached this HT state`); return; }

  const allBets = scoreBets(gsRows, base, base, cfg.QUIET2H_MIN_N);
  const candidates = allBets.filter(b => cfg.QUIET2H_BETS.includes(b.k) && quiet2hQualifies(b));
  if (!candidates.length) { flogv(liveMin, label, 'QUIET2H', 'SKIP: no qualifying quiet-2H bet'); return; }

  candidates.sort((a, b) => (b.z * b.lo / 100) - (a.z * a.lo / 100));
  const bet = candidates[0];

  // favG2h/dogG2h are always 0 here — QUIET2H fires right as the 2nd half
  // starts, before any 2H goals could have happened yet.
  const liveOdd = computeLiveOdd(bet.p, bet.k, liveMin, favLine, 0, 0, favSide);
  // Same time-decay applied to bet.lo (Wilson CI lower bound) instead of
  // bet.p — conservative live probability to size Kelly stakes off.
  const liveOddLo = computeLiveOdd(bet.lo, bet.k, liveMin, favLine, 0, 0, favSide);

  const equivalent = equivalentRealMarketQuiet2h(bet.k, htSnap);
  let apiFootballCheck = null;
  if (equivalent && cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: equivalent.avgTl,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(liveMin, label, 'QUIET2H', `api-football check failed: ${e.message}`);
    }
  }

  const msg = quiet2hFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, base === bandBase);
  await sendTelegram(msg);
  quiet2hDedup.mark(dedupKey);
  flog(liveMin, label, 'QUIET2H', `ALERT: ${bet.k} p=${bet.p.toFixed(1)}% z=${bet.z.toFixed(2)} n=${bet.n} liveOdd=${liveOdd.fair_odd} equiv=${equivalent ? equivalent.label : '—'} tier=${tier}`);

  // Only recorded if api-football found a real price for the equivalent
  // market AND it clears the target fair odds — see verifiedGoodPrice.
  const quiet2hPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  if (verifiedGoodPrice(quiet2hPrice, liveOdd.fair_odd)) {
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: bet.k, betLabel: bet.label,
      favSide, favLine, tlLine: odds.tl_c,
      priceAtAlert: quiet2hPrice,
      mo: bet.mo, mo_lo: bet.mo_lo,
      strategy: 'QUIET2H', venue: 'soft', minute: liveMin,
      state: { score: `${htSnap.home}-${htSnap.away}`, redCards: 0, half: 2 },
    });
  } else {
    flogv(liveMin, label, 'QUIET2H', 'Not recorded to track record — no verified price clearing target.');
  }
}

// ── Strategy HTPICK — cross-fit "HT pick" (winner's-curse-corrected) ─────────
// Fires once per match at half-time, same trigger window QUIET2H uses. Unlike
// LATEGOAL/QUIET2H (score a single historical pool directly, then gate on its
// own z/CI-lower-bound), this picks across the SAME 2H bet set the Live Games
// UI's HT pick uses, cross-fit selected — see config.js's HTPICK_* comment
// and CLAUDE.md's "Cross-Fit Bet Selection" section for why this correction
// exists and the walk-forward numbers behind it (naive single-pool pick on
// this exact bet set: -22% to -29% ROI@price; cross-fit: +4% to +22%).
const htPickDedup = new Dedup(24 * 60 * 60 * 1000);

const _HTPICK_KEYS = new Set([
  'over05_2H', 'over15_2H', 'under05_2H', 'under15_2H',
  'homeScored2H', 'awayScored2H',
  'homeWins2H', 'awayWins2H', 'draw2H',
  'btts2H',
]);
const _HTPICK_BET_DEFS = BETS.filter(b => _HTPICK_KEYS.has(b.k));

function htPickQualifies(b) {
  return !!b && b.n >= cfg.HTPICK_MIN_N && b.z >= cfg.HTPICK_MIN_Z && (b.lo - b.bl) >= cfg.HTPICK_MIN_EDGE;
}
function htPickBaseScore(b) { return b ? b.z * (b.lo / 100) : -Infinity; }

// Runs applyConfig/applyBaselineConfig (pre-match pool) and, on top of that,
// applyGameState for the real HT state (HT-conditioned pool) against ONE
// fold's rows, then per bet key keeps whichever of the two pools scores
// higher — mirrors static/app.js's buildQualifyingList pre-vs-gs merge and
// the exact selectFrom() logic backtest_live_ui_split_sample.js validated.
// Returns { candidates, gsMap }: candidates is one bet object per HTPICK key
// (not yet cross-fit qualified/priced — that happens next, across this
// fold's result and the other fold's); gsMap is the FULL (unfiltered by
// _HTPICK_KEYS) HT-conditioned scoreBets() map for this fold — mirrors
// app.js's htMapA/htMapB, needed as the anchor source (favScored2H/
// homeScored2H/awayScored2H) for the bivariate homeWins2H/awayWins2H/
// draw2H/btts2H live-decay dispatch, since those anchor keys aren't
// themselves in _HTPICK_KEYS.
function htPickSelectFold(pool, matchCfg, gs) {
  const cfgRows = applyConfig(pool, matchCfg);
  const baselineRows = applyBaselineConfig(pool, matchCfg);
  const blSide = baselineRows.filter(r => r.fav_side === matchCfg.fav_side);

  let preMap = new Map();
  if (cfgRows.length >= cfg.HTPICK_MIN_N && baselineRows.length) {
    preMap = new Map(scoreBets(cfgRows, baselineRows, blSide, cfg.HTPICK_MIN_N).map(b => [b.k, b]));
  }

  let gsMap = new Map();
  const gsRows = applyGameState(cfgRows, gs);
  if (gsRows.length >= cfg.HTPICK_MIN_N) {
    const gsBlRows = applyGameState(baselineRows, gs);
    const gsBlSide = applyGameState(blSide, gs);
    gsMap = new Map(scoreBets(gsRows, gsBlRows, gsBlSide, cfg.HTPICK_MIN_N).map(b => [b.k, b]));
  }

  const candidates = [];
  for (const k of _HTPICK_KEYS) {
    const pre = preMap.get(k) || null;
    const gsB = gsMap.get(k) || null;
    if (!pre && !gsB) continue;
    candidates.push(htPickBaseScore(gsB) > htPickBaseScore(pre) ? gsB : pre);
  }
  return { candidates, gsMap };
}

// Same equivalence-to-a-real-market trick LATEGOAL/QUIET2H use, extended to
// cover this strategy's wider bet set. over05_2H/over15_2H and
// under05_2H/under15_2H re-express as Over/Under (current total + line) FT
// exactly as in equivalentRealMarket()/equivalentRealMarketQuiet2h() (score
// is frozen at the HT snapshot the moment this fires, same as QUIET2H).
// homeScored2H/awayScored2H re-express as BTTS Yes ONLY when that side is
// still scoreless and the opponent already has a goal — the documented
// LATEGOAL equivalence (see CLAUDE.md's "No bookmaker lists any of the 4
// LATEGOAL bet types directly" section), included here since this strategy's
// backtest covers the full key set, unlike LATEGOAL_BETS which dropped these
// three for its OWN selection-quality reasons (not because the equivalence
// itself doesn't hold). homeWins2H/awayWins2H/draw2H/btts2H have no clean FT
// equivalence — left unsupported (message falls back to the internal target
// only, same as LATEGOAL/QUIET2H's own fallback when equivalent is null).
function equivalentRealMarketHtPick(betKey, htSnap) {
  const total = htSnap.home + htSnap.away;
  if (betKey === 'over05_2H')  return { apiKey: 'overTL',  avgTl: total + 0.5, label: `Over ${total + 0.5} FT` };
  if (betKey === 'over15_2H')  return { apiKey: 'overTL',  avgTl: total + 1.5, label: `Over ${total + 1.5} FT` };
  if (betKey === 'under05_2H') return { apiKey: 'underTL', avgTl: total + 0.5, label: `Under ${total + 0.5} FT` };
  if (betKey === 'under15_2H') return { apiKey: 'underTL', avgTl: total + 1.5, label: `Under ${total + 1.5} FT` };
  if (betKey === 'homeScored2H' && htSnap.home === 0 && htSnap.away >= 1) return { apiKey: 'btts', avgTl: null, label: 'BTTS Yes' };
  if (betKey === 'awayScored2H' && htSnap.away === 0 && htSnap.home >= 1) return { apiKey: 'btts', avgTl: null, label: 'BTTS Yes' };
  return null;
}

function htPickFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds) {
  const marketLabel = equivalent ? equivalent.label : bet.label;
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  const verdictLine = realPriceVerdict(marketLabel, actualPrice, liveOdd.fair_odd);
  const kellyLn = kellyLine(actualPrice, liveOddLo.live_p);
  const moveLine = lineMovementLine(odds);
  return buildMessage(
    `HT pick — cross-fit qualifying bet`,
    match,
    `${liveMin}' · HT score ${htSnap.home}-${htSnap.away}${odds.tl_c != null ? ` · TL ${odds.tl_c}` : ''}`,
    [
      `👉 <b>${esc(bet.label)}</b>`,
      verdictLine,
      ...(liveOddLo.live_p != null ? [modelProbLine(liveOddLo.live_p)] : []),
      ...(kellyLn ? [kellyLn] : []),
      ...(moveLine ? [moveLine] : []),
      `📊 ${bet.p.toFixed(0)}% historically vs ${bet.bl.toFixed(0)}% baseline (n=${bet.n}, cross-fit priced by fold ${bet._pricedFold})`,
    ],
  );
}

async function runStrategyHtPick(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;

  if (!cfg.HTPICK_ENABLED) return;
  if (liveMin == null || liveMin < HT_SNAPSHOT_WINDOW[0] || liveMin > HT_SNAPSHOT_WINDOW[1]) return;
  if (!tierAllowed(tier, cfg.HTPICK_TIER)) { flogv(liveMin, label, 'HTPICK', `SKIP: tier=${tier} not in ${cfg.HTPICK_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) return;

  const dedupKey = `${matchId}:htpick`;
  if (htPickDedup.has(dedupKey)) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { flogv(liveMin, label, 'HTPICK', 'SKIP: no HT snapshot captured for this match'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'HTPICK', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true });
  if (!matchCfg) { flogv(liveMin, label, 'HTPICK', 'SKIP: odds incomplete'); return; }

  const favLine = matchCfg.signals.favLine;
  const favSide = matchCfg.signals.favSide;
  const gs = { trigger: 'HT', home_goals: String(htSnap.home), away_goals: String(htSnap.away) };

  // Tier-filter the historical pool itself (not just the alerting match's own
  // tier, which tierAllowed already gated above) before the fold split — this
  // matches backtest_live_ui_split_sample.js's applyTier(), which is what was
  // actually walk-forward validated. L123/LATEGOAL/QUIET2H don't do this (see
  // CLAUDE.md/git history), so this is a deliberate divergence for HTPICK
  // specifically, to keep the live implementation faithful to its own backtest.
  const tierPool = _dbAll.filter(r => tierAllowed(r.league_tier, cfg.HTPICK_TIER));
  const dbA = tierPool.filter(r => r.fold === 'A');
  const dbB = tierPool.filter(r => r.fold === 'B');
  const selA = htPickSelectFold(dbA, matchCfg, gs);
  const selB = htPickSelectFold(dbB, matchCfg, gs);
  const merged = mergeCrossFit(selA.candidates, selB.candidates, _HTPICK_BET_DEFS, htPickQualifies);
  if (!merged.length) { flogv(liveMin, label, 'HTPICK', 'SKIP: no cross-fit qualifying bet'); return; }

  merged.sort((a, b) => (b.z * b.lo / 100) - (a.z * a.lo / 100));
  const bet = merged[0];

  // favG2h/dogG2h are always 0 here — HTPICK fires right at HT, before any
  // 2H goals could have happened yet (same as QUIET2H). homeWins2H/awayWins2H/
  // draw2H/btts2H can't go through computeLiveOdd's single-threshold path
  // (see live_odds.js's computeLiveResult2H/computeLiveBtts2H comments) — they
  // need the SAME fold's favScored2H/homeScored2H/awayScored2H anchor rates
  // that priced `bet` itself, mirroring app.js's buildLiveAdjustedBet dispatch.
  const anchorMap = bet._pricedFold === 'A' ? selA.gsMap : selB.gsMap;
  let liveOdd, liveOddLo;
  if (_2H_RESULT_KEYS.has(bet.k)) {
    const favAnchor = anchorMap.get('favScored2H');
    const dogAnchor = anchorMap.get(favSide === 'HOME' ? 'awayScored2H' : 'homeScored2H');
    if (favAnchor && dogAnchor) {
      const field = _2hResultField(bet.k, favSide);
      const point = computeLiveResult2H(favAnchor.p, dogAnchor.p, liveMin, favLine, 0, 0, false);
      if (point.alreadyDecided) {
        flogv(liveMin, label, 'HTPICK', 'SKIP: result market already decided (no remaining goal-scoring time)');
        return;
      }
      const p = point[field];
      // Phase 0 fix 0.8: joint Monte Carlo CI over favAnchor/dogAnchor's own
      // Wilson intervals, instead of the old "run once with both anchors at
      // their own lo" (invalid joint lower bound — see live_odds.js's
      // comment on mcLiveLo/mcLiveHi for why).
      const loMc = mcLiveLo(favAnchor, dogAnchor, (a, b) => computeLiveResult2H(a, b, liveMin, favLine, 0, 0, false)[field]);
      const hiMc = mcLiveHi(favAnchor, dogAnchor, (a, b) => computeLiveResult2H(a, b, liveMin, favLine, 0, 0, false)[field]);
      const lo = Math.min(p, loMc != null ? loMc : p);
      liveOdd    = { live_p: Math.round(p  * 10) / 10, fair_odd: Math.round(1 / Math.max(p  / 100, 0.001) * 100) / 100 };
      liveOddLo  = { live_p: Math.round(lo * 10) / 10, fair_odd: Math.round(1 / Math.max(lo / 100, 0.001) * 100) / 100 };
    } else {
      liveOdd = liveOddLo = { live_p: null, fair_odd: null };
    }
  } else if (bet.k === 'btts2H') {
    const homeAnchor = anchorMap.get('homeScored2H');
    const awayAnchor = anchorMap.get('awayScored2H');
    if (homeAnchor && awayAnchor) {
      const pointRes = computeLiveBtts2H(homeAnchor.p, awayAnchor.p, liveMin, favLine, 0, 0, favSide, false);
      if (!pointRes || pointRes.alreadyDecided) {
        flogv(liveMin, label, 'HTPICK', 'SKIP: btts2H already decided (no remaining goal-scoring time)');
        return;
      }
      const p = pointRes.live_p;
      const loMc = mcLiveLo(homeAnchor, awayAnchor, (a, b) => {
        const r = computeLiveBtts2H(a, b, liveMin, favLine, 0, 0, favSide, false);
        return r ? r.live_p : null;
      });
      const lo = Math.min(p, loMc != null ? loMc : p);
      liveOdd    = { live_p: p,  fair_odd: p  != null ? Math.round(1 / Math.max(p  / 100, 0.001) * 100) / 100 : null };
      liveOddLo  = { live_p: lo, fair_odd: lo != null ? Math.round(1 / Math.max(lo / 100, 0.001) * 100) / 100 : null };
    } else {
      liveOdd = liveOddLo = { live_p: null, fair_odd: null };
    }
  } else {
    liveOdd = computeLiveOdd(bet.p, bet.k, liveMin, favLine, 0, 0, favSide);
    if (liveOdd.alreadyDecided) {
      flogv(liveMin, label, 'HTPICK', 'SKIP: bet already decided (no remaining goal-scoring time)');
      return;
    }
    liveOddLo = computeLiveOdd(bet.lo, bet.k, liveMin, favLine, 0, 0, favSide);
  }

  const equivalent = equivalentRealMarketHtPick(bet.k, htSnap);
  let apiFootballCheck = null;
  if (equivalent && cfg.APIFOOTBALL_KEY) {
    try {
      apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide, favLine, avgTl: equivalent.avgTl,
      }, cfg.APIFOOTBALL_KEY);
    } catch (e) {
      flogv(liveMin, label, 'HTPICK', `api-football check failed: ${e.message}`);
    }
  }

  const msg = htPickFormat(match, bet, liveMin, htSnap, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds);
  await sendTelegram(msg);
  htPickDedup.mark(dedupKey);
  flog(liveMin, label, 'HTPICK', `ALERT: ${bet.k} p=${bet.p.toFixed(1)}% z=${bet.z.toFixed(2)} n=${bet.n} pricedFold=${bet._pricedFold} liveOdd=${liveOdd.fair_odd} equiv=${equivalent ? equivalent.label : '—'} tier=${tier}`);

  // Only recorded if api-football found a real price for the equivalent
  // market AND it clears the target fair odds — see verifiedGoodPrice.
  const htPickPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  if (verifiedGoodPrice(htPickPrice, liveOdd.fair_odd)) {
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: bet.k, betLabel: bet.label,
      favSide, favLine, tlLine: odds.tl_c,
      priceAtAlert: htPickPrice,
      mo: bet.mo, mo_lo: bet.mo_lo,
      strategy: 'HTPICK', venue: 'soft', minute: liveMin,
      state: { score: `${htSnap.home}-${htSnap.away}`, redCards: 0, half: 2 },
    });
  } else {
    flogv(liveMin, label, 'HTPICK', 'Not recorded to track record — no verified price clearing target.');
  }
}

// ── Strategy NEWMODEL — E8: static/live_model.js as an independent signal ────
// See config.js's NEWMODEL_* block for the full design rationale. OPT-IN,
// OFF by default — the pricing engine itself is not yet walk-forward
// validated against real outcomes (that's E6, a separate follow-up), so this
// exists purely to start accumulating a track record (see track_record.js's
// per-strategy breakdown) without touching L123/LATEGOAL/QUIET2H/HTPICK/
// DASHBOARD in any way.
//
// Trigger: HT window only (same HT_SNAPSHOT_WINDOW/_htSnapshots capture every
// other HT-triggered strategy already uses — no new snapshot mechanism).
//
// Red-card trigger (LIVE_BETTING_PLAN.md Part C 3A "new" bullet): SKIPPED.
// Wiring it would need a live fixture-events poll (red cards) from
// api-football, and nothing in this codebase polls fixture events today —
// telegram/apifootball.js only ever calls /odds/live and /fixtures, never
// /fixtures/events. Adding a per-scan-cycle events poll for every live match
// just to catch a red card promptly would either blow through the 100/day
// notification budget (api_budget.js) or, if throttled enough to fit the
// budget, arrive too late/rarely to be useful as an event trigger — a
// genuinely different scope than "reuse the existing HT window," so it's
// left out of this first cut rather than forced in.
const newModelDedup = new Dedup(24 * 60 * 60 * 1000);
const newModelRecheckDedup = new Dedup(24 * 60 * 60 * 1000);
// 2026-08-29: remembers which matches' HT NEWMODEL pick was an Over-2H-goals
// bet (over05_2H/over15_2H), so runStrategyNewModelRecheck can re-check ONLY
// those specific matches later in the half — reusing LATEGOAL's own proven
// 68'-72' window rather than inventing a new one. Cleared (a) once the bet
// resolves/busts, (b) after the recheck fires or is skipped, or (c) by the
// same natural process-restart reset every other in-memory map here has.
const _newModelPickTracker = new Map();

// Standard TL line for the Over/Under FT candidates: the match's own closing
// Total Line, unrounded — so the feed's own ov_c/un_c prices (quoted exactly
// at that line) can be used as a zero-cost, already-verified market price,
// the same trick L123's liveOddsForBet() relies on for its 4 direct-price
// bet types.
function newModelOuLine(odds) {
  return odds.tl_c != null ? odds.tl_c : (odds.tl_o != null ? odds.tl_o : 2.5);
}

// pct: model probability (0-100, i.e. already *100). marketOdds: decimal odds
// or null. Returns { edgePp, marketImpliedPct } or nulls if no market price.
function newModelEdge(pct, marketOdds) {
  if (marketOdds == null || !(marketOdds > 1)) return { edgePp: null, marketImpliedPct: null };
  const marketImpliedPct = 100 / marketOdds;
  return { edgePp: pct - marketImpliedPct, marketImpliedPct };
}

function newModelFormat(match, cand, liveMin, htSnap, odds) {
  const row = cand.row;
  const lo = row.lo != null ? row.lo * 100 : null;
  const p = row.p * 100;
  const hi = row.hi != null ? row.hi * 100 : null;
  // overTL/underTL's "market price" is odds.ov_c/un_c — per buildCfgFromLiveOdds's
  // own header comment (static/app.js) these fields hold the PRE-MATCH CLOSING
  // price and do not get re-scraped/updated once the match kicks off, so by HT
  // this is NOT a live in-play quote — it has not moved for anything that
  // happened in the first half (goals, cards, pace). A backtest of this exact
  // check (telegram/research/backtest_newmodel_ou_v2.js) showed a large
  // apparent "edge" that is very plausibly just the model correctly using the
  // real HT score while the reference price is stale, not a real exploitable
  // edge against an actual live market — see that report's caveats. Never
  // present this as a live-verified price; always say so plainly so a real
  // bet isn't placed on the strength of a false "✅ ODDS OK".
  // 2026-08-29: shortened — same warning, fewer words (full rationale above
  // unchanged). Also dropped modelProbLine (redundant with the CI line
  // below) and lineMovementLine (tangential pre-match context), and folded
  // the edge-vs-market pp into the CI line instead of its own line.
  const isStaleOuCheck = cand.betKey === 'overTL' || cand.betKey === 'underTL';
  let verdictLine;
  if (isStaleOuCheck && cand.marketOdds != null) {
    const clears = row.min_back_odds == null || cand.marketOdds >= row.min_back_odds;
    verdictLine = `${clears ? '⚠️' : '❌'} Target @${row.min_back_odds != null ? row.min_back_odds.toFixed(2) : '—'} · Pre-match price @${cand.marketOdds.toFixed(2)} (not live — check your bookmaker)`;
  } else if (cand.marketOdds != null) {
    verdictLine = realPriceVerdict(cand.label, cand.marketOdds, row.min_back_odds);
  } else {
    verdictLine = `ℹ️ Target @${row.min_back_odds != null ? row.min_back_odds.toFixed(2) : '—'} · No live price check available — check Bet365 yourself for the current price.`;
  }
  const kellyLn = cand.marketOdds != null ? kellyLine(cand.marketOdds, lo) : null;
  const edgeSuffix = cand.edgePp != null ? `, edge ${cand.edgePp >= 0 ? '+' : ''}${cand.edgePp.toFixed(1)}pp` : '';
  const ciLine = lo != null && hi != null
    ? `🧪 p=${p.toFixed(1)}% (CI ${lo.toFixed(1)}–${hi.toFixed(1)}%) — UNVALIDATED${edgeSuffix}`
    : `🧪 p=${p.toFixed(1)}% — UNVALIDATED${edgeSuffix}`;
  return buildMessage(
    `🟣 NEWMODEL — HT reprice`,
    match,
    `${liveMin}' · HT score ${htSnap.home}-${htSnap.away}${odds.tl_c != null ? ` · TL ${odds.tl_c}` : ''}`,
    [
      `👉 <b>${esc(cand.label)}</b>`,
      verdictLine,
      ...(kellyLn ? [kellyLn] : []),
      ciLine,
    ],
  );
}

async function runStrategyNewModel(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;

  if (!cfg.NEWMODEL_ENABLED) return;
  if (liveMin == null || liveMin < HT_SNAPSHOT_WINDOW[0] || liveMin > HT_SNAPSHOT_WINDOW[1]) return;
  if (!tierAllowed(tier, cfg.NEWMODEL_TIER)) { flogv(liveMin, label, 'NEWMODEL', `SKIP: tier=${tier} not in ${cfg.NEWMODEL_TIER}`); return; }

  const dedupKey = `${matchId}:newmodel`;
  if (newModelDedup.has(dedupKey)) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { flogv(liveMin, label, 'NEWMODEL', 'SKIP: no HT snapshot captured for this match'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'NEWMODEL', 'SKIP: no Bet365 odds'); return; }
  if (odds.ah_hc == null) { flogv(liveMin, label, 'NEWMODEL', 'SKIP: no closing AH line'); return; }

  let boot;
  try { boot = LM.init(); } catch (e) { flogv(liveMin, label, 'NEWMODEL', `SKIP: LiveModel init failed: ${e.message}`); return; }
  if (!boot.hazardLoaded) { flogv(liveMin, label, 'NEWMODEL', 'SKIP: goal_hazard.json not loaded'); return; }

  const ouLine = newModelOuLine(odds);
  const state = {
    ah_line: odds.ah_hc, tl: odds.tl_c != null ? odds.tl_c : odds.tl_o,
    tier,
    home_goals: htSnap.home, away_goals: htSnap.away,
    ht_home_goals: htSnap.home, ht_away_goals: htSnap.away,
    red_h: 0, red_a: 0, // no red-card feed — see header comment; treated as 11v11
  };

  // ── Per-match implied lambda (fixes the bucket-fallback circularity) ──────
  // Previously this state object only set ah_line/tl, so static/live_model.js's
  // _normState() silently fell back to lambdaFromLookup() — a bucket MEDIAN
  // over thousands of historical matches sharing the (line, TL, tier) cell,
  // not a per-match fit. That produced a near-tautological backtest result
  // (comparing a bucket-average price against individual draws from the same
  // population). live_lambda_solver.js solves a real per-match (lambda_h,
  // lambda_a) from ONLY the information the live Bet365 feed actually has —
  // AH line + AH odds, Total Line + O/U odds — with rho fixed at a
  // tier-specific constant (see that module's header). Falls back to the
  // bucket lookup (by simply leaving lambda_h/lambda_a unset) if the solver
  // fails or the odds needed for it are missing/malformed — never crashes,
  // never silently skips the strategy.
  let lambdaSource = 'bucket_fallback';
  let lambdaSolveDetail = null;
  const solved = solveLambdaFromOdds({
    ahLine: odds.ah_hc,
    ahHomeOdds: odds.ho_c,
    ahAwayOdds: odds.ao_c,
    tl: state.tl,
    overOdds: odds.ov_c,
    underOdds: odds.un_c,
    tier,
  });
  if (solved.ok) {
    state.lambda_h = solved.lambda_h;
    state.lambda_a = solved.lambda_a;
    state.rho = solved.rho;
    lambdaSource = 'per_match_solver';
    lambdaSolveDetail = `residualNorm=${solved.residualNorm.toFixed(5)} method=${solved.method} converged=${solved.converged}`;
  } else {
    lambdaSolveDetail = `solver failed: ${solved.error}`;
  }
  // Auditable per-alert: which lambda source actually priced this pick.
  flogv(liveMin, label, 'NEWMODEL', `lambda source=${lambdaSource} (${lambdaSolveDetail})`);

  // 2026-08-29: scoped to Over/Under FT, BTTS, and Over 0.5/1.5 2H — the
  // market families with (a) real historical walk-forward validation behind
  // the underlying goal-occurrence signal (LATEGOAL/QUIET2H's own
  // over05_2H/under05_2H/under15_2H) and (b) a genuine live price check path
  // (BTTS + over05_2H/over15_2H via api-football's equivalent-market trick,
  // same one LATEGOAL/HTPICK already use; O/U-FT via the feed, caveat still
  // applies — see newModelFormat's isStaleOuCheck disclosure). The 2H-result
  // (home/draw/away) leg was removed earlier — never price-verifiable, never
  // backtested as its own signal. Under05_2H/Under15_2H deliberately NOT
  // added here even though QUIET2H covers them: unlike Over-type bets, an
  // Under bet's correct entry point is right at HT (every extra minute
  // survived without a goal is already priced in by an efficient market, so
  // there's no "wait for the market to lag" edge the way there can be for
  // Over bets) — QUIET2H already owns that entry point.
  const over05Line = 0.5, over15Line = 1.5; // 2H-remainder lines
  const specs = [
    { type: 'over',  line: ouLine,      scope: 'match' },
    { type: 'under', line: ouLine,      scope: 'match' },
    { type: 'btts',  scope: 'match', yes: true },
    { type: 'over',  line: over05Line,  scope: 'half' }, // over05_2H equivalent
    { type: 'over',  line: over15Line,  scope: 'half' }, // over15_2H equivalent
  ];
  let rows;
  try {
    rows = LM.priceLadder(specs, state, 'HT', { samples: cfg.NEWMODEL_MC_SAMPLES });
  } catch (e) {
    flogv(liveMin, label, 'NEWMODEL', `SKIP: pricing failed: ${e.message}`);
    return;
  }
  const [rOver, rUnder, rBtts, rOver05_2h, rOver15_2h] = rows;
  const htTotal = htSnap.home + htSnap.away;

  // ── Step 1: Over/Under FT vs the feed's own closing O/U price — zero API
  // cost, same trick L123's liveOddsForBet() already relies on.
  const overEdge  = newModelEdge(rOver.lo  * 100, odds.ov_c);
  const underEdge = newModelEdge(rUnder.lo * 100, odds.un_c);
  const ouCandidates = [
    { label: `Over ${ouLine} FT`,  betKey: 'overTL',  row: rOver,  marketOdds: odds.ov_c ?? null, edgePp: overEdge.edgePp },
    { label: `Under ${ouLine} FT`, betKey: 'underTL', row: rUnder, marketOdds: odds.un_c ?? null, edgePp: underEdge.edgePp },
  ].filter(c => c.edgePp != null);
  ouCandidates.sort((a, b) => b.edgePp - a.edgePp);

  let chosen = null;
  if (ouCandidates.length && ouCandidates[0].edgePp >= cfg.NEWMODEL_MIN_EDGE_PP) {
    chosen = ouCandidates[0];
  } else {
    // ── Step 2: BTTS / Over05_2H / Over15_2H via api-football — only ONE
    // budgeted call, spent on whichever of the three the model itself looks
    // most confident about (avoids spending budget on a coinflip that could
    // never clear the edge bar anyway, and avoids tripling the api-football
    // cost per alert now that there are 3 checkable candidates instead of 1).
    const apiCandidates = [
      { betKey: 'btts',      row: rBtts,      apiKey: 'btts',   avgTl: null,             label: 'BTTS Yes' },
      { betKey: 'over05_2H', row: rOver05_2h, apiKey: 'overTL', avgTl: htTotal + 0.5,    label: `Over ${htTotal + 0.5} FT (2H: Over 0.5)` },
      { betKey: 'over15_2H', row: rOver15_2h, apiKey: 'overTL', avgTl: htTotal + 1.5,    label: `Over ${htTotal + 1.5} FT (2H: Over 1.5)` },
    ]
      .map(c => ({ ...c, conf: Math.max(c.row.lo * 100, 100 - c.row.hi * 100) }))
      .filter(c => c.conf >= 55)
      .sort((a, b) => b.conf - a.conf);

    if (cfg.APIFOOTBALL_KEY && apiCandidates.length) {
      const top = apiCandidates[0];
      try {
        const check = await verifyBet365Price(top.apiKey, {
          matchId, homeTeam: match.home_team, awayTeam: match.away_team,
          favSide: odds.ah_hc < 0 ? 'HOME' : 'AWAY', favLine: Math.abs(odds.ah_hc), avgTl: top.avgTl,
        }, cfg.APIFOOTBALL_KEY);
        if (check.supported && check.odds != null) {
          const edge = newModelEdge(top.row.lo * 100, check.odds);
          if (edge.edgePp != null && edge.edgePp >= cfg.NEWMODEL_MIN_EDGE_PP) {
            chosen = { label: top.label, betKey: top.betKey, row: top.row, marketOdds: check.odds, edgePp: edge.edgePp };
          }
        }
      } catch (e) {
        flogv(liveMin, label, 'NEWMODEL', `api-football ${top.betKey} check failed: ${e.message}`);
      }
    }
  }

  // ── Step 3: unverified fallback — fires when no market price was found or
  // reachable at all for anything above (no api-football key/budget, or the
  // feed itself has no O/U price this match) — this is what keeps alerts
  // firing even with api-football unavailable, gated on a stricter raw-
  // confidence floor since there's no price to check the edge against.
  if (!chosen) {
    const unverified = [
      ...(ouCandidates.length ? [] : [
        { label: `Over ${ouLine} FT`,  betKey: 'overTL',  row: rOver,  marketOdds: null, edgePp: null },
        { label: `Under ${ouLine} FT`, betKey: 'underTL', row: rUnder, marketOdds: null, edgePp: null },
      ]),
      { label: 'BTTS Yes', betKey: 'btts', row: rBtts, marketOdds: null, edgePp: null },
      { label: `Over ${htTotal + 0.5} FT (2H: Over 0.5)`, betKey: 'over05_2H', row: rOver05_2h, marketOdds: null, edgePp: null },
      { label: `Over ${htTotal + 1.5} FT (2H: Over 1.5)`, betKey: 'over15_2H', row: rOver15_2h, marketOdds: null, edgePp: null },
    ].filter(c => c.row.lo != null && c.row.lo * 100 >= cfg.NEWMODEL_MIN_LO_UNVERIFIED);
    unverified.sort((a, b) => b.row.lo - a.row.lo);
    if (unverified.length) chosen = unverified[0];
  }

  if (!chosen) { flogv(liveMin, label, 'NEWMODEL', 'SKIP: no candidate cleared the edge/confidence bar'); return; }

  const msg = newModelFormat(match, chosen, liveMin, htSnap, odds);
  await sendTelegram(msg);
  newModelDedup.mark(dedupKey);
  flog(liveMin, label, 'NEWMODEL', `ALERT: ${chosen.label} p=${(chosen.row.p * 100).toFixed(1)}% lo=${(chosen.row.lo * 100).toFixed(1)}% edge=${chosen.edgePp != null ? chosen.edgePp.toFixed(1) + 'pp' : 'unverified'} tier=${tier} lambdaSource=${lambdaSource}`);

  // 2026-08-29: if the HT pick was an Over-2H-goals bet, remember it so
  // runStrategyNewModelRecheck can re-check it at 68'-72' if it still hasn't
  // happened — see that function's header comment.
  if (chosen.betKey === 'over05_2H' || chosen.betKey === 'over15_2H') {
    _newModelPickTracker.set(matchId, { betKey: chosen.betKey, htTotal, firedAtMin: liveMin });
  }

  // track_record.js — logs regardless of verified/unverified (unlike
  // L123/LATEGOAL/QUIET2H/HTPICK/DASHBOARD's verifiedGoodPrice() gate) since
  // this strategy's whole purpose right now is accumulating a track record to
  // decide whether the model has any edge at all (E6) — excluding unverified
  // picks would bias that record toward only the O/U-feed-price cases.
  recordAlert({
    matchId, homeTeam: match.home_team, awayTeam: match.away_team,
    league: match.league, tier,
    fixtureId: null, betKey: chosen.betKey, betLabel: chosen.label,
    favSide: odds.ah_hc < 0 ? 'HOME' : 'AWAY', favLine: Math.abs(odds.ah_hc),
    // overTL/underTL settle against `tlLine` in track_record.js — use the
    // exact line this alert priced (ouLine), not just whatever odds.tl_c
    // happens to be (they're usually the same value, but ouLine is the one
    // actually fed into LiveModel and shown in the message).
    tlLine: (chosen.betKey === 'overTL' || chosen.betKey === 'underTL') ? ouLine : odds.tl_c,
    priceAtAlert: chosen.marketOdds,
    mo: chosen.row.fair_odds ?? null, mo_lo: chosen.row.min_back_odds ?? null,
    strategy: 'NEWMODEL',
    venue: 'soft',
    minute: liveMin,
    state: { score: `${htSnap.home}-${htSnap.away}`, redCards: 0, half: 2, lambdaSource },
  });
}

// 2026-08-29: simplified — same rationale as newModelFormat above.
function newModelRecheckFormat(match, cand, liveMin, htSnap, curScore, odds, pick) {
  const row = cand.row;
  const lo = row.lo != null ? row.lo * 100 : null;
  const p = row.p * 100;
  const hi = row.hi != null ? row.hi * 100 : null;
  const verdictLine = cand.marketOdds != null
    ? realPriceVerdict(cand.label, cand.marketOdds, row.min_back_odds)
    : `ℹ️ Target @${row.min_back_odds != null ? row.min_back_odds.toFixed(2) : '—'} · No live price check available — check Bet365 yourself for the current price.`;
  const kellyLn = cand.marketOdds != null ? kellyLine(cand.marketOdds, lo) : null;
  const edgeSuffix = cand.edgePp != null ? `, edge ${cand.edgePp >= 0 ? '+' : ''}${cand.edgePp.toFixed(1)}pp` : '';
  const ciLine = lo != null && hi != null
    ? `🧪 p=${p.toFixed(1)}% (CI ${lo.toFixed(1)}–${hi.toFixed(1)}%) — UNVALIDATED${edgeSuffix}`
    : `🧪 p=${p.toFixed(1)}% — UNVALIDATED${edgeSuffix}`;
  const origLabel = pick.betKey === 'over05_2H' ? 'Over 0.5 2H' : 'Over 1.5 2H';
  return buildMessage(
    `🟣 NEWMODEL — 2H recheck (still hasn't happened)`,
    match,
    `${liveMin}' · HT pick was ${origLabel} at ${pick.firedAtMin}' · now ${curScore.home}-${curScore.away} (HT was ${htSnap.home}-${htSnap.away})`,
    [
      `👉 <b>${esc(cand.label)}</b>`,
      verdictLine,
      ...(kellyLn ? [kellyLn] : []),
      ciLine,
    ],
  );
}

// 2026-08-29: re-checks NEWMODEL's own Over-2H-goals HT pick (over05_2H /
// over15_2H) at 68'-72' — LATEGOAL's own proven trigger window (reused
// rather than inventing a new one) — IF it still hasn't happened. This is
// the "wait and see if the market lagged" pattern the user asked for, and
// it deliberately only applies to Over-type bets (over05_2H/over15_2H) —
// see runStrategyNewModel's header comment on why Under-type bets don't get
// this treatment (their correct entry point is HT itself, not a later
// recheck). Prices the SAME market again at the current, later minute — the
// same gamma-Poisson update now reflects however many 2H goals (0 or 1,
// since 2+ would already have resolved the bet) have happened since HT.
async function runStrategyNewModelRecheck(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;

  if (!cfg.NEWMODEL_ENABLED) return;
  if (liveMin == null || liveMin < cfg.LATEGOAL_TRIGGER_WINDOW[0] || liveMin > cfg.LATEGOAL_TRIGGER_WINDOW[1]) return;

  const pick = _newModelPickTracker.get(matchId);
  if (!pick) return; // NEWMODEL's HT pick for this match wasn't an Over-2H bet (or there was no HT pick)

  const dedupKey = `${matchId}:newmodel_recheck`;
  if (newModelRecheckDedup.has(dedupKey)) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { _newModelPickTracker.delete(matchId); return; }

  const curScore = parseScoreStr(match.score);
  if (!curScore) return;
  const goalsSinceHt = (curScore.home - htSnap.home) + (curScore.away - htSnap.away);
  const neededMoreGoals = pick.betKey === 'over05_2H' ? 1 : 2;
  if (goalsSinceHt >= neededMoreGoals) {
    flogv(liveMin, label, 'NEWMODEL', `RECHECK SKIP: ${pick.betKey} already happened (goals since HT=${goalsSinceHt})`);
    _newModelPickTracker.delete(matchId);
    return;
  }

  const odds = match.bet365_odds;
  if (!odds || odds.ah_hc == null) { flogv(liveMin, label, 'NEWMODEL', 'RECHECK SKIP: no closing AH line'); return; }

  let boot;
  try { boot = LM.init(); } catch (e) { flogv(liveMin, label, 'NEWMODEL', `RECHECK SKIP: LiveModel init failed: ${e.message}`); return; }
  if (!boot.hazardLoaded) return;

  const state = {
    ah_line: odds.ah_hc, tl: odds.tl_c != null ? odds.tl_c : odds.tl_o,
    tier,
    home_goals: curScore.home, away_goals: curScore.away,
    ht_home_goals: htSnap.home, ht_away_goals: htSnap.away,
    red_h: 0, red_a: 0, // no red-card feed — see runStrategyNewModel's header comment
  };
  let lambdaSource = 'bucket_fallback';
  const solved = solveLambdaFromOdds({
    ahLine: odds.ah_hc, ahHomeOdds: odds.ho_c, ahAwayOdds: odds.ao_c,
    tl: state.tl, overOdds: odds.ov_c, underOdds: odds.un_c, tier,
  });
  if (solved.ok) {
    state.lambda_h = solved.lambda_h; state.lambda_a = solved.lambda_a; state.rho = solved.rho;
    lambdaSource = 'per_match_solver';
  }

  const line = pick.betKey === 'over05_2H' ? 0.5 : 1.5;
  let row;
  try {
    row = LM.priceMarket({ type: 'over', line, scope: 'half' }, state, String(liveMin), { samples: cfg.NEWMODEL_MC_SAMPLES });
  } catch (e) {
    flogv(liveMin, label, 'NEWMODEL', `RECHECK SKIP: pricing failed: ${e.message}`);
    return;
  }

  // Invariant of how many (0 or 1) 2H goals have happened so far, as long as
  // the bet hasn't already resolved — see header comment's math: the
  // equivalent FT total-target is always htTotal + (0.5 for over05_2H,
  // 1.5 for over15_2H), never needs recomputing against the current score.
  const avgTl = pick.htTotal + (pick.betKey === 'over05_2H' ? 0.5 : 1.5);
  const recheckLabel = `Over ${avgTl} FT (2H: ${pick.betKey === 'over05_2H' ? 'Over 0.5' : 'Over 1.5'})`;

  let chosen = null;
  if (cfg.APIFOOTBALL_KEY) {
    try {
      const check = await verifyBet365Price('overTL', {
        matchId, homeTeam: match.home_team, awayTeam: match.away_team,
        favSide: odds.ah_hc < 0 ? 'HOME' : 'AWAY', favLine: Math.abs(odds.ah_hc), avgTl,
      }, cfg.APIFOOTBALL_KEY);
      if (check.supported && check.odds != null) {
        const edge = newModelEdge(row.lo * 100, check.odds);
        if (edge.edgePp != null && edge.edgePp >= cfg.NEWMODEL_MIN_EDGE_PP) {
          chosen = { label: recheckLabel, betKey: pick.betKey, row, marketOdds: check.odds, edgePp: edge.edgePp };
        }
      }
    } catch (e) {
      flogv(liveMin, label, 'NEWMODEL', `RECHECK api-football check failed: ${e.message}`);
    }
  }
  // Unverified fallback — fires even without a working api-football key,
  // same as the HT alert's own Step 3.
  if (!chosen && row.lo != null && row.lo * 100 >= cfg.NEWMODEL_MIN_LO_UNVERIFIED) {
    chosen = { label: recheckLabel, betKey: pick.betKey, row, marketOdds: null, edgePp: null };
  }

  _newModelPickTracker.delete(matchId); // one recheck attempt per match, whether it fires or not

  if (!chosen) { flogv(liveMin, label, 'NEWMODEL', 'RECHECK SKIP: no longer clears the edge/confidence bar'); return; }

  const msg = newModelRecheckFormat(match, chosen, liveMin, htSnap, curScore, odds, pick);
  await sendTelegram(msg);
  newModelRecheckDedup.mark(dedupKey);
  flog(liveMin, label, 'NEWMODEL', `RECHECK ALERT: ${chosen.label} p=${(chosen.row.p * 100).toFixed(1)}% lo=${(chosen.row.lo * 100).toFixed(1)}% edge=${chosen.edgePp != null ? chosen.edgePp.toFixed(1) + 'pp' : 'unverified'} tier=${tier} lambdaSource=${lambdaSource}`);

  // Tagged as its own strategy ('NEWMODEL_RECHECK', not 'NEWMODEL') so the
  // digest's by-strategy breakdown can answer, once enough data accumulates,
  // whether waiting for confirmation actually helps or hurts vs. betting the
  // HT pick immediately.
  recordAlert({
    matchId, homeTeam: match.home_team, awayTeam: match.away_team,
    league: match.league, tier,
    fixtureId: null, betKey: chosen.betKey, betLabel: chosen.label,
    favSide: odds.ah_hc < 0 ? 'HOME' : 'AWAY', favLine: Math.abs(odds.ah_hc),
    tlLine: odds.tl_c,
    priceAtAlert: chosen.marketOdds,
    mo: chosen.row.fair_odds ?? null, mo_lo: chosen.row.min_back_odds ?? null,
    strategy: 'NEWMODEL_RECHECK',
    venue: 'soft',
    minute: liveMin,
    state: { score: `${curScore.home}-${curScore.away}`, redCards: 0, half: 2, lambdaSource },
  });
}

// ── Strategy FOCUS — 1T/2T Over/Under 0.5/1.5 watch ──────────────────────────
// See config.js's FOCUS_* block and focus_select.js's header for the full
// design rationale. Two entry points: runStrategyFocusPreMatch (the 3
// pre-kickoff 1H keys, fired in the same style of window L123 uses) and
// runStrategyFocusHt (the 4 HT-fired 2H keys). Both just check the live
// match against focus_configs.json's already-validated cells — no live
// argmax/threshold sweep of their own.
const focusDedup = new Dedup(24 * 60 * 60 * 1000);
const FOCUS_1H_KEYS = focusLib.FOCUS_KEYS.filter(k => focusLib.FOCUS_HALF[k] === '1H');
const FOCUS_2H_KEYS = focusLib.FOCUS_KEYS.filter(k => focusLib.FOCUS_HALF[k] === '2H');

function focusFormat(match, key, cell, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, minuteScore) {
  const marketLabel = equivalent ? equivalent.label : focusLib.FOCUS_LABELS[key];
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  const verdictLine = realPriceVerdict(marketLabel, actualPrice, liveOdd.fair_odd);
  const kellyLn = kellyLine(actualPrice, liveOddLo.live_p);
  const f = cell.filters;
  return buildMessage(
    `🥅 FOCUS — ${focusLib.FOCUS_LABELS[key]}`,
    match,
    minuteScore,
    [
      `👉 <b>${esc(focusLib.FOCUS_LABELS[key])}</b>`,
      verdictLine,
      ...(kellyLn ? [kellyLn] : []),
      modelProbLine(liveOddLo.live_p ?? cell.live.lo),
      `📊 ${cell.live.p.toFixed(0)}% historically (n=${cell.live.n}) — config: fav ${f.fav_line}/${f.fav_side}, TL ${f.tl_band}, ${f.tier}, TLmove ${f.tl_move}, O/Umove ${f.over_move}${f.ht_state ? ', HT ' + f.ht_state : ''}`,
      `📈 Offline validation: ${cell.pooledHitPct.toFixed(0)}% over ${cell.monthsSeen} held-out months (${cell.monthsPositive} positive), ROI@model-price ${cell.pooledRoi.toFixed(1)}% (n=${cell.pooledN}) — see BETTING_EDGE_ANALYSIS.md`,
    ],
  );
}

async function runStrategyFocusPreMatch(match, ctx) {
  const { matchId, label, tier, toKickoff } = ctx;
  if (!cfg.FOCUS_ENABLED) return;
  if (!_dbAll || !_dbAll.length) return;

  const odds = match.bet365_odds;
  if (!odds) { flogv(null, label, 'FOCUS', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true, OVER_ODDS_ON: true, UNDER_ODDS_ON: true });
  if (!matchCfg) { flogv(null, label, 'FOCUS', 'SKIP: odds incomplete'); return; }

  for (const key of FOCUS_1H_KEYS) {
    const dedupKey = `${matchId}:focus:${key}`;
    if (focusDedup.has(dedupKey)) continue;

    const cell = focusSelect.findMatchingCell(key, matchCfg.signals, tier, odds, null);
    if (!cell) { flogv(null, label, 'FOCUS', `SKIP ${key}: no validated config matches this match`); continue; }

    const live = focusSelect.priceCellLive(_dbAll, key, cell.cellKey, cell.isHalf2);
    if (!live) { flogv(null, label, 'FOCUS', `SKIP ${key}: live pool too thin (< ${focusSelect.MIN_LIVE_N})`); continue; }
    cell.live = live;

    // Pre-kickoff — always minute 0, no goals yet.
    const liveOdd   = computeLive1HOdd(live.p,  key, 0);
    const liveOddLo = computeLive1HOdd(live.lo, key, 0);

    // No real-market equivalence exists for a 1H key fired pre-kickoff (the
    // "score is still 0-0" reduction LATEGOAL/QUIET2H use only applies once
    // some of the match has already been played with no goal) — always
    // unverified; api-football has no half-specific O/U market anyway (see
    // apifootball.js's SUPPORTED set).
    const msg = focusFormat(match, key, cell, liveOdd, liveOddLo, null, null, odds, `Kickoff in ${Math.round(toKickoff)}m`);
    await sendOrLog('FOCUS', cfg.FOCUS_ALERTS, msg, match);
    focusDedup.mark(dedupKey);
    flog(null, label, 'FOCUS', `ALERT: ${key} p=${live.p.toFixed(1)}% n=${live.n} liveOdd=${liveOdd.fair_odd} tier=${tier}`);
    // No market price for 1H keys pre-kickoff — recorded at its target price only.
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier, fixtureId: null, betKey: key, betLabel: focusLib.FOCUS_LABELS[key],
      favSide: matchCfg?.signals?.favSide ?? null, favLine: matchCfg?.signals?.favLine ?? null, tlLine: odds.tl_c,
      priceAtAlert: null, verified: false, minOdds: liveOdd.fair_odd, pModel: liveOddLo.live_p,
      mo: parseFloat((100 / live.p).toFixed(2)), mo_lo: parseFloat((100 / live.lo).toFixed(2)),
      kickoff_time: match.kickoff_time || null, sent: !!cfg.FOCUS_ALERTS,
      strategy: 'FOCUS', venue: 'soft', minute: null, state: { score: null, redCards: 0, half: 1 },
    });
  }
}

async function runStrategyFocusHt(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;
  if (!cfg.FOCUS_ENABLED) return;
  if (liveMin == null || liveMin < HT_SNAPSHOT_WINDOW[0] || liveMin > HT_SNAPSHOT_WINDOW[1]) return;
  if (!_dbAll || !_dbAll.length) return;

  const htSnap = _htSnapshots.get(matchId);
  if (!htSnap) { flogv(liveMin, label, 'FOCUS', 'SKIP: no HT snapshot captured for this match'); return; }

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'FOCUS', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, { LINE_MOVE_ON: true, FAV_ODDS_ON: true, DOG_ODDS_ON: true, TL_MOVE_ON: true, OVER_ODDS_ON: true, UNDER_ODDS_ON: true });
  if (!matchCfg) { flogv(liveMin, label, 'FOCUS', 'SKIP: odds incomplete'); return; }

  const favSide = matchCfg.signals.favSide;
  const favHt = favSide === 'HOME' ? htSnap.home : htSnap.away;
  const dogHt = favSide === 'HOME' ? htSnap.away : htSnap.home;

  for (const key of FOCUS_2H_KEYS) {
    const dedupKey = `${matchId}:focus:${key}`;
    if (focusDedup.has(dedupKey)) continue;

    const cell = focusSelect.findMatchingCell(key, matchCfg.signals, tier, odds, { favHt, dogHt });
    if (!cell) { flogv(liveMin, label, 'FOCUS', `SKIP ${key}: no validated config matches this match`); continue; }

    const live = focusSelect.priceCellLive(_dbAll, key, cell.cellKey, cell.isHalf2);
    if (!live) { flogv(liveMin, label, 'FOCUS', `SKIP ${key}: live pool too thin (< ${focusSelect.MIN_LIVE_N})`); continue; }
    cell.live = live;

    // favG2h/dogG2h are always 0 — this fires right as the 2nd half starts.
    const liveOdd   = computeLiveOdd(live.p,  key, liveMin, matchCfg.signals.favLine, 0, 0, favSide);
    const liveOddLo = computeLiveOdd(live.lo, key, liveMin, matchCfg.signals.favLine, 0, 0, favSide);

    const equivalent = focusSelect.equivalentRealMarketFocus2h(key, htSnap.home, htSnap.away);
    let apiFootballCheck = null;
    if (equivalent && cfg.APIFOOTBALL_KEY) {
      try {
        apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
          matchId, homeTeam: match.home_team, awayTeam: match.away_team,
          favSide, favLine: matchCfg.signals.favLine, avgTl: equivalent.avgTl,
        }, cfg.APIFOOTBALL_KEY);
      } catch (e) {
        flogv(liveMin, label, 'FOCUS', `api-football check failed: ${e.message}`);
      }
    }

    const msg = focusFormat(match, key, cell, liveOdd, liveOddLo, equivalent, apiFootballCheck, odds, `${liveMin}' · HT score ${htSnap.home}-${htSnap.away} · TL ${odds.tl_c ?? '—'}`);
    await sendOrLog('FOCUS', cfg.FOCUS_ALERTS, msg, match);
    focusDedup.mark(dedupKey);
    flog(liveMin, label, 'FOCUS', `ALERT: ${key} p=${live.p.toFixed(1)}% n=${live.n} liveOdd=${liveOdd.fair_odd} equiv=${equivalent ? equivalent.label : '—'} tier=${tier}`);

    const focusPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: key, betLabel: focusLib.FOCUS_LABELS[key],
      favSide, favLine: matchCfg.signals.favLine, tlLine: odds.tl_c,
      priceAtAlert: focusPrice, verified: verifiedGoodPrice(focusPrice, liveOdd.fair_odd),
      minOdds: liveOdd.fair_odd, pModel: liveOddLo.live_p, equivalent: equivalent ? equivalent.label : null,
      mo: parseFloat((100 / live.p).toFixed(2)), mo_lo: parseFloat((100 / live.lo).toFixed(2)),
      kickoff_time: kickoffFor(match, liveMin), sent: !!cfg.FOCUS_ALERTS,
      strategy: 'FOCUS', venue: 'soft', minute: liveMin,
      state: { score: `${htSnap.home}-${htSnap.away}`, redCards: 0, half: 2 },
    });
  }
}

// ── Strategy LIVEWATCH — live probability threshold watch ───────────────────
// See config.js's LIVEWATCH_* block for the full rationale: unlike FOCUS
// (which only fires on a pre-validated offline cell, at one fixed window),
// this runs every scan cycle throughout the match and fires the moment the
// live-decayed historical probability for ANY of the 7 focus keys clears
// LIVEWATCH_THRESHOLD_PCT — explicitly unvalidated, a real-time convenience
// alert on numbers you can already see in the web UI's "1T/2T Goals Focus"
// panel, not a backtested strategy.
//
// Fires once per match+key, same 24h-Dedup discipline every other strategy
// here uses — "live-updated every scan" applies to the WEB UI's Live tab
// (already re-polls and recomputes every cycle), NOT to the Telegram
// message, which should stay a single one-shot alert (2026-08-29 clarified).
const liveWatchDedup = new Dedup(24 * 60 * 60 * 1000);

// "Team to score" keys, added alongside the 7 focus_lib.FOCUS_KEYS at the
// user's request (2026-08-29) — NOT part of focus_lib.FOCUS_KEYS (not
// offline-validated by focus_config_search.js/Strategy FOCUS), but already
// fully supported by engine.js's BETS list and both live-decay functions
// (_1H_BETS_SET/_2H_BETS_SET in live_odds.js both include homeScored*/
// awayScored*), so no new pricing logic was needed to add them here.
const LIVEWATCH_EXTRA_LABELS = {
  homeScored1H: 'Home to score (1H)',
  awayScored1H: 'Away to score (1H)',
  homeScored2H: 'Home to score (2H)',
  awayScored2H: 'Away to score (2H)',
};
const LIVEWATCH_EXTRA_HALF = { homeScored1H: '1H', awayScored1H: '1H', homeScored2H: '2H', awayScored2H: '2H' };
const LIVEWATCH_ALL_KEYS = [...focusLib.FOCUS_KEYS, ...Object.keys(LIVEWATCH_EXTRA_LABELS)];
function liveWatchLabel(key) { return focusLib.FOCUS_LABELS[key] || LIVEWATCH_EXTRA_LABELS[key] || key; }
function liveWatchHalf(key) { return focusLib.FOCUS_HALF[key] || LIVEWATCH_EXTRA_HALF[key]; }

// Historical pool for a key: fav_line/side + closing-TL band, falling back
// to the line-only pool if the band is too thin — same pattern QUIET2H's own
// base-pool selection uses. `lineBase` (fav_line/side only, no TL band) is
// also the LESS-conditioned baseline the edge check below compares against.
function liveWatchBasePool(lineBase, tlBand) {
  const bandBase = lineBase.filter(r => tlBandOf(r.tl_c) === tlBand);
  return bandBase.length >= cfg.LIVEWATCH_MIN_N ? bandBase : lineBase;
}

// liveP: point-estimate live probability (unused in the message itself,
// kept as a param for the ALERT log line at the call site). liveLoP: the
// Wilson-CI-lower-bound live probability — this is what the "minimum odds"
// target and Kelly sizing are derived from, matching how every other
// strategy in this file prices (see mo_lo/bet.lo usage throughout) rather
// than the winner's-curse-prone point estimate.
//
// 2026-08-29: rebuilt to the user's own requested layout — a colored-dot
// header (to tell LIVEWATCH apart from the other strategies' dots: 🟡
// LATEGOAL, 🔵 QUIET2H, 🟣 NEWMODEL — 🟠 here), then match/league/score,
// the match's own AH+TL configuration (opening vs closing, since that's what
// actually drove which historical pool this alert is priced from), game
// status, and finally the bet/odds/success-rate block. Doesn't use the
// shared buildMessage() helper (unlike every other strategy here) because
// the Configuration line has no equivalent in that shared shape.
function liveWatchFormat(match, key, liveLoP, histP, histN, blP, ctx) {
  const { liveMin, isHalf1, curScore, htSnap, odds, equivalent, apiFootballCheck } = ctx;
  const marketLabel = equivalent ? equivalent.label : liveWatchLabel(key);
  const actualPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
  const minOdd = liveLoP > 0 ? parseFloat((100 / liveLoP).toFixed(2)) : null;
  const verdictLine = realPriceVerdict(marketLabel, actualPrice, minOdd);
  const kellyLn = kellyLine(actualPrice, liveLoP);
  const criteria = `fav-line/side + closing-TL band${isHalf1 ? '' : ' + HT score'}`;

  const fmtLine = (v) => v != null ? v : '—';
  const configLine = `📐 AH ${fmtLine(odds.ah_ho)} → ${fmtLine(odds.ah_hc)}  ·  TL ${fmtLine(odds.tl_o)} → ${fmtLine(odds.tl_c)}`;
  const statusLine = isHalf1
    ? `⏱ ${liveMin}' — 1st half`
    : `⏱ ${liveMin}' — 2nd half (HT was ${htSnap.home}-${htSnap.away})`;

  return [
    `🟠 <b>LIVEWATCH — ${esc(liveWatchLabel(key))} crossed ${cfg.LIVEWATCH_THRESHOLD_PCT}%</b>`,
    ``,
    `⚽ <b>${esc(match.home_team)} vs ${esc(match.away_team)}</b>`,
    `🏆 ${esc(match.league) || '—'}`,
    `🔢 Score: ${curScore.home}-${curScore.away}`,
    configLine,
    statusLine,
    ``,
    `👉 <b>${esc(liveWatchLabel(key))}</b>`,
    verdictLine,
    ...(kellyLn ? [kellyLn] : []),
    `📊 Current ${liveLoP.toFixed(0)}% vs ${blP.toFixed(0)}% baseline (n=${histN}, ${criteria}; historically ${histP.toFixed(0)}%)`,
    `⚠️ Unvalidated — real-time watch, not backtested. Check n above before staking.`,
  ].join('\n');
}

// NEWMODEL (E5/E8, telegram/live_model.js) pricing for LIVEWATCH's 7 O/U
// keys (focus_lib.FOCUS_KEYS) only — added 2026-08-29 at the user's request
// to price LIVEWATCH off the same coherent goal-hazard/gamma-Poisson model
// NEWMODEL itself uses, instead of the older bucket-hit-rate + flat-decay
// curve (computeLiveOdd/computeLive1HOdd). Deliberately NOT applied to the 4
// "team to score" extra keys (homeScored1H/awayScored1H/homeScored2H/
// awayScored2H) — live_model.js's _evalMarket has no per-side over/under
// market type (only combined-total over/under, btts, result, correct_score),
// so those 4 keep using the legacy engine. Falls back to the legacy engine
// for the 7 O/U keys too if the hazard data isn't loaded or pricing throws —
// this must never be the reason a key silently stops firing.
//
// goalsSoFar > line is checked directly (not left to the model) so an
// already-settled key is skipped the same way legacy's alreadyDecided does —
// the model's own p/lo would naturally converge to 0 or 1 in that case, but
// "already happened" isn't a live signal worth alerting on either way, same
// reasoning as computeLiveOdd's explicit early-return.
function newModelLiveWatchPrice(key, line, minute, state) {
  let boot;
  try { boot = LM.init(); } catch (e) { return null; }
  if (!boot.hazardLoaded) return null;

  const isUnder = !!focusLib.FOCUS_IS_UNDER[key];
  const htTotal = (state.ht_home_goals != null ? state.ht_home_goals + state.ht_away_goals : 0);
  const goalsSoFar = (state.home_goals + state.away_goals) - htTotal;
  if (goalsSoFar > line) {
    const p = isUnder ? 0 : 100;
    return { liveOdd: { live_p: p, alreadyDecided: true }, liveOddLo: { live_p: p, alreadyDecided: true } };
  }

  let row;
  try {
    row = LM.priceMarket({ type: isUnder ? 'under' : 'over', line, scope: 'half' }, state, minute, { samples: cfg.NEWMODEL_MC_SAMPLES });
  } catch (e) {
    return null;
  }
  if (row.p == null) return null;
  return {
    liveOdd:   { live_p: row.p * 100, alreadyDecided: false },
    liveOddLo: { live_p: (row.lo != null ? row.lo : row.p) * 100, alreadyDecided: false },
  };
}

async function runStrategyLiveWatch(match, ctx) {
  const { matchId, label, tier, liveMin } = ctx;
  if (!cfg.LIVEWATCH_ENABLED) return;
  if (liveMin == null) return;
  if (!tierAllowed(tier, cfg.LIVEWATCH_TIER)) { flogv(liveMin, label, 'LIVEWATCH', `SKIP: tier=${tier} not in ${cfg.LIVEWATCH_TIER}`); return; }
  if (!_dbAll || !_dbAll.length) return;

  const odds = match.bet365_odds;
  if (!odds) { flogv(liveMin, label, 'LIVEWATCH', 'SKIP: no Bet365 odds'); return; }
  const matchCfg = buildCfgFromMatch(odds, {});
  if (!matchCfg) { flogv(liveMin, label, 'LIVEWATCH', 'SKIP: odds incomplete'); return; }

  const favLine = matchCfg.signals.favLine;
  const favSide = matchCfg.signals.favSide;
  const tlBand = tlBandOf(odds.tl_c);
  const curScore = parseScoreStr(match.score);
  const lineBase = _dbAll.filter(r => r.fav_line === favLine && r.fav_side === favSide);

  // Per-match implied lambda for the NEWMODEL pricing path below — same
  // per-match solver runStrategyNewModel uses (see its own header comment
  // for why the bucket-lookup fallback alone isn't good enough), solved once
  // per scan cycle rather than once per key. Left unset (bucket-lookup
  // fallback inside live_model.js's _normState) if the AH line is missing or
  // the solver fails — never blocks LIVEWATCH from running.
  let lambdaSolved = null;
  if (odds.ah_hc != null) {
    lambdaSolved = solveLambdaFromOdds({
      ahLine: odds.ah_hc, ahHomeOdds: odds.ho_c, ahAwayOdds: odds.ao_c,
      tl: odds.tl_c != null ? odds.tl_c : odds.tl_o,
      overOdds: odds.ov_c, underOdds: odds.un_c, tier,
    });
  }

  for (const key of LIVEWATCH_ALL_KEYS) {
    if (!cfg.LIVEWATCH_KEYS.includes(key)) continue;

    const isHalf1 = liveWatchHalf(key) === '1H';
    const isUnder = !!focusLib.FOCUS_IS_UNDER[key];
    // Each key fires at ONE fixed checkpoint (2026-08-29, at the user's
    // request) instead of being swept continuously — see config.js's
    // LIVEWATCH_TRIGGER_WINDOW_* comment for the reasoning per direction/half.
    const window = isHalf1
      ? (isUnder ? cfg.LIVEWATCH_TRIGGER_WINDOW_1H_UNDER : cfg.LIVEWATCH_TRIGGER_WINDOW_1H_OVER)
      : (isUnder ? cfg.LIVEWATCH_TRIGGER_WINDOW_2H_UNDER : cfg.LIVEWATCH_TRIGGER_WINDOW_2H_OVER);
    if (liveMin < window[0] || liveMin > window[1]) continue;

    const dedupKey = `${matchId}:livewatch:${key}`;
    if (liveWatchDedup.has(dedupKey)) continue;

    let liveOdd, liveOddLo, histP, histN, blP, equivalent = null;
    let htSnap = null;

    if (isHalf1) {
      if (!curScore) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: no live score`); continue; }
      const pool = liveWatchBasePool(lineBase, tlBand);
      if (pool.length < cfg.LIVEWATCH_MIN_N) continue;
      histP = pct(pool, key); histN = pool.length;
      blP = pct(lineBase, key); // baseline: fav-line/side only, before TL-band narrowing
      const [lo] = wilsonCI(histP, histN);
      if ((lo - blP) < cfg.LIVEWATCH_MIN_EDGE) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: edge ${(lo - blP).toFixed(1)}pp below baseline ${blP.toFixed(1)}%`); continue; }

      let priced = null;
      if (focusLib.FOCUS_KEYS.includes(key) && lambdaSolved) {
        const line = key.includes('05') ? 0.5 : 1.5;
        const state = {
          ah_line: odds.ah_hc, tl: odds.tl_c != null ? odds.tl_c : odds.tl_o, tier,
          home_goals: curScore.home, away_goals: curScore.away,
          red_h: 0, red_a: 0,
          ...(lambdaSolved.ok ? { lambda_h: lambdaSolved.lambda_h, lambda_a: lambdaSolved.lambda_a, rho: lambdaSolved.rho } : {}),
        };
        priced = newModelLiveWatchPrice(key, line, liveMin, state);
      }
      if (priced) {
        ({ liveOdd, liveOddLo } = priced);
      } else {
        liveOdd   = computeLive1HOdd(histP, key, liveMin, favLine, curScore.home, curScore.away);
        liveOddLo = computeLive1HOdd(lo,    key, liveMin, favLine, curScore.home, curScore.away);
      }
    } else {
      htSnap = _htSnapshots.get(matchId);
      if (!htSnap) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: no HT snapshot yet`); continue; }
      if (!curScore) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: no live score`); continue; }
      const pool = liveWatchBasePool(lineBase, tlBand);
      if (pool.length < cfg.LIVEWATCH_MIN_N) continue;
      const gsRows = applyGameState(pool, { trigger: 'HT', home_goals: String(htSnap.home), away_goals: String(htSnap.away) });
      if (gsRows.length < cfg.LIVEWATCH_MIN_N) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: only ${gsRows.length} matches reached this HT state`); continue; }
      histP = pct(gsRows, key); histN = gsRows.length;
      blP = pct(pool, key); // baseline: fav-line/side + TL-band, before HT-state narrowing
      const [lo] = wilsonCI(histP, histN);
      if ((lo - blP) < cfg.LIVEWATCH_MIN_EDGE) { flogv(liveMin, label, 'LIVEWATCH', `SKIP ${key}: edge ${(lo - blP).toFixed(1)}pp below baseline ${blP.toFixed(1)}%`); continue; }
      const home2h = curScore.home - htSnap.home, away2h = curScore.away - htSnap.away;
      const favG2h = favSide === 'HOME' ? home2h : away2h;
      const dogG2h = favSide === 'HOME' ? away2h : home2h;

      let priced = null;
      if (focusLib.FOCUS_KEYS.includes(key) && lambdaSolved) {
        const line = key.includes('05') ? 0.5 : 1.5;
        const state = {
          ah_line: odds.ah_hc, tl: odds.tl_c != null ? odds.tl_c : odds.tl_o, tier,
          home_goals: curScore.home, away_goals: curScore.away,
          ht_home_goals: htSnap.home, ht_away_goals: htSnap.away,
          red_h: 0, red_a: 0,
          ...(lambdaSolved.ok ? { lambda_h: lambdaSolved.lambda_h, lambda_a: lambdaSolved.lambda_a, rho: lambdaSolved.rho } : {}),
        };
        // live_model.js's parseClock(minute) treats any numeric minute <=45
        // as still being IN THE 1ST HALF (half:1, reg:45 at minute exactly
        // 45 — i.e. ~0 minutes left in that half), not the start of the 2nd.
        // LIVEWATCH's 2H-under checkpoint fires right at HT (default window
        // 44'-50'), so a raw liveMin of 44/45 would be misread as "almost no
        // time left in 1H" instead of "45 minutes left in 2H" — collapsing
        // an Under bet's probability to ~96-100% (advised odds ~1.00) for a
        // reason that has nothing to do with the actual match state. Passing
        // an explicit {half:2, reg} clock object (parseClock's other
        // accepted input shape) sidesteps the ambiguity entirely — same fix
        // runStrategyNewModel gets for free by always passing the literal
        // string 'HT' instead of a raw minute.
        const clockArg = { half: 2, reg: Math.max(0, liveMin - 45), stop: 0 };
        priced = newModelLiveWatchPrice(key, line, clockArg, state);
      }
      if (priced) {
        ({ liveOdd, liveOddLo } = priced);
      } else {
        liveOdd   = computeLiveOdd(histP, key, liveMin, favLine, favG2h, dogG2h, favSide);
        liveOddLo = computeLiveOdd(lo,    key, liveMin, favLine, favG2h, dogG2h, favSide);
      }
      equivalent = focusSelect.equivalentRealMarketFocus2h(key, htSnap.home, htSnap.away);
    }

    if (liveOdd.live_p == null || liveOdd.alreadyDecided) continue;
    if (liveOddLo.live_p == null) continue;
    // Gate on the CONSERVATIVE (Wilson CI lower-bound) live probability, not
    // the raw point estimate — same discipline L123/LATEGOAL/QUIET2H use.
    if (liveOddLo.live_p < cfg.LIVEWATCH_THRESHOLD_PCT) continue;

    let apiFootballCheck = null;
    if (equivalent && cfg.APIFOOTBALL_KEY) {
      try {
        apiFootballCheck = await verifyBet365Price(equivalent.apiKey, {
          matchId, homeTeam: match.home_team, awayTeam: match.away_team,
          favSide, favLine, avgTl: equivalent.avgTl,
        }, cfg.APIFOOTBALL_KEY);
      } catch (e) {
        flogv(liveMin, label, 'LIVEWATCH', `api-football check failed: ${e.message}`);
      }
    }

    const msg = liveWatchFormat(match, key, liveOddLo.live_p, histP, histN, blP, {
      liveMin, isHalf1, curScore, htSnap, odds, equivalent, apiFootballCheck,
    });
    await sendOrLog('LIVEWATCH', cfg.LIVEWATCH_ALERTS, msg, match);
    liveWatchDedup.mark(dedupKey);
    flog(liveMin, label, 'LIVEWATCH', `ALERT: ${key} live_p=${liveOdd.live_p.toFixed(1)}% live_lo=${liveOddLo.live_p.toFixed(1)}% hist=${histP.toFixed(1)}% n=${histN} tier=${tier}`);

    const lwPrice = apiFootballCheck?.supported ? apiFootballCheck.odds : null;
    const lwMinOdd = liveOddLo.live_p > 0 ? parseFloat((100 / liveOddLo.live_p).toFixed(2)) : null;
    recordAlert({
      matchId, homeTeam: match.home_team, awayTeam: match.away_team,
      league: match.league, tier,
      fixtureId: apiFootballCheck?.fixtureId ?? null, betKey: key, betLabel: liveWatchLabel(key),
      favSide, favLine, tlLine: odds.tl_c,
      priceAtAlert: lwPrice, verified: verifiedGoodPrice(lwPrice, lwMinOdd),
      minOdds: lwMinOdd, pModel: liveOddLo.live_p, equivalent: equivalent ? equivalent.label : null,
      mo: parseFloat((100 / liveOdd.live_p).toFixed(2)), mo_lo: lwMinOdd,
      kickoff_time: kickoffFor(match, liveMin), sent: !!cfg.LIVEWATCH_ALERTS,
      strategy: 'LIVEWATCH', venue: 'soft', minute: liveMin,
      state: { score: match.score || null, redCards: 0, half: isHalf1 ? 1 : 2 },
    });
  }
}

// ── Hash-failure alert (fires once when a bookmaker's hash starts failing,
// then once more when it recovers — not a repeating reminder) ─────────────
const _hashCurrentlyFailed = new Set(); // bookmaker names currently in a failed state
async function notifyHashFailed(bookmaker, shortHash) {
  if (_hashCurrentlyFailed.has(bookmaker)) return;
  _hashCurrentlyFailed.add(bookmaker);
  const envVar = { Pinnacle: 'PINNACLE_HASH', Bet365: 'BET365_HASH', 'Bet365 Live': 'BET365_LIVE_HASH', Sbobet: 'SBOBET_HASH' }[bookmaker] || 'BET365_HASH';
  // "Bet365" is a substring of the "Bet365 Live" option label too, so a plain
  // find-in-page for "Bet365" would land on the wrong <option> for that one —
  // 'Bet365<' pins it to the option whose label ends right there.
  const findText = { Bet365: 'Bet365<' }[bookmaker] || bookmaker;
  // Full manual-recovery steps inlined (2026-09-06) — auto-discovery is
  // fighting a real anti-bot product now (see livescore.js's
  // BROWSER_HARD_BLOCK_COOLDOWN_MS comment) and can stay stuck for hours, so
  // a manual hash paste is the accepted steady-state fix, not a rare
  // fallback. Deliberately phone-doable — no DevTools/Network-tab step,
  // since that's not realistically available without a laptop: the hash
  // sits directly in the page's HTML as
  // <option value="40-char-hex">Bet365</option> inside #book_filter, so
  // "view-source:" + the browser's own Find-in-page does the same job as
  // inspecting a network request would.
  const msg = `⚠️ <b>${esc(bookmaker)} hash invalid</b>\n\n`
    + `The bookmaker hash <code>${esc(shortHash)}…</code> returned 404 — auto-discovery may take a while (or not succeed at all right now, see below).\n\n`
    + `<b>To fix manually (works from your phone too):</b>\n`
    + `1. Go to <code>view-source:https://www.asianbetsoccer.com/it/livescore.html</code>\n`
    + `2. Find-in-page for "${esc(findText)}"\n`
    + `3. Copy the 40-char hex from <code>value="..."</code> right before it\n`
    + `4. Set it as <code>${esc(envVar)}</code> in Railway's project → Variables (railway.app works on mobile)\n`
    + `5. Redeploy if it doesn't restart automatically\n\n`
    + `You'll get a ✅ recovered message once it's working again — no need to check back manually.`;
  console.log(`Hash alert: ${bookmaker} hash ${shortHash} is invalid — sending Telegram notification`);
  await sendTelegram(msg);
}

async function notifyHashRecovered(bookmaker) {
  if (!_hashCurrentlyFailed.has(bookmaker)) return;
  _hashCurrentlyFailed.delete(bookmaker);
  console.log(`Hash alert: ${bookmaker} hash recovered — sending Telegram notification`);
  await sendTelegram(`✅ <b>${esc(bookmaker)} hash recovered</b>\n\nAuto-discovery found a working hash — matches are flowing again.`);
}

// ── Match fetcher ─────────────────────────────────────────────────────────────
// Always goes straight to Bet365 via livescore.js's own hash discovery — NOT
// through the Cloudflare Pages Function (functions/api/livescore.js).
// DATA_URL only controls where the historical CSV dataset is loaded from
// (see loadDb()) — it's unrelated to live match fetching.
//
// Merges TWO distinct botbot3 endpoints, not just one — this was a real gap
// (found 2026-08-27) that silently starved every pre-match strategy (L123,
// DASHBOARD) of candidates since they were added: fetchLiveMatches() hits
// the `livegame` table, which only lists matches once they're already live
// (or immediately about to be) — a match sitting 5-15 minutes before kickoff
// simply never appears there, so isL123Fire/isDashboardFire's pre-kickoff
// window logic had nothing to ever fire on in practice (confirmed empirically
// against 3 real matches today: none appeared in the live feed pre-kickoff,
// all only appeared once already live). fetchNextMatches() hits the separate
// `tablenext` table (same BET365_HASH, no Pinnacle involved — this app is
// Bet365-priced end to end), which DOES list genuinely upcoming fixtures
// with a real kickoff_time — this is what the pre-match window logic
// actually needs. Merged by id, live-match data preferred on overlap (it's
// more current/complete — has minute/score, not just kickoff_time).
// normTeam-keyed join with the Sbobet listing (attaches match.sbobet_odds)
// for Strategy CROSSDOG — Sbobet match ids live in a completely separate id
// space from Bet365's (see livescore.js's fetchSbobetMatches header comment),
// so team-name matching is the only option here, unlike the id-based merge
// used for Bet365's own two tables above. Both books' listings come off the
// same underlying site/data provider, so team spelling should line up
// without crossdog_lib's exact-CSV-column join (which relies on identical
// Date/Time text in the historical files, not applicable to live JSON feeds)
// — a normalized-name key is the live equivalent.
function normTeamLive(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]/g, '').trim();
}
function attachSbobetOdds(bet365Matches, sbobetMatches) {
  const sboMap = new Map();
  for (const m of sbobetMatches) {
    if (!m.odds || m.odds.ah_hc == null) continue;
    sboMap.set(`${normTeamLive(m.home_team)}|${normTeamLive(m.away_team)}`, m);
  }
  let attached = 0;
  for (const m of bet365Matches) {
    const s = sboMap.get(`${normTeamLive(m.home_team)}|${normTeamLive(m.away_team)}`);
    if (s) { m.sbobet_odds = s.odds; attached++; }
  }
  if (bet365Matches.length) console.log(`  Sbobet cross-match: attached to ${attached}/${bet365Matches.length} matches`);
  return bet365Matches;
}

async function fetchMatches() {
  // asianbetsoccer off (login wall since 2026-12-24): the pre-match strategies here (CROSSDOG) get
  // the 7msport feed's latest reads of matches kicking off within the hour; no in-play matches.
  if (!cfg.ASIANBET_ENABLED) return cfg.PRICE_FEED === '7m' ? sevenFeed.recent(60) : [];
  let [liveResult, nextResult, sbobetResult, bet365LiveCheck] = await Promise.all([fetchLiveMatches(), fetchNextMatches(), fetchSbobetMatches(), checkBet365LiveHash()]);

  // Stale-hash heuristic (see livescore.js's checkStaleHashHeuristic header
  // comment): botbot3.space can serve HTTP 200-but-empty for a rotated-out
  // hash for hours before it starts 404ing, which is the only trigger the
  // fetch* functions above rediscover on by themselves. Catches that gap
  // early using "zero upcoming fixtures worldwide" as the stale-hash signal.
  const nextEmptyNotFailed = nextResult.matches.length === 0 && !nextResult.bet365HashFailed;
  if (await checkStaleHashHeuristic(nextEmptyNotFailed)) {
    console.log('  Retrying this scan with the newly discovered hash…');
    [liveResult, nextResult] = await Promise.all([fetchLiveMatches(), fetchNextMatches()]);
  }

  if (liveResult.bet365HashFailed) await notifyHashFailed('Bet365', (liveResult.bet365Hash || '????????').slice(0, 8));
  else if (nextResult.bet365HashFailed) await notifyHashFailed('Bet365', (nextResult.bet365Hash || '????????').slice(0, 8));
  else await notifyHashRecovered('Bet365');
  if (sbobetResult.sbobetHashFailed) await notifyHashFailed('Sbobet', (sbobetResult.sbobetHash || '????????').slice(0, 8));
  else await notifyHashRecovered('Sbobet');
  if (bet365LiveCheck.hashInvalid) await notifyHashFailed('Bet365 Live', (bet365LiveCheck.hash || '????????').slice(0, 8));
  else await notifyHashRecovered('Bet365 Live');

  const merged = new Map();
  for (const m of nextResult.matches) if (m.id) merged.set(m.id, m);
  for (const m of liveResult.matches) merged.set(m.id || `${m.home_team}:${m.away_team}`, m);
  const matches = [...merged.values()];
  attachSbobetOdds(matches, sbobetResult.matches);
  return matches;
}

// ── Scan loop ─────────────────────────────────────────────────────────────────
async function runScan() {
  _scanAlerts = 0;
  console.log(`[${new Date().toISOString()}] Scanning…`);

  let matches;
  try { matches = await fetchMatches(); }
  catch (e) { console.error(`Livescore fetch failed: ${e.message}`); return; }

  if (!matches.length) { console.log('No matches found.'); return; }

  let inWindowCount = 0;

  for (const match of matches) {
    const ctx = matchContext(match);
    const { matchId, label, tier, liveMin, toKickoff, isL123Fire, isDashboardFire, isFocusPreFire, isCrossDogFire } = ctx;

    // HT snapshot capture happens for every live match regardless of which
    // strategy (if any) fires — LateGoal needs it much later (at 70'+), so
    // it has to be recorded the moment a match passes through HT, not just
    // when a strategy happens to be checking that match right now.
    if (liveMin != null) captureHtSnapshot(matchId, liveMin, match.score, match.minute === 'HT', match.ht_score);

    // isL123Fire (10min window) and isDashboardFire (15min window) are
    // independent, not mutually exclusive — a match 12 minutes from kickoff
    // is in the Dashboard window but not L123's, and both can be true at
    // once inside 10 minutes. Each strategy has its own dedup key, so
    // running both here is safe.
    if (isL123Fire || isDashboardFire || isFocusPreFire || isCrossDogFire) {
      inWindowCount++;
      flogv(liveMin, `${label} [${tier}]`, 'ALL', `pre-match, kickoff in ${Math.round(toKickoff)}m  bet365_odds=${match.bet365_odds ? 'ok' : 'MISSING'}  sbobet_odds=${match.sbobet_odds ? 'ok' : 'missing'}`);
      if (isL123Fire) await runStrategyL123(match, ctx);
      if (isDashboardFire) await runStrategyDashboard(match, ctx);
      if (isFocusPreFire) await runStrategyFocusPreMatch(match, ctx);
      if (isCrossDogFire) await runStrategyCrossDog(match, ctx);
    } else if (liveMin != null) {
      flogv(liveMin, `${label} [${tier}]`, 'ALL', `live ${liveMin}'  score=${match.score || '—'}`);
      await runStrategyQuiet2H(match, ctx);
      await runStrategyLateGoal(match, ctx);
      await runStrategyHtPick(match, ctx);
      await runStrategyNewModel(match, ctx);
      await runStrategyNewModelRecheck(match, ctx);
      await runStrategyFocusHt(match, ctx);
      await runStrategyLiveWatch(match, ctx);
    } else {
      flogv(liveMin, `${label} [${tier}]`, 'ALL', `not in pre-match window (liveMin=— toKickoff=${toKickoff != null ? Math.round(toKickoff) + 'm' : '—'})`);
    }
  }

  cleanupHtSnapshots();
  console.log(`Scan done — ${matches.length} matches · ${inWindowCount} pre-match · ${_scanAlerts} alert(s) sent.`);
}

// ── Track record: settle finished matches (no Telegram message) ──────────────
// The daily "L123 Track Record" scorecard message was removed 2026-10-04 at the
// user's request; alerts are still logged and settled silently, so
// track_record.js's buildDigestMessage() can still be run by hand.
async function runSettlementCheck() {
  try {
    const { checked, settled } = await settlePendingAlerts(cfg.APIFOOTBALL_KEY);
    if (checked) console.log(`[track_record] Checked ${checked} pending alert(s), settled ${settled}.`);
  } catch (e) {
    console.error(`[track_record] Settlement check failed: ${e.message}`);
  }
  // Alerts of these strategies: confirmed FT score from the match page (no api-football quota).
  try {
    const r = await settleFromMatchPages(liveGapResult.fetchResult, { strategies: ['OPENLINE', 'CROSSDOG', 'LATEGOAL', 'FOCUS', 'LIVEWATCH'], max: 25 });
    if (r.checked) console.log(`[track_record] match pages: checked ${r.checked}, settled ${r.settled} (OPENLINE, CROSSDOG, LATEGOAL, FOCUS, LIVEWATCH).`);
  } catch (e) {
    console.error(`[track_record] match-page settlement failed: ${e.message}`);
  }
}

// ── Hash relay server ────────────────────────────────────────────────────────
// asianbetsoccer.com's WAF blocks discovery requests from Cloudflare's edge
// (confirmed 2026-08-24 — both header sets get a 202 bot-challenge from
// functions/api/livescore.js), but Railway's outbound IP isn't subject to
// that block, so this Node process is the reliable source of a fresh hash.
// Exposes GET /hashes so the Cloudflare Function can relay through here
// instead of hitting asianbetsoccer.com directly when its own discovery
// fails — closes the loop that used to require pasting a fresh hash in by
// hand. Only starts if Railway has assigned a PORT (public networking must
// be enabled on the Railway service for this to be reachable externally).
function startHashRelayServer() {
  if (!process.env.PORT) {
    console.log('Hash relay: PORT not set — skipping (enable Railway public networking to serve /hashes).');
    return;
  }
  const server = http.createServer((req, res) => {
    for (const [route, mod, dir] of [['/pricegap/report', './pricegap_bets_report', PRICEGAP_BETS_DIR], ['/pinngap/report', './pinngap_report', PINNGAP_LOG_DIR], ['/openline/report', './openline_report', require('./track_record').LOG_FILE]]) {
      if (req.url === route || req.url.startsWith(route + '?')) {
        const key = new URL(req.url, 'http://x').searchParams.get('key');
        if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
        let text;
        try { text = require(mod).buildReport(dir, { tz: cfg.DISPLAY_TZ }); } catch (e) { text = `Report failed: ${e.message}`; }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(text);
        return;
      }
    }
    // Raw recorder files, read-only (added 2026-10-11): GET /data/<recorder>/ lists the
    // daily .jsonl files, /data/<recorder>/<YYYY-MM-DD>.jsonl returns one gzipped — so
    // the recordings can be re-analysed offline (e.g. against 7msport's price history).
    // Only the recorders below, only plain day-file names; ?key= when LIVEGAP_REPORT_KEY is set.
    // Betfair 1X2 histories (oddsmonitor.js saveFinished): /data/oddsmonitor/ lists days,
    // /data/oddsmonitor/<YYYY-MM-DD> = that day's histories as one gzipped JSON-lines stream.
    const om = /^\/data\/oddsmonitor\/(\d{4}-\d{2}-\d{2})?(\?.*)?$/.exec(req.url);
    if (om) {
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      try {
        if (!om[1]) {
          const days = fs.existsSync(ODDSMON_DIR) ? fs.readdirSync(ODDSMON_DIR).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort() : [];
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(days.map(d => `${d} ${fs.readdirSync(path.join(ODDSMON_DIR, d)).length}`).join('\n'));
        } else {
          const d = path.join(ODDSMON_DIR, om[1]);
          if (!fs.existsSync(d)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
          const lines = fs.readdirSync(d).filter(f => f.endsWith('.json.gz')).map(f => { try { return JSON.stringify(oddsMon.readHistory(path.join(d, f))); } catch { return null; } }).filter(Boolean);
          res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
          res.end(require('zlib').gzipSync(lines.join('\n') + '\n'));
        }
      } catch (e) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(e.message); }
      return;
    }
    const dm = /^\/data\/(livegap|livemodel|pricegap_bets|openwatch|openwatch_bf|openwatch_x12|feedback)\/((\d{4}-\d{2}-\d{2})\.jsonl)?(\?.*)?$/.exec(req.url);
    if (dm) {
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      const dir = { livegap: LIVEGAP_LOG_DIR, livemodel: LIVEMODEL_LOG_DIR, pricegap_bets: PRICEGAP_BETS_DIR, openwatch: OPENWATCH_LOG_DIR, openwatch_bf: OPENWATCH_BF_LOG_DIR, openwatch_x12: OPENWATCH_X12_LOG_DIR, feedback: feedback.DIR }[dm[1]];
      try {
        if (!dm[2]) {
          const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort() : [];
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(files.map(f => `${f} ${fs.statSync(path.join(dir, f)).size}`).join('\n'));
        } else {
          const f = path.join(dir, dm[2]);
          if (!fs.existsSync(f)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': 'application/gzip', 'Cache-Control': 'no-store' });
          fs.createReadStream(f).pipe(require('zlib').createGzip()).pipe(res);
        }
      } catch (e) { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(e.message); }
      return;
    }
    if (req.url === '/oddsmonitor/report' || req.url.startsWith('/oddsmonitor/report?')) {
      const mins = Math.round((Date.now() - _bfStats.since) / 60000);
      const text = [oddsMon.statusLine(ODDSMON_DIR), '',
        `Live matches paired with Betfair (match-scans): ${_bfStats.paired} · Bet365 Live rows blocked as stale vs Betfair: ${_bfStats.blocked} — in the last ${mins} min (since the bot started)`,
        '', 'Latest blocked:', ...(_bfStats.last.length ? _bfStats.last.map(l => '  ' + l) : ['  none yet'])].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/feedback/report' || req.url.startsWith('/feedback/report?')) {
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try { text = feedback.buildReport(feedback.DIR, { tz: cfg.DISPLAY_TZ }); } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/openwatch/report' || req.url.startsWith('/openwatch/report?')) {
      // OPENWATCH shadow recorder (pinngap_report.js layout); same key as LIVEGAP's report.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try {
        const R = require('./pinngap_report');
        text = R.buildReport(OPENWATCH_LOG_DIR, { tz: cfg.DISPLAY_TZ, title: 'OPENWATCH', alerts: cfg.OPENWATCH_ALERTS });
        if (cfg.OPENWATCH_X12_RECORD) text += '\n\n' + '═'.repeat(60) + '\n\n' + R.buildReport(OPENWATCH_X12_LOG_DIR, { tz: cfg.DISPLAY_TZ, title: 'OPENWATCH · BET365 1X2' });
        if (cfg.OPENWATCH_BF_RECORD) text += '\n\n' + '═'.repeat(60) + '\n\n' + R.buildReport(OPENWATCH_BF_LOG_DIR, { tz: cfg.DISPLAY_TZ, title: 'OPENWATCH · BETFAIR 1X2', book: 'Betfair (net of commission)', noBlind: true, edges: [2, 3, 5] });
      } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/alerts/report' || req.url.startsWith('/alerts/report?')) {
      // P/L of every Telegram alert strategy (alerts_report.js); same key as LIVEGAP's report.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try { text = require('./alerts_report').buildReport({ tz: cfg.DISPLAY_TZ, dirs: { pricegap: PRICEGAP_BETS_DIR, livegap: LIVEGAP_LOG_DIR, livemodel: LIVEMODEL_LOG_DIR } }); } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/bfport/report' || req.url.startsWith('/bfport/report?')) {
      // BFPORT paper portfolio (bfport_report.js); same key as LIVEGAP's report.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try { text = require('./bfport_report').buildReport(BFPORT_LOG_DIR, { tz: cfg.DISPLAY_TZ, start: cfg.BFPORT_START_BANKROLL }); } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/crossmarket/report' || req.url.startsWith('/crossmarket/report?')) {
      // CROSSMARKET shadow recorder results (crossmarket_report.js); same key as LIVEGAP's report.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try { text = require('./crossmarket_report').buildReport(CROSSMARKET_LOG_DIR, { tz: cfg.DISPLAY_TZ }); } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/livemodel/report' || req.url.startsWith('/livemodel/report?')) {
      // LIVEMODEL shadow recorder results (livemodel_report.js); same key as LIVEGAP's report.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try { text = require('./livemodel_report').buildReport(LIVEMODEL_LOG_DIR, { tz: cfg.DISPLAY_TZ, ...(/[?&]all=1/.test(req.url) ? { since: 0 } : {}) }); } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/livegap/report' || req.url.startsWith('/livegap/report?')) {
      // Results of the LIVEGAP alerts and recorded gaps (livegap_report.js).
      // Protected by ?key= when LIVEGAP_REPORT_KEY is set.
      const key = new URL(req.url, 'http://x').searchParams.get('key');
      if (process.env.LIVEGAP_REPORT_KEY && key !== process.env.LIVEGAP_REPORT_KEY) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('key required'); return; }
      let text;
      try {
        text = require('./livegap_report').buildReport(LIVEGAP_LOG_DIR, {
          min: cfg.LIVEGAP_MIN_EDGE_PCT, maxEdge: cfg.LIVEGAP_MAX_EDGE_PCT, minOdds: cfg.LIVEGAP_MIN_ODDS, maxOdds: cfg.LIVEGAP_MAX_ODDS,
          maxPinAge: cfg.LIVEGAP_MAX_PIN_AGE_S, maxMinute: cfg.LIVEGAP_MAX_MINUTE, quietMin: cfg.LIVEGAP_QUIET_MIN, tz: cfg.DISPLAY_TZ,
        });
      } catch (e) { text = `Report failed: ${e.message}`; }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(text);
      return;
    }
    if (req.url === '/pinnacle' || req.url.startsWith('/pinnacle?')) {
      // Pinnacle's live lists kept warm by pinnacle_relay.js (read by the web
      // app's functions/api/pinnacle.js).
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(cfg.PINNACLE_RELAY ? pinnRelay.relayPayload() : { ok: false, error: 'PINNACLE_RELAY off' }));
      return;
    }
    if (req.url === '/hashes') {
      const { pinnacle, bet365, bet365live, sbobet } = getCurrentHashes();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pinnacle_hash: pinnacle, bet365_hash: bet365, bet365live_hash: bet365live, sbobet_hash: sbobet }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  server.listen(process.env.PORT, () => {
    console.log(`Hash relay: listening on :${process.env.PORT} (GET /hashes${cfg.PINNACLE_RELAY ? ', GET /pinnacle' : ''}, GET /livegap/report, GET /livemodel/report, GET /crossmarket/report, GET /pricegap/report, GET /pinngap/report, GET /openline/report, GET /oddsmonitor/report, GET /bfport/report, GET /openwatch/report, GET /alerts/report)`);
  });
}

// ── Entry point ──────────────────────────────────────────────────────────────
async function main() {
  const once = process.argv.includes('--once');

  // The Bet365 history (~228k rows, ~0.7 GB RSS — most of the bot's Railway bill) is only
  // needed by the historical-pool strategies; skip loading it when none is on (2026-11-21).
  const needsDb = cfg.L123_ENABLED || cfg.LATEGOAL_ENABLED || cfg.QUIET2H_ENABLED || cfg.HTPICK_ENABLED
    || cfg.DASHBOARD_ENABLED || cfg.NEWMODEL_ENABLED || cfg.FOCUS_ENABLED || cfg.LIVEWATCH_ENABLED
    || cfg.OPENLINE_ENABLED || (cfg.LIVEMODEL_RECORD && cfg.LIVEGAP_ENABLED);
  if (needsDb) await loadDb();
  else { _dbAll = []; console.log('[DB] Not loaded — no strategy that uses the Bet365 history is on'); }
  startHashRelayServer();

  const on = s => s ? 'ON ' : 'OFF';
  console.log(`Strategy L123 [${on(cfg.L123_ENABLED)}][${cfg.L123_TIER}]: Layer 1(open)/2(move)/3(close) consensus  minAgree=${cfg.L123_MIN_AGREE}/3  fire=${PRE_MATCH_WINDOW_MIN}min pre-kickoff window  n≥${cfg.L123_MIN_N} z≥${cfg.L123_MIN_Z} edge≥${cfg.L123_MIN_EDGE}pp bl≥${cfg.L123_MIN_BASELINE}%`);
  console.log(`Strategy HTPICK [${on(cfg.HTPICK_ENABLED)}][${cfg.HTPICK_TIER}]: cross-fit HT pick  fire=HT window ${HT_SNAPSHOT_WINDOW[0]}'-${HT_SNAPSHOT_WINDOW[1]}'  n≥${cfg.HTPICK_MIN_N} z≥${cfg.HTPICK_MIN_Z} edge≥${cfg.HTPICK_MIN_EDGE}pp`);
  console.log(`Strategy DASHBOARD [${on(cfg.DASHBOARD_ENABLED)}][${cfg.DASHBOARD_TIER}]: cross-fit opening-odds pick  fire=${cfg.DASHBOARD_WINDOW_MIN}min pre-kickoff window  n≥${cfg.DASHBOARD_MIN_N} z≥${cfg.DASHBOARD_MIN_Z} edge≥${cfg.DASHBOARD_MIN_EDGE}pp`);
  console.log(`Strategy NEWMODEL [${on(cfg.NEWMODEL_ENABLED)}][${cfg.NEWMODEL_TIER}]: E8 LiveModel HT reprice (UNVALIDATED)  fire=HT window ${HT_SNAPSHOT_WINDOW[0]}'-${HT_SNAPSHOT_WINDOW[1]}'  minEdge≥${cfg.NEWMODEL_MIN_EDGE_PP}pp  minLoUnverified≥${cfg.NEWMODEL_MIN_LO_UNVERIFIED}%`);
  const focusSurvivorCounts = Object.entries(focusSelect.loadConfigs().results || {}).map(([k, v]) => `${k}=${v.length}`).join(' ') || 'none loaded';
  console.log(`Strategy FOCUS [${on(cfg.FOCUS_ENABLED)}]${cfg.FOCUS_ALERTS ? '' : ' SILENT (logged to data/silent_alerts, not sent)'}: 1T/2T O/U 0.5/1.5, cells fixed offline by focus_config_search.js  fire=1H@${cfg.FOCUS_PRE_WINDOW_MIN}min pre-kickoff / 2H@HT window ${HT_SNAPSHOT_WINDOW[0]}'-${HT_SNAPSHOT_WINDOW[1]}'  minLiveN≥${cfg.FOCUS_MIN_LIVE_N}  survivingCells: ${focusSurvivorCounts}`);
  console.log(`Strategy LIVEWATCH [${on(cfg.LIVEWATCH_ENABLED)}]${cfg.LIVEWATCH_ALERTS ? '' : ' SILENT (logged to data/silent_alerts, not sent)'}[${cfg.LIVEWATCH_TIER}]: live probability threshold watch (UNVALIDATED)  fire=CI-lower live_p≥${cfg.LIVEWATCH_THRESHOLD_PCT}% AND edge≥${cfg.LIVEWATCH_MIN_EDGE}pp vs baseline  1H-over=${cfg.LIVEWATCH_TRIGGER_WINDOW_1H_OVER[0]}'-${cfg.LIVEWATCH_TRIGGER_WINDOW_1H_OVER[1]}'  1H-under=${cfg.LIVEWATCH_TRIGGER_WINDOW_1H_UNDER[0]}'-${cfg.LIVEWATCH_TRIGGER_WINDOW_1H_UNDER[1]}'  2H-over=${cfg.LIVEWATCH_TRIGGER_WINDOW_2H_OVER[0]}'-${cfg.LIVEWATCH_TRIGGER_WINDOW_2H_OVER[1]}'  2H-under=${cfg.LIVEWATCH_TRIGGER_WINDOW_2H_UNDER[0]}'-${cfg.LIVEWATCH_TRIGGER_WINDOW_2H_UNDER[1]}'  minN≥${cfg.LIVEWATCH_MIN_N}  keys=${cfg.LIVEWATCH_KEYS.join(',')}`);
  console.log(`Strategy OPENLINE [${on(cfg.OPENLINE_ENABLED)}]${cfg.OPENLINE_ALERTS ? '' : ' SILENT (logged to data/silent_alerts, not sent)'}[${cfg.OPENLINE_TIER}]: pick bucketed on OPENING odds (homeWinsFT/awayWinsFT only), priced at CURRENT Bet365  scan=day0-day${cfg.OPENLINE_WINDOW_DAYS} every ${cfg.OPENLINE_SCAN_INTERVAL_MINUTES}min  fire=first sight (restart: ≥${cfg.OPENLINE_RESTART_MIN_DAYS}d)  n≥${cfg.OPENLINE_MIN_N} z≥${cfg.OPENLINE_MIN_Z} edge≥${cfg.OPENLINE_MIN_EDGE}pp`);
  console.log(`Strategy CROSSDOG [${on(cfg.CROSSDOG_ENABLED)}][${cfg.CROSSDOG_TIER}]: back the dog when Sbobet's line disagrees (dogCover only)  fire=${cfg.CROSSDOG_WINDOW_MIN}min pre-kickoff window  gateMinN≥${cfg.CROSSDOG_GATE_MIN_N}  cells loaded: ${Object.keys(_crossdogCells.cells || {}).length} (generated ${_crossdogCells.generatedAt || 'never — run crossdog_config_search.js'})`);
  console.log(`Strategy LIVEGAP [${on(cfg.LIVEGAP_ENABLED)}][${cfg.LIVEGAP_TIER}]${cfg.LIVEGAP_ALERTS ? '' : ' SILENT (records only)'}: Bet365 in-play ≥${cfg.LIVEGAP_MIN_EDGE_PCT}% (and <${cfg.LIVEGAP_MAX_EDGE_PCT}%) above Pinnacle live, same line, price ${cfg.LIVEGAP_MIN_ODDS}-${cfg.LIVEGAP_MAX_ODDS} (UNVALIDATED)  every 1min  Pinnacle ≤${cfg.LIVEGAP_MAX_PIN_AGE_S}s  ${cfg.LIVEGAP_MIN_SCANS} scans  quiet ${cfg.LIVEGAP_QUIET_MIN}min  ≤${cfg.LIVEGAP_MAX_MINUTE}'  record=${cfg.LIVEGAP_RECORD ? `≥${cfg.LIVEGAP_RECORD_MIN_PCT}%` : 'off'}`);
  console.log(`Strategy LIVEMODEL [${on(cfg.LIVEMODEL_RECORD && cfg.LIVEGAP_ENABLED)}]: Bet365 in-play price vs similar historical matches, records sides ≥${cfg.LIVEMODEL_RECORD_MIN_PCT}% · alerts ${cfg.LIVEMODEL_ALERTS ? `ON (edge ≥${cfg.LIVEMODEL_MIN_EDGE_PCT}%${cfg.LIVEMODEL_USE_SE ? ' after 1 s.e.' : ''}, not ${cfg.LIVEMODEL_SKIP_FROM_PCT}–${cfg.LIVEMODEL_SKIP_TO_PCT}%, price ${cfg.LIVEMODEL_MIN_ODDS}–${cfg.LIVEMODEL_MAX_ODDS}, ≤${cfg.LIVEMODEL_MAX_MINUTE}', one per match)` : 'SILENT (would-be alerts logged and settled, not sent)'}${_liveModelPending.size ? ` · ${_liveModelPending.size} match(es) from before the restart awaiting FT` : ''}`);
  console.log(`Strategy PINNGAP [${on(cfg.PINNGAP_RECORD && cfg.PRICEGAP_ENABLED)}]: shadow recorder — Bet365 pre-match vs Pinnacle pre-match, same line, gaps ≥${cfg.PINNGAP_MIN_EDGE_PCT}% tracked open→closed, Pinnacle copies ≤${cfg.PINNGAP_MAX_PIN_AGE_S}s (never alerts)${_pinnPending.size ? ` · ${_pinnPending.size} fixture(s) awaiting FT` : ''}`);
  if (cfg.PRICEGAP_TRACK) console.log(`PRICEGAP tracking: alerts logged, closing snapshot and FT result → /pricegap/report${_pgPending.size ? ` · ${_pgPending.size} fixture(s) awaiting FT` : ''}`);
  console.log(`Strategy OPENWATCH [${on(cfg.OPENWATCH_RECORD && cfg.PRICEGAP_ENABLED)}]: shadow recorder — Bet365 pre-match vs the predicted Pinnacle close (research_books.js), records ≥${cfg.OPENWATCH_MIN_EDGE_PCT}%${_owPending.size ? ` · ${_owPending.size} fixture(s) awaiting FT` : ''}`
    + `${cfg.OPENWATCH_ALERTS ? ` · ALERTS ON at ≥${cfg.OPENWATCH_ALERT_MIN_PCT}% (<${cfg.OPENWATCH_ALERT_MAX_PCT}%), ${cfg.OPENWATCH_ALERT_MIN_SCANS} scans, 7msport check` : ''}`
    + `${cfg.OPENWATCH_BF_RECORD ? ` · Betfair 1X2 leg ≥${cfg.OPENWATCH_BF_MIN_EDGE_PCT}% net of commission${_owBfPending.size ? ` (${_owBfPending.size} awaiting FT)` : ''}` : ''}`);
  console.log(`BFPORT [${on(cfg.BFPORT_RECORD && cfg.PRICEGAP_ENABLED && cfg.ODDSMONITOR_ENABLED)}]: paper portfolio — Betfair 1X2 net of ${cfg.BFPORT_COMMISSION * 100}% commission vs Pinnacle's pre-match fair, ≥${cfg.BFPORT_MIN_EDGE_PCT}%, ⅛ Kelly on a paper ${cfg.BFPORT_START_BANKROLL} (never alerts) · ${_bf.bets.length} bet(s) so far${_bfPending.size ? `, ${_bfPending.size} fixture(s) awaiting FT` : ''}`);
  console.log(`Strategy CROSSMARKET [${on(cfg.CROSSMARKET_RECORD && cfg.PRICEGAP_ENABLED)}]: shadow recorder — Bet365 AH vs its own 1X2+goal line and back, same-moment pre-match prices, logs sides ≥${cfg.CROSSMARKET_RECORD_MIN_PCT}% (never alerts)${_crossPending.size ? ` · ${_crossPending.size} fixture(s) awaiting FT` : ''}`);
  if (cfg.LIVEGAP_RECORD && _liveGapPending.size) console.log(`LIVEGAP: ${_liveGapPending.size} recorded match(es) from before the restart waiting for a confirmed result`);
  console.log(`Strategy PRICEGAP [${on(cfg.PRICEGAP_ENABLED)}][${cfg.PRICEGAP_TIER}]: pre-match Bet365 ≥${cfg.PRICEGAP_MIN_EDGE_PCT}% (and <${cfg.PRICEGAP_MAX_EDGE_PCT}%) above Sbobet fair, same AH/O-U line  near=<${cfg.PRICEGAP_NEAR_HOURS}h every ${cfg.PRICEGAP_SCAN_INTERVAL_MINUTES}min  far=to day${cfg.PRICEGAP_FAR_DAYS} every ${cfg.PRICEGAP_FAR_SCAN_INTERVAL_MINUTES}min  record=${cfg.PRICEGAP_RECORD ? `≥${cfg.PRICEGAP_RECORD_MIN_PCT}%` : 'off'}`);
  console.log(`Global tier default: ${cfg.LEAGUE_TIER}`);

  // Refresh all book hashes at startup (asianbetsoccer only)
  if (cfg.ASIANBET_ENABLED) await refreshHashes();
  console.log(`Price feed: ${cfg.PRICE_FEED === '7m' ? `7msport (Bet365 + Sbobet per match, ≤ ${cfg.SEVENM_FEED_MAX_REQ} requests a minute near / ${cfg.SEVENM_FEED_FAR_MAX_REQ} per far scan; alert once a price has stood ${cfg.PRICEGAP_7M_MIN_AGE_S} s, ${cfg.PRICEGAP_7M_MAX_AGE_S ? `, at most ${cfg.PRICEGAP_7M_MAX_AGE_S} s` : ''})${cfg.PRICEGAP_SKIP_LEAGUES ? `; leagues skipped: /${cfg.PRICEGAP_SKIP_LEAGUES}/i` : ''}` : 'asianbetsoccer tablenext'} · asianbetsoccer ${cfg.ASIANBET_ENABLED ? 'ON' : 'OFF'}`);

  if (once) {
    await runScan();
    await runOpenlineScan();
    await runPriceGapScan('near');
    await runPriceGapScan('far');
    process.exit(0);
  }
  if (cfg.FEEDBACK_ENABLED) feedback.start(cfg);

  console.log(`Scheduler started — every ${cfg.SCAN_INTERVAL_MINUTES} min.`);
  await runScan();
  cron.schedule(`*/${cfg.SCAN_INTERVAL_MINUTES} * * * *`, runScan);
  // Pick up hashes pasted in the web app's FEEDS card (see livescore.js's
  // syncHashesFromApp) — every HASH_SYNC_MINUTES, cheap (one small GET).
  const syncHashes = () => syncHashesFromApp()
    .then(r => { if (r.error) console.log(`Hash sync from app skipped: ${r.error}`); })
    .catch(e => console.error('Hash sync error:', e));
  if (cfg.ASIANBET_ENABLED) {
    await syncHashes();
    cron.schedule(`*/${cfg.HASH_SYNC_MINUTES} * * * *`, syncHashes);
  }
  // Keep Pinnacle's cached live lists warm for the web app (pinnacle_relay.js).
  // LIVEGAP reads the same lists, so it runs right after each poll.
  if ((cfg.PINNACLE_RELAY && process.env.PORT) || cfg.LIVEGAP_ENABLED) {
    const pollPin = () => Promise.all([
      pinnRelay.pollPinnacle().catch(e => console.error('Pinnacle relay error:', e.message)),
      cfg.ODDSMONITOR_ENABLED ? oddsMon.pollEvents() : null,
    ]).then(() => runLiveGapScan())
      .then(() => (cfg.ODDSMONITOR_ENABLED && cfg.ODDSMONITOR_HISTORY ? oddsMon.saveFinished(ODDSMON_DIR, Date.now(), { minMatched: cfg.ODDSMONITOR_HISTORY_MIN_MATCHED }) : 0))
      .catch(e => console.error('oddsmonitor history error:', e.message));
    if (cfg.ODDSMONITOR_ENABLED) oddsMon.loadSaved(ODDSMON_DIR);
    pollPin();
    cron.schedule('* * * * *', pollPin);
  }
  // Pinnacle pre-match lists for PINNGAP / OPENWATCH / BFPORT and PRICEGAP's Pinnacle reference (pinnacle_relay.js's pre-match rotation).
  if (cfg.PINNGAP_RECORD || (cfg.PRICEGAP_ENABLED && cfg.PRICEGAP_PINNACLE)) {
    const pollPre = () => pinnRelay.pollPinnaclePrematch().catch(e => console.error('Pinnacle pre-match error:', e.message));
    pollPre();
    cron.schedule('*/2 * * * *', pollPre);
  }
  // Refresh hashes daily at 06:00 UTC (hashes rotate ~once/day)
  if (cfg.ASIANBET_ENABLED) cron.schedule('0 6 * * *', () => refreshHashes().catch(e => console.error('Hash refresh error:', e)));
  // Track record: check for newly-finished matches every 30 min (cheap —
  // zero API calls once nothing outstanding is old enough to check). No
  // scorecard message is sent any more (removed 2026-10-04).
  cron.schedule('*/30 * * * *', runSettlementCheck);
  // OpenLine's own coarser cadence — see config.js's OPENLINE_SCAN_INTERVAL_MINUTES.
  // node-cron's minute field only goes 0-59, so `*/N` is invalid once N>=60
  // — express whole-hour intervals via the hour field.
  const olInterval = cfg.OPENLINE_SCAN_INTERVAL_MINUTES;
  const olCron = (olInterval % 60 === 0) ? `0 */${olInterval / 60} * * *` : `*/${olInterval} * * * *`;
  await runOpenlineScan();
  cron.schedule(olCron, () => runOpenlineScan().catch(e => console.error('OpenLine scan error:', e)));
  // PriceGap's own cadences — near (default every minute) and far (every 15 min).
  const everyMin = n => (n % 60 === 0) ? `0 */${n / 60} * * *` : (n <= 1 ? '* * * * *' : `*/${n} * * * *`);
  await runPriceGapScan('near');
  await runPriceGapScan('far');
  cron.schedule(everyMin(cfg.PRICEGAP_SCAN_INTERVAL_MINUTES), () => runPriceGapScan('near').catch(e => console.error('PriceGap near scan error:', e)));
  cron.schedule(everyMin(cfg.PRICEGAP_FAR_SCAN_INTERVAL_MINUTES), () => runPriceGapScan('far').catch(e => console.error('PriceGap far scan error:', e)));
}

main().catch(e => { console.error(e); process.exit(1); });
