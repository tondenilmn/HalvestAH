// ── HalvestAH Telegram Notifier — configuration ───────────────────────────────
// Values are read from environment variables first (for Railway/cloud),
// then fall back to the hardcoded defaults below (for local use).

module.exports = {
  // ── Telegram credentials ─────────────────────────────────────────────────────
  TELEGRAM_TOKEN:   process.env.TELEGRAM_TOKEN   || '8731720026:AAHDDH9tvlluID3Xlvr_HKI11Y5edrHzlhs',
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID || '569463264',

  // ── Data source ───────────────────────────────────────────────────────────────
  // Historical pool Strategy L123 scores against (static/data/Bet365/*.csv +
  // manifest.json, built by build.js) — Bet365-priced to match the live
  // match.bet365_odds it compares against.
  // Local runs: loaded straight from DATA_DIR. Railway/cloud: set DATA_URL to
  // your deployed Cloudflare Pages URL (e.g. https://your-project.pages.dev)
  // and it's fetched from there instead — same manifest.json/CSV bundle the
  // static site itself serves, no separate upload needed.
  DATA_URL: process.env.DATA_URL || null,
  DATA_DIR: process.env.DATA_DIR || '../static/data',

  // ── League tier filter ───────────────────────────────────────────────────────
  // 'ALL' | 'TOP' | 'MAJOR' | 'TOP+MAJOR'
  LEAGUE_TIER: process.env.LEAGUE_TIER || 'TOP+MAJOR',

  // ── Scan frequency ───────────────────────────────────────────────────────────
  SCAN_INTERVAL_MINUTES: parseInt(process.env.SCAN_INTERVAL_MINUTES || '2', 10),

  // ── Display timezone ─────────────────────────────────────────────────────────
  // IANA timezone used for the timestamp shown in Telegram messages.
  DISPLAY_TZ: process.env.DISPLAY_TZ || 'Europe/Rome',

  // ── api-football.com odds verification (optional) ────────────────────────────
  // If set, telegram/apifootball.js fetches Bet365's live price for whatever
  // bet L123 is about to alert on, from an independent source — so the
  // message tells you "odds OK" / "odds lower" directly instead of you having
  // to open Bet365 yourself to check. Only called once per alert (never on
  // every scan cycle) since the free plan caps at 100 req/day. Leave unset to
  // disable — alerts still fire normally, just without this extra line.
  APIFOOTBALL_KEY: process.env.APIFOOTBALL_KEY || '0b7b5d6268aea444fcc7a761147f600f',

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY L123 — Layer 1/2/3 consensus
  // Three independent layers each recommend a bet from historical data, using
  // only the information that layer is allowed to see:
  //   Layer 1 — OPENING ODDS ONLY  (fav opening odds band + opening TL band)
  //   Layer 2 — MOVEMENT ONLY     (line_move, fav/dog odds move, tl_move)
  //   Layer 3 — CLOSING ODDS ONLY (fav closing odds band + closing TL band)
  // Fires in the 10-minute pre-match window (kickoff minus 10 min down to
  // kickoff) when >= L123_MIN_AGREE of the 3 layers independently land on
  // the same bet — odds are read from the live feed (polled every
  // SCAN_INTERVAL_MINUTES, default 2 min). Pre-match rather than in-play so
  // there's time to actually place the bet at a stable price — see
  // PRE_MATCH_WINDOW_MIN in notify.js's matchContext(). Source: telegram/
  // layer_analysis.js convergence study — the "2/3 agree" and "3/3 agree"
  // buckets showed higher hit%/ROI than any single layer alone or matches
  // where layers disagree.
  //
  // Walk-forward validated (2026-08-21): qualifying on the Wilson CI lower
  // bound (L123_MIN_EDGE, see below) rather than the raw point estimate —
  // ROI@fair@mo_lo pooled +7.3% across 5 exploratory held-out months (all 5
  // positive) and +10.6% across 2 never-touched lock-box months (both
  // positive), vs. the prior point-estimate gate which was negative/flat in
  // most of the same months. See telegram/tune_l123_scratch.js.
  // ════════════════════════════════════════════════════════════════════════════
  // Switched off entirely 2026-10-04 at the user's request — ignores the
  // L123_ENABLED env var on purpose (Railway had it set to true). To bring
  // L123 back, restore: process.env.L123_ENABLED === 'true'
  L123_ENABLED:      false,
  L123_TIER:         process.env.L123_TIER    || process.env.LEAGUE_TIER || 'TOP+MAJOR',
  L123_MIN_N:        parseInt(process.env.L123_MIN_N          || '30',  10),  // min historical pool size per layer
  L123_MIN_Z:        parseFloat(process.env.L123_MIN_Z        || '1.8'),      // min z-score per layer
  // Min pp the Wilson CI *lower bound* (conservative hit rate) must clear the
  // baseline by — NOT the raw point-estimate edge. Walk-forward testing showed
  // qualifying on the point estimate suffers from winner's-curse selection
  // bias (best-of-thousands-of-cells picks regress toward baseline OOS),
  // producing negative ROI@fair despite good-looking hit rates. Gating on the
  // pessimistic end of the CI instead bakes that regression in up front.
  L123_MIN_EDGE:     parseFloat(process.env.L123_MIN_EDGE     || '0'),
  L123_MIN_BASELINE: parseFloat(process.env.L123_MIN_BASELINE || '20'),       // min baseline hit rate per layer
  L123_MIN_AGREE:    parseInt(process.env.L123_MIN_AGREE      || '2',   10),  // 2 = fire on 2/3 or 3/3; 3 = 3/3 only

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY LATEGOAL — "still no 2H goal" watch
  // Fires once per match within the LATEGOAL_TRIGGER_WINDOW (default 68-72')
  // if: (a) the
  // HT-conditioned historical pool (fav line/side + HT score, same query the
  // GSA tab runs) shows a qualifying "a goal happens in 2H" bet
  // (LATEGOAL_BETS), AND (b) no goal has actually been scored in the 2nd
  // half yet (current score still equals the HT score captured earlier).
  // The message reports both the static HT-anchor rate AND the live,
  // time-decayed fair odds at the current minute (telegram/live_odds.js,
  // the Node port of computeLiveOdd) — that's the number to check against
  // Bet365's actual in-play price; this strategy does NOT auto-verify a live
  // price itself (unlike L123's 4 market-priced bets, "goal in 2H" markets
  // aren't reliably listed as a single matchable value by api-football —
  // see apifootball.js's SUPPORTED set).
  //
  // Research backing which leagues/configs actually run hot for a 2H goal
  // (2026-08-22): driven almost entirely by each league's OVERALL scoring
  // rate, not a front/back-loading bias — goals_time2 independently confirms
  // the 2H-goal-share is nearly flat (53-56%) across every league checked.
  // Fav-odds-band sweeps within top leagues found no meaningful additional
  // signal (z<1.5 throughout) — league choice is the only real lever, which
  // is exactly what LATEGOAL_TIER controls. NOT walk-forward validated yet
  // (unlike L123) — treat early alerts from this strategy with the same
  // caution as everything pre-validation in this codebase.
  // ════════════════════════════════════════════════════════════════════════════
  LATEGOAL_ENABLED:       process.env.LATEGOAL_ENABLED !== 'false',
  LATEGOAL_TIER:          process.env.LATEGOAL_TIER          || 'TOP+MAJOR',
  // Windowed (not a single minute) so a missed/delayed scan cycle can't let
  // the alert fire arbitrarily late in the 2nd half once outside the window.
  LATEGOAL_TRIGGER_WINDOW: [
    parseInt(process.env.LATEGOAL_TRIGGER_MIN || '68', 10),
    parseInt(process.env.LATEGOAL_TRIGGER_MAX || '72', 10),
  ],
  // "a goal happens in 2H"-flavoured bets this strategy considers. Only the
  // side-agnostic "any goal" bet — favScored2H/homeScored2H/awayScored2H were
  // dropped 2026-08-24 after a leave-one-month-out walk-forward
  // (telegram/backtest_lategoal_favvsany.js) showed that on the subset of
  // instances where one of those three would have been the qualifying bet,
  // over05_2H on the SAME matches was both more accurate (79.5% vs 59.9% hit
  // rate) and more profitable (+8.0% vs +5.2% ROI@mo_lo) — awayScored2H in
  // particular was net-negative out-of-sample (-3.3% ROI@mo_lo), a sign of
  // overfitting to the training pool rather than a real edge.
  LATEGOAL_BETS:          (process.env.LATEGOAL_BETS || 'over05_2H').split(','),
  LATEGOAL_MIN_N:         parseInt(process.env.LATEGOAL_MIN_N    || '30',  10),
  LATEGOAL_MIN_Z:         parseFloat(process.env.LATEGOAL_MIN_Z  || '1.8'),
  LATEGOAL_MIN_EDGE:      parseFloat(process.env.LATEGOAL_MIN_EDGE || '0'), // same Wilson-CI-lower-bound discipline as L123
  LATEGOAL_MIN_BASELINE:  parseFloat(process.env.LATEGOAL_MIN_BASELINE || '20'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY QUIET2H — "expect a quiet 2nd half" watch
  // Mirror image of LATEGOAL: fires once per match right as the 2nd half
  // starts (as soon as an HT snapshot exists, i.e. liveMin >= 45 — no need
  // to wait, unlike LATEGOAL, since this doesn't depend on the 2nd half
  // staying goalless first) if the match's own closing Total Line is low
  // (QUIET2H_TL_BANDS) and the HT-conditioned historical pool (fav
  // line/side + TL band + exact HT score) shows a qualifying
  // under05_2H/under15_2H bet.
  //
  // Research + walk-forward validation (2026-08-23): TL band is by far the
  // dominant driver — TL<2 shows ~32-39% under05_2H / ~70-75% under15_2H
  // (vs. 22.2%/54.9% pooled baseline), TL 2-2.5 shows a smaller but still
  // real elevation (~25-33% / ~60-67%), TL>=2.5 shows no edge at all
  // (QUIET2H_TL_BANDS excludes those bands by default). Walk-forward:
  // 79 qualifying (fav_line/side, TL band, HT state) cells across 10
  // held-out months — 50.6% claimed vs. 49.1% realized (1.5pp gap),
  // tighter than LATEGOAL's own TL-banded calibration.
  //
  // No bookmaker market equivalence trick needed here (unlike LATEGOAL) —
  // "Total Goals — 2nd Half Under 0.5/1.5" is typically a real, directly
  // quotable Bet365 market on its own; api-football just doesn't support
  // checking it (2H-scoped markets aren't in its matchable set), so the
  // message shows the internal computeLiveOdd target only, same as
  // LATEGOAL's fallback when no equivalence/verification applies.
  // ════════════════════════════════════════════════════════════════════════════
  QUIET2H_ENABLED:      process.env.QUIET2H_ENABLED === 'true',
  QUIET2H_TIER:         process.env.QUIET2H_TIER          || 'TOP+MAJOR',
  QUIET2H_TL_BANDS:     (process.env.QUIET2H_TL_BANDS     || '<2,2-2.5').split(','),
  QUIET2H_BETS:         (process.env.QUIET2H_BETS         || 'under05_2H,under15_2H').split(','),
  QUIET2H_MIN_N:        parseInt(process.env.QUIET2H_MIN_N    || '40',  10),
  QUIET2H_MIN_Z:        parseFloat(process.env.QUIET2H_MIN_Z  || '1.8'),
  QUIET2H_MIN_EDGE:     parseFloat(process.env.QUIET2H_MIN_EDGE || '0'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY HTPICK — cross-fit "HT pick" (winner's-curse-corrected)
  // Fires once per match at half-time (same HT_SNAPSHOT_WINDOW QUIET2H uses),
  // picking the best-scoring bet across the full Live Games 2H bet set
  // (over05_2H/over15_2H/under05_2H/under15_2H/homeScored2H/awayScored2H/
  // homeWins2H/awayWins2H/draw2H/btts2H — same set backtested), choosing per
  // key between the pre-match and HT-conditioned pool. UNLIKE LATEGOAL/
  // QUIET2H (which score a single historical pool directly), this is
  // cross-fit selected: the historical DB is split into two disjoint folds
  // (row.fold, stamped once at load time) and a candidate only qualifies if
  // it clears the bar in at least one fold, always PRICED using the OTHER
  // fold's numbers — see engine.js's mergeCrossFit().
  //
  // Why this matters here specifically: walk-forward backtested (leave-3-
  // months-out, telegram/backtest_live_ui_split_sample.js) — naive single-
  // pool select+price on this exact bet set lost -22% to -29% ROI@price
  // despite a reasonable ~40-50% hit rate (classic winner's-curse: the pool
  // that makes a candidate look best is the same one being asked how good it
  // is). Cross-fit selection flipped that to +4% to +22% ROI@price,
  // consistently positive across every test month, with hit rate barely
  // moved. Do NOT relax this to a single-pool pick without re-running that
  // backtest — the naive version is a real money-loser despite looking fine
  // on hit rate alone.
  // ════════════════════════════════════════════════════════════════════════════
  HTPICK_ENABLED:   process.env.HTPICK_ENABLED === 'true', // OFF by default (2026-08-29) — user asked to narrow Telegram to just the BTTS/O-U live families (LATEGOAL, QUIET2H, NEWMODEL's O-U+BTTS legs); this fires across the full 32-bet-type set, not scoped to those. Set HTPICK_ENABLED=true to re-enable.
  HTPICK_TIER:      process.env.HTPICK_TIER          || 'TOP+MAJOR',
  HTPICK_MIN_N:     parseInt(process.env.HTPICK_MIN_N    || '15',  10), // DEFAULT_MIN_N, matches the backtested config
  HTPICK_MIN_Z:     parseFloat(process.env.HTPICK_MIN_Z  || '1.5'), // MIN_Z, matches the backtested config
  HTPICK_MIN_EDGE:  parseFloat(process.env.HTPICK_MIN_EDGE || '0'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY DASHBOARD — cross-fit opening-odds pick (mirrors the Web UI's
  // Daily Dashboard "Signal 1" pick, static/app.js's openingOddsSignal).
  // Single-layer: opening AH-odds band + opening Total-Line cluster only, no
  // movement/closing-odds info — deliberately simpler than L123's 3-layer
  // consensus. Restricted to the same 13 FT/pre-match bet keys the Dashboard
  // itself picks from (straight 1X2, FT totals, BTTS, FT team totals) — see
  // notify.js's _DASHBOARD_BET_KEYS. Cross-fit selected (row.fold split, see
  // engine.js's mergeCrossFit()) — same fix as HTPICK, applied here because
  // this is the identical argmax-over-many-candidates shape.
  //
  // ONLY fires for a bet that actually clears DASHBOARD_MIN_N/Z/EDGE — unlike
  // the Web UI dashboard (which falls back to showing a non-qualifying
  // "best guess" bet when nothing clears the bar, purely for display), a
  // Telegram alert must never fire on that fallback.
  //
  // Fires in the window from kickoff down to DASHBOARD_WINDOW_MIN minutes
  // before it (default 15 — a bit earlier than L123's 10, since this signal
  // doesn't depend on near-kickoff price movement the way L123's Layer 2/3
  // do). Walk-forward backtested (telegram/backtest_dashboard_split_sample.js,
  // 3 held-out months, TOP+MAJOR): naive single-pool select+price -1.7% to
  // -5.4% ROI@mo -> cross-fit +0.2% to +3.5%, positive in all 3 months.
  // ════════════════════════════════════════════════════════════════════════════
  DASHBOARD_ENABLED:    process.env.DASHBOARD_ENABLED === 'true', // OFF by default (2026-08-29) — pre-match fixture scan, not one of the live BTTS/O-U in-play bets the user asked to focus on. Set DASHBOARD_ENABLED=true to re-enable.
  DASHBOARD_TIER:       process.env.DASHBOARD_TIER          || 'TOP+MAJOR',
  DASHBOARD_WINDOW_MIN: parseInt(process.env.DASHBOARD_WINDOW_MIN || '15', 10),
  DASHBOARD_MIN_N:      parseInt(process.env.DASHBOARD_MIN_N    || '15',  10), // DEFAULT_MIN_N, matches the backtested config
  DASHBOARD_MIN_Z:      parseFloat(process.env.DASHBOARD_MIN_Z  || '1.5'), // MIN_Z, matches the backtested config
  DASHBOARD_MIN_EDGE:   parseFloat(process.env.DASHBOARD_MIN_EDGE || '0'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY NEWMODEL — E8: `static/live_model.js` (LIVE_BETTING_PLAN.md Part E)
  // as an independent, OPT-IN, DISABLED-BY-DEFAULT signal source, alongside
  // (not replacing) L123/LATEGOAL/QUIET2H/HTPICK/DASHBOARD. The pricing engine
  // itself (state-conditioned goal-hazard + gamma-Poisson) has NOT been
  // walk-forward validated against real outcomes yet — that is a separate
  // follow-up (E6) — so this must stay off by default until it has its own
  // logged track record (see track_record.js's per-strategy breakdown).
  //
  // Trigger: HT window only (reuses the existing HT_SNAPSHOT_WINDOW/
  // _htSnapshots capture mechanism in notify.js — no new snapshot logic).
  // A red-card-triggered reprice (LIVE_BETTING_PLAN.md Part C 3A "new" bullet)
  // was scoped but NOT implemented — see notify.js's NEWMODEL section header
  // comment for why (no fixture-events polling exists anywhere in this
  // codebase today, and adding one cheaply enough to respect the 100/day
  // api-football budget while still catching a red card promptly is a real
  // scope expansion, not a lightweight addition).
  //
  // Markets: Over/Under FT total (at the match's own closing Total Line —
  // verified for free via the live feed's own ov_c/un_c fields, the same
  // fields L123's liveOddsForBet() already reads, so this costs ZERO
  // api-football budget for the common case), BTTS FT (verified via
  // apifootball.js, costs 1 call), 2nd-half result (home/draw/away — no
  // api-football equivalent exists for a half-scoped result market, so this
  // is always sent unverified, gated on a higher probability floor instead).
  //
  // Gate: always attempts price verification first (feed price for O/U, one
  // budgeted api-football call for BTTS only if O/U didn't already qualify);
  // fires only if the model's Wilson-style MC-lower probability (`lo`) clears
  // the verified market's implied probability by NEWMODEL_MIN_EDGE_PP. If no
  // price is available at all (feed missing ov_c/un_c AND api-football has no
  // BTTS price AND the candidate is the unverifiable 2H-result market), it
  // still fires — clearly labeled "unverified" — but only if `lo` clears the
  // more conservative NEWMODEL_MIN_LO_UNVERIFIED floor.
  // ════════════════════════════════════════════════════════════════════════════
  NEWMODEL_ENABLED:             process.env.NEWMODEL_ENABLED === 'true', // OFF by default (2026-08-29) — user asked to remove the HT reprice notification from Telegram (covers both runStrategyNewModel and runStrategyNewModelRecheck, gated on the same flag); set NEWMODEL_ENABLED=true to re-enable
  NEWMODEL_TIER:                process.env.NEWMODEL_TIER || 'TOP+MAJOR',
  NEWMODEL_MC_SAMPLES:          parseInt(process.env.NEWMODEL_MC_SAMPLES || '500', 10),
  // Min percentage points the model's CI-lower probability must clear the
  // verified market's implied probability by, before alerting.
  NEWMODEL_MIN_EDGE_PP:         parseFloat(process.env.NEWMODEL_MIN_EDGE_PP || '5'),
  // When no price could be verified at all, require this much more raw
  // confidence (CI-lower %) before firing — a stand-in for the missing price
  // check, deliberately stricter than the edge-gated path above.
  NEWMODEL_MIN_LO_UNVERIFIED:   parseFloat(process.env.NEWMODEL_MIN_LO_UNVERIFIED || '60'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY FOCUS — 1T/2T Over/Under 0.5/1.5 watch (PLAN_FOCUS_BETS.md)
  // Only the 7 keys over05_1H/over15_1H/under05_1H/over05_2H/over15_2H/
  // under05_2H/under15_2H are in scope. UNLIKE every other strategy here,
  // FOCUS does not pick a bet live via any threshold sweep — its candidate
  // set was fixed OFFLINE by telegram/focus_config_search.js's walk-forward +
  // cross-fit config search (telegram/data/focus_configs.json). At alert
  // time this only checks "does the live match's own fav-line/side/TL-band/
  // tier/TL-move/Over-Under-move (+ HT score, for the 4 2H keys) match one of
  // those validated cells" — see focus_select.js.
  //
  // Fires for 1H keys in the same pre-match window L123 uses (kickoff minus
  // FOCUS_PRE_WINDOW_MIN), and for the 4 2H keys at half-time (same
  // HT_SNAPSHOT_WINDOW every other HT-triggered strategy uses).
  //
  // IMPORTANT — see BETTING_EDGE_ANALYSIS.md's "Focus bets" section: as of
  // 2026-08-29, focus_configs.json has very few surviving cells (most of the
  // 7 keys have NO validated config at all after a calibration-bias fix
  // removed ~30 look-alike "edges"). This is deliberately conservative —
  // FOCUS will simply stay silent for a key with no surviving cell rather
  // than fall back to an unvalidated guess. Re-run focus_config_search.js
  // periodically as more months of data accumulate; it may find more.
  // ════════════════════════════════════════════════════════════════════════════
  FOCUS_ENABLED:        process.env.FOCUS_ENABLED === 'true', // OFF by default since 2026-11-21 (user: lower Railway memory — silent and losing; each needs the 0.7 GB history in RAM)
  // Silent since 2026-10-10 (user request — Telegram keeps LATEGOAL, PRICEGAP, CROSSDOG): FOCUS still runs and its
  // would-be alerts go to data/silent_alerts/ instead of Telegram. FOCUS_ALERTS=true to send again.
  FOCUS_ALERTS:            process.env.FOCUS_ALERTS === 'true',
  FOCUS_PRE_WINDOW_MIN: parseInt(process.env.FOCUS_PRE_WINDOW_MIN || '10', 10),
  FOCUS_MIN_LIVE_N:     parseInt(process.env.FOCUS_MIN_LIVE_N || '50', 10), // min size of the live _dbAll pool backing a matched cell

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY LIVEWATCH — live probability threshold watch (added 2026-08-29)
  // The broader ask behind FOCUS: "tell me when a bet's live probability
  // crosses a threshold and it hasn't happened yet" — for ANY live match, not
  // just the handful of configs focus_config_search.js validated offline.
  // UNLIKE Strategy FOCUS (only fires on a pre-validated cell, at one fixed
  // window — pre-kickoff for 1H, HT for 2H), LIVEWATCH:
  //   - uses the plain historical hit-rate for this match's own fav-line/side
  //     + closing-TL-band (+ exact HT score, for 2H keys) — the same numbers
  //     already shown in the web UI's "1T/2T Goals Focus" panel — with NO
  //     offline validation step, so it WILL alert on configurations nobody
  //     has walk-forward-checked,
  //   - gates on the CONSERVATIVE Wilson-CI-lower-bound live probability
  //     (not the raw point estimate) clearing LIVEWATCH_THRESHOLD_PCT — same
  //     discipline L123/LATEGOAL/QUIET2H all use (gating on the point
  //     estimate produced negative ROI out-of-sample in this codebase's own
  //     walk-forward testing) — and the message's "minimum odds" is likewise
  //     the model's own CI-lower-bound-implied price, not the raw point
  //     estimate,
  //   - each key now fires at ONE fixed checkpoint instead of being swept
  //     continuously (2026-08-29, at the user's request), chosen per the
  //     bet's own direction+half — mirrors why LATEGOAL/QUIET2H each have a
  //     single natural entry point (LATEGOAL waits for a specific window
  //     before the "still hasn't happened" claim is meaningful; QUIET2H fires
  //     the moment its own condition first becomes checkable):
  //       Over,  1H (over05_1H/over15_1H + homeScored1H/awayScored1H):
  //         LIVEWATCH_TRIGGER_WINDOW_1H_OVER  (default 18'-22', "around 20'")
  //       Under, 1H (under05_1H):
  //         LIVEWATCH_TRIGGER_WINDOW_1H_UNDER (default 0'-4', start of 1H —
  //         an Under's edge is highest before anything has had a chance to
  //         happen yet, unlike an Over, which needs time to accumulate
  //         evidence that it's running late)
  //       Over,  2H (over05_2H/over15_2H + homeScored2H/awayScored2H):
  //         LIVEWATCH_TRIGGER_WINDOW_2H_OVER  (default 68'-72', "around 70'")
  //       Under, 2H (under05_2H/under15_2H):
  //         LIVEWATCH_TRIGGER_WINDOW_2H_UNDER (default 44'-50', start of 2H —
  //         same HT window QUIET2H itself fires in, same reasoning as the 1H
  //         Under case above)
  //     Each window stays a small range rather than one exact minute so a
  //     missed/delayed scan cycle can't skip the check entirely — same
  //     convention as LATEGOAL_TRIGGER_WINDOW.
  // This was originally shipped explicitly UNVALIDATED — a real-time
  // convenience alert, not a backtested strategy like L123/LATEGOAL/QUIET2H.
  // `telegram/backtest_livewatch.js` (added 2026-09-05) closed part of that
  // gap with a walk-forward check across 2 held-out months. Findings:
  //   - 9 of the 11 keys (all three 1H keys + all 4 "team to score" keys +
  //     over15_1H/under05_1H) NEVER fired at any threshold tested (55-75%) —
  //     the fav-line/side + TL-band conditioning has no measurable edge over
  //     baseline for those markets in this dataset (same conclusion FOCUS's
  //     own offline search already reached — see focus_configs.json's "very
  //     few surviving cells"). This is a real finding, not a config problem —
  //     don't expect loosening the gate further to make those keys fire.
  //   - Only under15_2H (checked exactly at HT — its match-state assumption
  //     is exact, not an approximation) and over05_2H (checked at 70', whose
  //     backtested volume is an optimistic ceiling — see the file header
  //     caveat) ever cleared the gate, and both are reasonably calibrated.
  //   - Sweep result at TIER=ALL: 70% threshold gave the best calibration
  //     (realized 71.6% vs claimed 73.0%, -1.4pp gap) at real volume
  //     (~163/month); 65% tripled volume but the gap widened to +4.0pp.
  // Bottom line: LIVEWATCH in practice is really just under15_2H (+ a lower-
  // volume over05_2H) — treat it accordingly, same caution as NEWMODEL for
  // anything outside those two keys.
  // ════════════════════════════════════════════════════════════════════════════
  LIVEWATCH_ENABLED:            process.env.LIVEWATCH_ENABLED === 'true', // OFF by default since 2026-11-21 (user: lower Railway memory — silent and losing; each needs the 0.7 GB history in RAM)
  // Silent since 2026-10-10 (user request — Telegram keeps LATEGOAL, PRICEGAP, CROSSDOG): LIVEWATCH still runs and its
  // would-be alerts go to data/silent_alerts/ instead of Telegram. LIVEWATCH_ALERTS=true to send again.
  LIVEWATCH_ALERTS:        process.env.LIVEWATCH_ALERTS === 'true',
  LIVEWATCH_TIER:               process.env.LIVEWATCH_TIER || 'ALL',
  LIVEWATCH_MIN_N:              parseInt(process.env.LIVEWATCH_MIN_N || '50', 10),
  // 70% chosen via backtest_livewatch.js's walk-forward sweep (best
  // calibration at TIER=ALL — see comment block above).
  LIVEWATCH_THRESHOLD_PCT:      parseFloat(process.env.LIVEWATCH_THRESHOLD_PCT || '70'),
  // Min pp the STATIC (pre-live-decay) Wilson CI lower bound of this match's
  // own conditioned pool (TL-band, +HT-state for 2H keys) must clear a
  // LESS-conditioned baseline pool by (fav-line/side [+TL-band for 2H]) —
  // same "cfgRows vs. a less-conditioned base pool" edge check L123/QUIET2H
  // already use, added 2026-08-29 at the user's request ("only show matches
  // where the selected bets are above baseline"). This is separate from
  // LIVEWATCH_THRESHOLD_PCT: the edge check says "this specific config is
  // meaningfully different from the generic case", the threshold check says
  // "and time has decayed it convincingly high/low" — both must pass.
  LIVEWATCH_MIN_EDGE:           parseFloat(process.env.LIVEWATCH_MIN_EDGE || '0'),
  LIVEWATCH_TRIGGER_WINDOW_1H_OVER: [
    parseInt(process.env.LIVEWATCH_TRIGGER_1H_OVER_MIN || '18', 10),
    parseInt(process.env.LIVEWATCH_TRIGGER_1H_OVER_MAX || '22', 10),
  ],
  LIVEWATCH_TRIGGER_WINDOW_1H_UNDER: [
    parseInt(process.env.LIVEWATCH_TRIGGER_1H_UNDER_MIN || '0', 10),
    parseInt(process.env.LIVEWATCH_TRIGGER_1H_UNDER_MAX || '4', 10),
  ],
  LIVEWATCH_TRIGGER_WINDOW_2H_OVER: [
    parseInt(process.env.LIVEWATCH_TRIGGER_MIN || process.env.LIVEWATCH_TRIGGER_2H_OVER_MIN || '68', 10),
    parseInt(process.env.LIVEWATCH_TRIGGER_MAX || process.env.LIVEWATCH_TRIGGER_2H_OVER_MAX || '72', 10),
  ],
  LIVEWATCH_TRIGGER_WINDOW_2H_UNDER: [
    parseInt(process.env.LIVEWATCH_TRIGGER_2H_UNDER_MIN || '44', 10),
    parseInt(process.env.LIVEWATCH_TRIGGER_2H_UNDER_MAX || '50', 10),
  ],
  // The 7 O/U keys (focus_lib.FOCUS_KEYS) plus 4 "team to score" keys —
  // homeScored1H/awayScored1H/homeScored2H/awayScored2H — added 2026-08-29 at
  // the user's request ("probability for Home/Away team to score, not yet
  // happened"). These 4 are NOT part of focus_lib.FOCUS_KEYS (they're not
  // offline-validated by focus_config_search.js/Strategy FOCUS — see
  // notify.js's LIVEWATCH_EXTRA_KEYS comment) but are already fully supported
  // by engine.js's BETS list and both live-decay functions, so no new pricing
  // logic was needed to add them here.
  LIVEWATCH_KEYS: (process.env.LIVEWATCH_KEYS ||
    'over05_1H,over15_1H,under05_1H,over05_2H,over15_2H,under05_2H,under15_2H,' +
    'homeScored1H,awayScored1H,homeScored2H,awayScored2H').split(','),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY OPENLINE — bet the OPENING 1X2 price, not closing (added 2026-09-05)
  // Fires the moment a match's opening odds are first seen — asianbetsoccer's
  // nextgame.html (tablenext table) publishes them roughly a week before
  // kickoff (confirmed live 2026-09-05: day7 already carries populated
  // 1X2/AH/TL opening odds) — rather than waiting for the pre-kickoff window
  // every other pre-match strategy here (L123, DASHBOARD, FOCUS) fires in.
  //
  // Genesis: backtest_l1_standalone_pricing.js found Layer 1 (opening-odds/TL
  // cross-fit signal) has NO edge vs the real CLOSING market price (pooled
  // ROI -6.9%/19 months) — same conclusion as the full L123 consensus.
  // backtest_l1_at_opening_price.js asked the different question this
  // strategy actually bets on — same signal, priced/settled at the OPENING
  // market price instead — and found the gap mostly closes (-1.0% "always",
  // +2.1% gated on clearing our own min-odds). backtest_l1_opening_breakdown.js
  // then found that +2.1% wasn't broad — Over/Under 2.5 FT contributed
  // nothing or lost in every tier; only the 1X2 match-winner markets
  // (homeWinsFT/awayWinsFT) carried it. backtest_l1_1x2_lockbox.js validated
  // THAT narrowed hypothesis with a proper walk-forward split — candidate set
  // fixed to {homeWinsFT, awayWinsFT} a priori, bands/thresholds unchanged
  // from every prior script, 14 exploratory months vs. 5 never-touched
  // lock-box months (Bet365_03_26..07_26), gated ROI checked for outlier-
  // driven results (top3WinShare 1-12% — thousands of small wins, not a
  // couple of lucky longshots):
  //   TIER      EXPLORATORY gated ROI   LOCK-BOX gated ROI
  //   TOP+MAJOR        +5.9%  (n=1411)         +18.8%  (n=433)
  //   OTHER            +17.4% (n=12035)        +20.3%  (n=4416)
  //   ALL              +16.3% (n=13842)        +21.5%  (n=5404)
  // Real, reproducible edge in every tier, on the never-touched months too —
  // the strongest validation result in this codebase. Default tier is ALL
  // (best-supported lock-box number, and homeWinsFT flipped sign in
  // TOP+MAJOR alone — see the backtest file for that caveat).
  //
  // CAVEAT — execution risk, not a stats problem: this requires actually
  // betting at (or very near) the true opening price, which for a match a
  // week out may not stay available/bettable at real stakes on every league
  // Bet365 lists that early. The backtest can't measure whether you can
  // actually get matched at the observed price — only that the "opening"
  // price recorded in the historical dataset, if you could bet it, was
  // profitable. Firing as soon as the match enters the scan window (rather
  // than on a delay) is specifically meant to minimize this gap.
  //
  // Uses the SAME bands/MIN_N/MIN_Z/MIN_EDGE as every backtest script above
  // (15/1.5/0pp) — NOT L123's own thresholds (30/1.8/20%) — changing these
  // would mean alerting on something other than what was actually validated.
  // Cross-fit at alert time too (row.fold A/B, price from the OTHER fold),
  // mirroring the backtest's own mechanism — plain single-pool pricing (what
  // L123's layer1Live does) was NOT what was validated here, so OPENLINE
  // doesn't reuse layer1Live.
  OPENLINE_ENABLED:     process.env.OPENLINE_ENABLED === 'true', // OFF by default since 2026-11-21 (user: lower Railway memory — silent and losing; each needs the 0.7 GB history in RAM)
  // Silent since 2026-10-10 (user request — Telegram keeps LATEGOAL, PRICEGAP, CROSSDOG): OPENLINE still runs and its
  // would-be alerts go to data/silent_alerts/ instead of Telegram. OPENLINE_ALERTS=true to send again.
  OPENLINE_ALERTS:         process.env.OPENLINE_ALERTS === 'true',
  OPENLINE_TIER:        process.env.OPENLINE_TIER        || 'ALL',
  OPENLINE_MIN_N:       parseInt(process.env.OPENLINE_MIN_N   || '15',  10),
  OPENLINE_MIN_Z:       parseFloat(process.env.OPENLINE_MIN_Z || '1.5'),
  OPENLINE_MIN_EDGE:    parseFloat(process.env.OPENLINE_MIN_EDGE || '0'),
  // How many days ahead to scan (tablenext is day-indexed, day0=today).
  // asianbetsoccer's next-games list stops at day7 (day8+ are empty, checked
  // 2026-10-04), so 7 = everything there is.
  OPENLINE_WINDOW_DAYS: parseInt(process.env.OPENLINE_WINDOW_DAYS || '7', 10),
  // Same cadence as PRICEGAP's far scan (PRICEGAP_FAR_SCAN_INTERVAL_MINUTES,
  // also days 1-7). Each run costs OPENLINE_WINDOW_DAYS+1 fetches from botbot3.
  OPENLINE_SCAN_INTERVAL_MINUTES: parseInt(process.env.OPENLINE_SCAN_INTERVAL_MINUTES || '15', 10),
  // FIRST SIGHT (2026-10-04, replacing the 6-7-days-out fire window of
  // 2026-09-06): each match is decided ONCE, the first scan its Bet365 AH +
  // 1X2 prices are listed, at any distance from kick-off — alert if the pick
  // qualifies and the CURRENT price clears mo_lo, otherwise never. Why: the
  // edge lives in the early price. Same picks over 19 months, gated on mo_lo:
  // at the OPENING price +25.2% / lock-box +33.8% ROI (19/19 months); at the
  // CLOSING price −5.9% / −23.5% (7/19), and still losing when the closing
  // price hadn't dropped below opening. So no re-checking toward kick-off.
  // The fire window was only needed because the alert used to show the
  // opening price as "current" (fixed 2026-10-04).
  // After a restart that lost the decision store (no Railway volume), a match
  // can't be told apart from a new listing — on the process's FIRST scan only,
  // undecided matches closer than this many days are marked decided silently.
  OPENLINE_RESTART_MIN_DAYS: parseFloat(process.env.OPENLINE_RESTART_MIN_DAYS || '6'),

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY CROSSDOG — back the dog when Sbobet's line disagrees (added 2026-09-05)
  // Genesis: the user asked whether having BOTH Bet365 and Sbobet historical
  // datasets (static/data/Bet365 + static/data/Sbobet, both scraped from the
  // same source — identical Date/Time/League/Home Team/Away Team columns, so
  // an EXACT join works, no fuzzy team-name matching needed) could surface a
  // profitable config neither book alone reveals. telegram/backtest_book_
  // disagreement.js swept all 32 bet types by Sbobet-vs-Bet365 closing
  // disagreement, cell-conditioned on Bet365's own exact (fav_line, fav_side,
  // exact closing TL, tier) so any residual "edge" is Sbobet's genuinely
  // independent information, not just a finer read of Bet365's own price.
  //
  // Only one bet type survived the jump from hit-rate-vs-baseline to REAL
  // ROI at Bet365's own closing price: dogCover (backing the underdog),
  // specifically when Sbobet's fav_line is LOWER than Bet365's (Sbobet rates
  // the favourite less strongly — "DOWN" bucket). Overs/Unders looked
  // promising on hit-rate but the edge vanished once priced (the market had
  // already absorbed that information) — see the file's header comment for
  // the full methodology and why the naive/uncontrolled version looked much
  // bigger (confound: coarse TL-band conditioning let disagreement direction
  // just re-detect Bet365's own price position within the band).
  //
  // Walk-forward qualifying-gate test (backtest_book_disagreement.js's
  // dogCoverDeepDive, train-only Wilson CI-lower hit rate per (fav_line,
  // fav_side, tier) cell, only counted as qualifying if that conservative
  // implied price beats the real dog_oc price on offer — same mo_lo
  // discipline every other strategy here uses): 8/8 held-out months
  // positive, pooled +17.6% ROI on 6,294 qualifying bets (32.8% coverage of
  // the DOWN bucket), while the REJECTED bets averaged -7.6% — the gate is
  // doing real discriminative work, not riding a uniformly good bucket.
  // Concentration check: HOME/AWAY favourites near-identical (13.9%/13.4%),
  // MAJOR (+14.1%, n=3638) and OTHER (+13.7%, n=15332) both strong (TOP too
  // thin, n=198, to judge) — EXCEPT fav_line=1.0, which alone is -8.7% ROI
  // (n=2978). No special-case exclusion needed for that: its own cell's
  // Wilson CI-lower hit rate (~47-49%, see crossdog_cells.json) is naturally
  // too low to clear a realistic dog_oc price, so the per-cell gate below
  // screens it out on its own — confirmed by the deep-dive gate test above,
  // which needed no manual fav_line filter to hit 8/8 positive months.
  //
  // Cell table: telegram/data/crossdog_cells.json, built by
  // crossdog_config_search.js from ALL available merged history (not
  // walk-forward split — this is the production table). Re-run periodically
  // as more months accumulate, same maintenance model as focus_configs.json.
  //
  // Live mechanics (notify.js): fires in the same pre-kickoff window as L123
  // (CROSSDOG_WINDOW_MIN, using near-kickoff odds from BOTH books as a
  // same-timing-approximation of "closing", same caveat PRE_MATCH_WINDOW_MIN's
  // own comment gives for L123). Requires Sbobet's live match to be joined by
  // TEAM NAME (crossdog_lib has no id-space in common between books — Sbobet
  // match ids are unrelated to Bet365's) and both books to agree on which
  // side is favoured (buildCfgFromMatch run on each book's own odds
  // independently) before fav_line can be compared at all. Live gate: cell's
  // train-derived Wilson CI-lower implied price must beat the LIVE Bet365
  // dog_oc price actually on offer (liveOddsForBet — the exact same live
  // feed field L123 already reads, zero extra API cost).
  // ════════════════════════════════════════════════════════════════════════════
  // How often to adopt hashes pasted in the web app's FEEDS card
  // (GET <HASH_RELAY_URL or DATA_URL>/api/hashes?raw=1). 1-59.
  HASH_SYNC_MINUTES:         Math.min(59, Math.max(1, parseInt(process.env.HASH_SYNC_MINUTES || '5', 10))),
  // Keep Pinnacle's cached live lists warm from this server and serve them at
  // GET /pinnacle on the relay server, so the web app's MATCHES tab has fresh
  // Pinnacle prices without a ~15-min warm-up (telegram/pinnacle_relay.js).
  // Polls every minute; needs Railway public networking (PORT), like /hashes.
  PINNACLE_RELAY:            process.env.PINNACLE_RELAY !== 'false',

  // ── Strategy PRICEGAP — pre-match Bet365 ≥ X% above Sbobet fair (same line) ─
  // The web app's SCANNER tab as a Telegram alert (telegram/pricegap.js):
  // Bet365's CURRENT AH / goals O-U price vs Sbobet's CURRENT de-vigged price
  // on the SAME line. Backtest (CrossBooks, 14 months): opening ≥5% → +6.4%
  // ROI (12/14 months); after movement ≥5% → +6.2% (10/14), AH-only ≥5% →
  // +9.3% (12/14). Edges at/above PRICEGAP_MAX_EDGE_PCT are skipped (almost
  // always a stale price). One alert per match+market+side per 24h.
  PRICEGAP_ENABLED:          process.env.PRICEGAP_ENABLED !== 'false',
  // Price source for PRICEGAP / OPENWATCH (and CROSSDOG's pre-match scan), added 2026-12-31:
  // asianbetsoccer put its data behind a login on 2026-12-24 (no alerts since), so the default
  // is now 7msport's per-match price histories (sevenm_feed.js) — Bet365 + Sbobet, timestamped.
  // 'asianbet' = the old tablenext files (only works again with a valid hash).
  PRICE_FEED:                (process.env.PRICE_FEED || '7m').toLowerCase(),
  // Each match is read on its own: kick-off ≤ 3 h every SEVENM_FEED_HOT_MIN, ≤ 24 h every
  // SEVENM_FEED_NEAR_MIN, later every SEVENM_FEED_FAR_MIN (minutes; sevenm_feed.js reads them),
  // at most SEVENM_FEED_MAX_REQ requests per near scan (every minute) and
  // SEVENM_FEED_FAR_MAX_REQ per far scan (every 15 min). 1X2 histories are read too (SEVENM_FEED_X12,
  // on since 2027-01-02 for OPENWATCH's Bet365 1X2 recorder; =false to drop) — 3 requests a match
  // instead of 2, so the budgets were raised by half (120 → 180, 450 → 675) to keep the cadence.
  SEVENM_FEED_MAX_REQ:       parseInt(process.env.SEVENM_FEED_MAX_REQ || '180', 10),
  SEVENM_FEED_FAR_MAX_REQ:   parseInt(process.env.SEVENM_FEED_FAR_MAX_REQ || '675', 10),
  // With 7msport's timestamps the alert gate is the price's age instead of two scans: a side alerts
  // once Bet365's price for that market has stood unchanged this long (alerts sent < 2 min after a
  // Bet365 change lost −20% in research_alert_7m.js; the rest +8%).
  PRICEGAP_7M_MIN_AGE_S:     parseInt(process.env.PRICEGAP_7M_MIN_AGE_S || '120', 10),
  // …and at most this old, in seconds; 0 = no limit (default). Added at 3600 after 2 of the first 4 alerts
  // were already lower on bet365.it (price unchanged ~4 h on 7msport), switched off the same day: one of
  // the bettable ones had stood 40 h (Cavese v Bari, kick-off 65 h away), so age didn't tell them apart.
  PRICEGAP_7M_MAX_AGE_S:     parseInt(process.env.PRICEGAP_7M_MAX_AGE_S || '0', 10),
  // Leagues never alerted by PRICEGAP / OPENWATCH: a case-insensitive regex on the league name, e.g.
  // "Leumit|Israel" (both unbettable alerts of 2026-12-31 were Israeli Liga Leumit). Empty = none.
  PRICEGAP_SKIP_LEAGUES:     process.env.PRICEGAP_SKIP_LEAGUES || '',
  // Re-alert the same PRICEGAP / OPENWATCH bet (same line) when its price has moved by ≥ STEP since the
  // last alert, ≥ MIN minutes later, still ≥ the edge; at most MAX extra alerts per bet in 24 h (0 = never).
  // ✅ Bet it / ❌ Lower / 🚫 Not offered buttons under PRICEGAP / OPENWATCH alerts; taps and price replies are
  // read with Telegram getUpdates and logged to data/feedback/ (feedback.js, GET /feedback/report).
  FEEDBACK_ENABLED:          process.env.FEEDBACK_ENABLED !== 'false',
  PRICEGAP_REALERT_STEP:     parseFloat(process.env.PRICEGAP_REALERT_STEP || '0.03'),
  PRICEGAP_REALERT_MIN:      parseInt(process.env.PRICEGAP_REALERT_MIN || '30', 10),
  PRICEGAP_REALERT_MAX:      parseInt(process.env.PRICEGAP_REALERT_MAX || '3', 10),
  // The asianbetsoccer feed (live list, hash discovery with a headless browser, hash sync): off by
  // default since its login wall — it only failed and ran Chromium every few minutes.
  ASIANBET_ENABLED:          process.env.ASIANBET_ENABLED === 'true',
  PRICEGAP_MIN_EDGE_PCT:     parseFloat(process.env.PRICEGAP_MIN_EDGE_PCT || '5'),
  // 2026-10-10 (user report: Vendsyssel v HB Køge Over 2.5 alerted @1.88 while the site already
  // showed 1.70 — the feed was one refresh behind Bet365): a gap must be seen on this many
  // scans in a row (≤ 2.5 intervals apart, same scope) before it alerts.
  PRICEGAP_MIN_SCANS:        parseInt(process.env.PRICEGAP_MIN_SCANS || '2', 10),
  PRICEGAP_MAX_EDGE_PCT:     parseFloat(process.env.PRICEGAP_MAX_EDGE_PCT || '15'),
  PRICEGAP_TIER:             process.env.PRICEGAP_TIER || 'ALL',
  // 1X2 gaps alongside AH / goals (added 2026-10-04,
  // telegram/backtest_pricegap_1x2.js: 20 months direct Bet365-vs-Sbobet 1X2,
  // opening vs opening ≥5% → +6.2% ROI, 17/20 months). The two conditions that
  // make it pay — opening prices only, power de-vig — are enforced in
  // pricegap.js, not here, because outside them the backtest found nothing
  // (closing vs closing: +0.1%). This flag only turns the market on or off.
  // Off since 2026-10-24 (user request — 1X2 alerts −53.8% on 8 settled, PINNGAP's 1X2 −9.6% on 2,872).
  PRICEGAP_X12:              process.env.PRICEGAP_X12 === 'true',
  // Pinnacle as a second reference (added 2026-10-11, telegram/research_7m_timing.js
  // on 7msport's timestamped history, 2026-04 → 10, 80k matches): Bet365 ≥ 5% above
  // Pinnacle's pre-match fair on the same AH / goal line → +3.4% on 15,049 first gaps,
  // 6/7 months, CLV +2.3% — and Pinnacle prices ~2× as many fixtures as Sbobet. AH and
  // goals only, never 1X2. Sbobet stays first: a side flagged by both alerts once, as
  // Sbobet. Pinnacle's pre-match copy must be ≤ PRICEGAP_PIN_MAX_AGE_S old (gaps live a
  // median 7–9 min, so an older copy is mostly a moved price).
  PRICEGAP_PINNACLE:         process.env.PRICEGAP_PINNACLE !== 'false',
  PRICEGAP_PIN_MAX_AGE_S:    parseFloat(process.env.PRICEGAP_PIN_MAX_AGE_S || '300'),
  // 7msport check before each AH / goal-line alert (added 2026-10-11, telegram/sevenm.js):
  // Bet365's latest pre-match price on 7msport for that market. Another line, or a
  // price below the alert's minimum → blocked (our feed is behind Bet365); lower but
  // ≥ the minimum → sent at 7msport's price; within PRICEGAP_7M_TOL → sent as is;
  // match not found or 7msport unreachable → sent as before (never blocks blind).
  PRICEGAP_7M:               process.env.PRICEGAP_7M !== 'false',
  PRICEGAP_7M_TOL:           parseFloat(process.env.PRICEGAP_7M_TOL || '0.02'),
  // bet365.it check before each PRICEGAP / OPENWATCH AH / goal-line alert (added
  // 2026-12-31, telegram/diretta.js): bet365.it's own price on Diretta.it. Below
  // the minimum or the line not quoted → blocked; found → sent at bet365.it's price;
  // match not found / Diretta unreachable → sent as before. DIRETTA_BLOCK_OFF: also
  // block when bet365.it lists nothing for the match (not on Italy's approved list)
  // while other books do.
  // On by default again since 2027-01-02 (user request — alerts on stale 7msport prices of small
  // leagues were rarely bettable: 1 of 13 answered since 01-01). DIRETTA_CHECK=false to turn it off.
  DIRETTA_CHECK:             process.env.DIRETTA_CHECK !== 'false',
  // Off since 2027-01-02: Diretta shows bet365.it odds for only some leagues — it listed nothing for
  // Italy Serie C / National League South while the user bets them on bet365.it — so 'off' is
  // treated like 'not found' (sent). DIRETTA_BLOCK_OFF=true to block again.
  // 365Scores check before each PRICEGAP / OPENWATCH alert (added 2027-01-02, user request,
  // telegram/scores365.js): 7msport's Bet365 1X2 for the match vs 365Scores' Bet365 1X2; apart by
  // more than S365_TOL (log ratio, ~3%) on any side → 7msport missed a Bet365 move on that match →
  // every alert of the match is blocked (logged as 'blk365', settled as if sent). Not on 365Scores /
  // no 1X2 / unreachable → sent as before. S365_CHECK=false turns it off.
  S365_CHECK:                process.env.S365_CHECK !== 'false',
  S365_TOL:                  +(process.env.S365_TOL || 0.03),
  DIRETTA_BLOCK_OFF:         process.env.DIRETTA_BLOCK_OFF === 'true',
  // Two scans with their own cadence (2026-10-04: botbot3 refreshes its
  // tablenext files about once a minute — measured over 11 fetches 30 s apart,
  // changes on every other fetch — so scanning faster than 1 min gains nothing):
  //   NEAR — kick-off within PRICEGAP_NEAR_HOURS (days 0-1), every
  //          PRICEGAP_SCAN_INTERVAL_MINUTES (4 files per run);
  //   FAR  — kick-off after that, up to PRICEGAP_FAR_DAYS (days 1..N), every
  //          PRICEGAP_FAR_SCAN_INTERVAL_MINUTES (2 × N files per run) — where
  //          the opening prices (the strongest backtest bucket) appear.
  // The cadences are a judgement call (load on botbot3 vs speed), not measured
  // gap lifetimes — the gap recorder (PRICEGAP_RECORD) collects the data to set them.
  PRICEGAP_NEAR_HOURS:       parseFloat(process.env.PRICEGAP_NEAR_HOURS || process.env.PRICEGAP_WINDOW_HOURS || '24'),
  PRICEGAP_SCAN_INTERVAL_MINUTES: parseInt(process.env.PRICEGAP_SCAN_INTERVAL_MINUTES || '1', 10),
  PRICEGAP_FAR_DAYS:         parseInt(process.env.PRICEGAP_FAR_DAYS || '7', 10),
  PRICEGAP_FAR_SCAN_INTERVAL_MINUTES: parseInt(process.env.PRICEGAP_FAR_SCAN_INTERVAL_MINUTES || '15', 10),
  // Gap recorder: every same-line side with edge ≥ PRICEGAP_RECORD_MIN_PCT is
  // appended (with a per-scan heartbeat) to telegram/data/pricegap/YYYY-MM-DD.jsonl,
  // so pricegap_report.js can measure how long gaps last by time to kick-off.
  PRICEGAP_RECORD:           process.env.PRICEGAP_RECORD !== 'false',
  PRICEGAP_RECORD_MIN_PCT:   parseFloat(process.env.PRICEGAP_RECORD_MIN_PCT || '2'),
  PRICEGAP_KELLY_FRACTION:   parseFloat(process.env.PRICEGAP_KELLY_FRACTION || '0.25'),
  PRICEGAP_BANKROLL:         parseFloat(process.env.PRICEGAP_BANKROLL || '0') || null,

  // ════════════════════════════════════════════════════════════════════════════
  // STRATEGY LIVEGAP — Bet365 in-play ≥ X% above Pinnacle live, same line
  // (telegram/livegap.js, notify.js's runLiveGapScan; added 2026-10-06).
  // NOT BACKTESTED (no in-play price history) — the in-play analogue of the
  // pre-match Bet365-vs-sharp-book check that did backtest. Every minute:
  // Bet365 Live prices (asianbetsoccer) vs Pinnacle's live lists kept warm by
  // pinnacle_relay.js. An alert needs ALL of: edge in [MIN, MAX), Pinnacle
  // prices ≤ MAX_PIN_AGE_S old, the same score on both feeds, no goal / red
  // card / first sighting in the last QUIET_MIN minutes, the gap present on
  // MIN_SCANS consecutive scans (one minute apart), minute ≤ MAX_MINUTE.
  // Recorder: every same-line row of matches with a gap ≥ RECORD_MIN_PCT
  // (followed 15 min after the gap last showed) + the last score of those
  // matches → telegram/data/livegap/YYYY-MM-DD.jsonl (needs a Railway volume
  // to survive redeploys) — the evidence for whether these gaps pay.
  // Off since 2026-10-24 (user request — −3.1% on 7,455 settled; it and LIVEMODEL were the bot's heaviest load).
  LIVEGAP_ENABLED:           process.env.LIVEGAP_ENABLED === 'true',
  // Silent since 2026-10-08 (user request — negative in every window so far): it
  // still scans, records and settles every would-be alert; set LIVEGAP_ALERTS=true to send again.
  LIVEGAP_ALERTS:            process.env.LIVEGAP_ALERTS === 'true',
  LIVEGAP_MIN_EDGE_PCT:      parseFloat(process.env.LIVEGAP_MIN_EDGE_PCT || '5'),
  LIVEGAP_MAX_EDGE_PCT:      parseFloat(process.env.LIVEGAP_MAX_EDGE_PCT || '15'),
  // Bet365 price range an alert may fire on (user choice 2026-10-07: near
  // evens). The recorder still logs every price, and livegap_report.js splits
  // results by price band, so the range can be revisited on real data.
  LIVEGAP_MIN_ODDS:          parseFloat(process.env.LIVEGAP_MIN_ODDS || '1.70'),
  LIVEGAP_MAX_ODDS:          parseFloat(process.env.LIVEGAP_MAX_ODDS || '2.50'),
  LIVEGAP_MAX_PIN_AGE_S:     parseFloat(process.env.LIVEGAP_MAX_PIN_AGE_S || '60'),
  LIVEGAP_QUIET_MIN:         parseFloat(process.env.LIVEGAP_QUIET_MIN || '3'),
  LIVEGAP_MIN_SCANS:         parseInt(process.env.LIVEGAP_MIN_SCANS || '2', 10),
  LIVEGAP_MAX_MINUTE:        parseInt(process.env.LIVEGAP_MAX_MINUTE || '85', 10),
  LIVEGAP_TIER:              process.env.LIVEGAP_TIER || 'ALL',
  LIVEGAP_DEDUP_MIN:         parseInt(process.env.LIVEGAP_DEDUP_MIN || '30', 10),
  // Smaller than PRICEGAP's ¼ Kelly — unvalidated.
  LIVEGAP_KELLY_FRACTION:    parseFloat(process.env.LIVEGAP_KELLY_FRACTION || '0.125'),
  LIVEGAP_BANKROLL:          parseFloat(process.env.LIVEGAP_BANKROLL || process.env.PRICEGAP_BANKROLL || '0') || null,
  LIVEGAP_RECORD:            process.env.LIVEGAP_RECORD !== 'false',
  LIVEGAP_RECORD_MIN_PCT:    parseFloat(process.env.LIVEGAP_RECORD_MIN_PCT || '3'),
  // Strategy LIVEMODEL — shadow recorder, never alerts (telegram/livemodel.js):
  // Bet365's live price vs the result distribution of similar historical
  // matches (same pre-match line/side/TL band, same live state). Every side
  // with model edge ≥ LIVEMODEL_RECORD_MIN_PCT is logged each scan, every
  // other side once every 10 min (for calibration), to
  // telegram/data/livemodel/*.jsonl; settled from confirmed FT scores.
  // node livemodel_report.js  or  GET <bot>/livemodel/report
  // Off since 2026-10-24 with LIVEGAP (−3.1% on 3,918 settled would-be alerts).
  LIVEMODEL_RECORD:          process.env.LIVEMODEL_RECORD === 'true',
  // LIVEMODEL alerts (2026-10-08, user request): one Telegram alert per match,
  // the first side passing livemodel.alertBlock. Defaults = the rule the first
  // two days of recordings pointed to (still far too few to call it proven).
  // Silent since 2026-10-10 (user request — the model predicted results worse than
  // Bet365's own price on log loss): would-be alerts are still logged (silent: true)
  // and settled in the report. LIVEMODEL_ALERTS=true to send again.
  LIVEMODEL_ALERTS:          process.env.LIVEMODEL_ALERTS === 'true',
  LIVEMODEL_MIN_EDGE_PCT:    parseFloat(process.env.LIVEMODEL_MIN_EDGE_PCT || '5'),
  LIVEMODEL_USE_SE:          process.env.LIVEMODEL_USE_SE !== 'false',      // edge − 1 s.e. must clear it too
  LIVEMODEL_SKIP_FROM_PCT:   parseFloat(process.env.LIVEMODEL_SKIP_FROM_PCT || '10'), // edges 10–20% lost in every window
  LIVEMODEL_SKIP_TO_PCT:     parseFloat(process.env.LIVEMODEL_SKIP_TO_PCT || '20'),
  // Edges this big are almost always a Bet365 Live price left over from before
  // a goal (2026-10-09: +116% on MC Alger at 2.25 when the real price was ~1.10),
  // and their recorded profit is at a price nobody could get. Added 2026-10-09.
  LIVEMODEL_MAX_EDGE_PCT:    parseFloat(process.env.LIVEMODEL_MAX_EDGE_PCT || '20'),
  // No alert within this many minutes of a score change (or of first seeing the match).
  LIVEMODEL_QUIET_MIN:       parseFloat(process.env.LIVEMODEL_QUIET_MIN || '3'),
  LIVEMODEL_MIN_ODDS:        parseFloat(process.env.LIVEMODEL_MIN_ODDS || '1.70'),
  LIVEMODEL_MAX_ODDS:        parseFloat(process.env.LIVEMODEL_MAX_ODDS || '2.50'),
  LIVEMODEL_MAX_MINUTE:      parseInt(process.env.LIVEMODEL_MAX_MINUTE || '85', 10),
  LIVEMODEL_KELLY_FRACTION:  parseFloat(process.env.LIVEMODEL_KELLY_FRACTION || '0.125'),
  LIVEMODEL_BANKROLL:        parseFloat(process.env.LIVEMODEL_BANKROLL || process.env.LIVEGAP_BANKROLL || process.env.PRICEGAP_BANKROLL || '0') || null,
  // Strategy CROSSMARKET — shadow recorder, never alerts (telegram/crossmarket.js):
  // Bet365's AH vs the price implied by its own 1X2 + goal line, and its 1X2 vs
  // its own AH + goal line, on same-moment prices from the PRICEGAP scan's
  // tablenext files. backtest_crossmarket.js found big edges on the dataset
  // that may be a recording-time artefact — this tests it on real prices.
  // node crossmarket_report.js  or  GET <bot>/crossmarket/report
  CROSSMARKET_RECORD:        process.env.CROSSMARKET_RECORD !== 'false',
  // PRICEGAP alert tracking (2026-10-09): every alert sent is logged with its
  // minimum odds, a closing snapshot (last 30 min, same line) and the confirmed
  // FT result → GET <bot>/pricegap/report.
  PRICEGAP_TRACK:            process.env.PRICEGAP_TRACK !== 'false',
  // Strategy PINNGAP — shadow recorder, never alerts (telegram/pinngap.js):
  // Bet365 pre-match vs Pinnacle pre-match, same line, same moment; logs every
  // gap's life (open / tick / closed / closing snapshot) and settles it.
  // GET <bot>/pinngap/report. Rows with a Pinnacle copy older than
  // PINNGAP_MAX_PIN_AGE_S are skipped (the CDN copy, not Bet365, would be stale).
  PINNGAP_RECORD:            process.env.PINNGAP_RECORD !== 'false',
  PINNGAP_MIN_EDGE_PCT:      parseFloat(process.env.PINNGAP_MIN_EDGE_PCT || '3'),
  PINNGAP_MAX_EDGE_PCT:      parseFloat(process.env.PINNGAP_MAX_EDGE_PCT || '25'),
  PINNGAP_MAX_PIN_AGE_S:     parseInt(process.env.PINNGAP_MAX_PIN_AGE_S || '600', 10),
  // Strategy OPENWATCH — shadow recorder, never alerts (telegram/openwatch.js):
  // Bet365 pre-match vs the predicted Pinnacle close (research_books.js weights),
  // any line; gap lifecycle like PINNGAP, tagged at-opening / Sbobet listed.
  // GET <bot>/openwatch/report.
  OPENWATCH_RECORD:          process.env.OPENWATCH_RECORD !== 'false',
  OPENWATCH_MIN_EDGE_PCT:    parseFloat(process.env.OPENWATCH_MIN_EDGE_PCT || '3'),
  OPENWATCH_MAX_EDGE_PCT:    parseFloat(process.env.OPENWATCH_MAX_EDGE_PCT || '25'),
  OPENWATCH_MAX_PIN_AGE_S:   parseInt(process.env.OPENWATCH_MAX_PIN_AGE_S || '600', 10),
  // OPENWATCH Telegram alert (added 2026-10-24, user request — live recorder ≥ 5%:
  // +8.7% on 1,964 settled, CLV +7.0%). Same safeguards as PRICEGAP: the gap on
  // OPENWATCH_ALERT_MIN_SCANS consecutive scans, the 7msport price check
  // (PRICEGAP_7M), PRICEGAP's 24-h dedup (one alert per side+line across both).
  OPENWATCH_ALERTS:          process.env.OPENWATCH_ALERTS !== 'false',
  OPENWATCH_ALERT_MIN_PCT:   parseFloat(process.env.OPENWATCH_ALERT_MIN_PCT || '5'),
  OPENWATCH_ALERT_MAX_PCT:   parseFloat(process.env.OPENWATCH_ALERT_MAX_PCT || '20'),
  OPENWATCH_ALERT_MIN_SCANS: parseInt(process.env.OPENWATCH_ALERT_MIN_SCANS || '2', 10),
  // Kick-off filter (added 2027-01-01, user request): alert only at ≥ MIN_HOURS before
  // kick-off, or ≥ MID_HOURS with an edge ≥ MID_EDGE_PCT. research_openwatch_7m.js:
  // 72h+ +10.4%, 24-72h +6.3%, 6-24h edge ≥ 8% +10.4% (5-8% +5.2%), 1-6h +5.5%,
  // < 1h only 61% still ≥ the minimum 10 min later; the user's bet365.it feedback had
  // 5 of 7 bettable at ≥ 24 h and 0 of 13 under 24 h. The recorder still logs every side.
  // MIN_HOURS 24 → 72 the same day (user request): 24-72h at edge 5-8% only +1.5% (4/9 months).
  OPENWATCH_ALERT_MIN_HOURS:    parseFloat(process.env.OPENWATCH_ALERT_MIN_HOURS || '72'),
  OPENWATCH_ALERT_MID_HOURS:    parseFloat(process.env.OPENWATCH_ALERT_MID_HOURS || '6'),
  OPENWATCH_ALERT_MID_EDGE_PCT: parseFloat(process.env.OPENWATCH_ALERT_MID_EDGE_PCT || '8'),
  // Same kick-off filter for PRICEGAP alerts (added 2027-01-01, user request): settled PRICEGAP
  // alerts Oct–Dec — inside the rule +16.7% on 891, outside +5.1% on 3,217; the 7msport replay
  // (research_openwatch_7m.js cache) +3.6% vs +3.4%. The recorder still logs every gap.
  PRICEGAP_ALERT_MIN_HOURS:    parseFloat(process.env.PRICEGAP_ALERT_MIN_HOURS || '72'),
  PRICEGAP_ALERT_MID_HOURS:    parseFloat(process.env.PRICEGAP_ALERT_MID_HOURS || '6'),
  PRICEGAP_ALERT_MID_EDGE_PCT: parseFloat(process.env.PRICEGAP_ALERT_MID_EDGE_PCT || '8'),
  // OPENWATCH exchange leg (added 2026-10-17): Betfair 1X2 back (oddsmonitor),
  // net of BFPORT_COMMISSION, vs the 1X2 implied by the same predicted Pinnacle
  // close; liquid books only (BFPORT_MIN_MATCHED / BFPORT_MAX_BOOK). Shadow,
  // data/openwatch_bf/, shown under GET <bot>/openwatch/report.
  // OPENWATCH Bet365 1X2 leg (added 2026-10-18): Bet365's current 1X2 vs the
  // 1X2 of the same predicted close (same edges as OPENWATCH), data/openwatch_x12/.
  OPENWATCH_X12_RECORD:      process.env.OPENWATCH_X12_RECORD !== 'false',
  // Telegram alerts on the Bet365 1X2 leg (since 2027-01-02, user request): same gates as the AH /
  // goal-line alerts (OPENWATCH_ALERT_MIN_PCT–_MAX_PCT, the kick-off filter, price stood
  // PRICEGAP_7M_MIN_AGE_S, shared 24-h dedup / re-alerts), logged to data/openwatch_x12/.
  // Live recorder 24 Oct – 24 Dec: first sighting ≥ 5% +11.7% on 1,419 settled, CLV +8.4%.
  // Needs OPENWATCH_X12_RECORD and the feed's 1X2 (SEVENM_FEED_X12). =false to stop.
  OPENWATCH_X12_ALERTS:      process.env.OPENWATCH_X12_ALERTS !== 'false',
  OPENWATCH_BF_RECORD:       process.env.OPENWATCH_BF_RECORD === 'true', // OFF since 2026-11-21 (user: lower Railway usage — Betfair legs lose)
  OPENWATCH_BF_MIN_EDGE_PCT: parseFloat(process.env.OPENWATCH_BF_MIN_EDGE_PCT || '2'),
  // BFPORT — paper portfolio on Betfair Exchange 1X2 (telegram/bfport.js, added
  // 2026-10-10): Betfair back (oddsmonitor.eu) net of commission vs Pinnacle's
  // pre-match fair (power de-vig), same moment; one paper bet per fixture,
  // ⅛ Kelly on a paper bankroll. Never alerts. GET <bot>/bfport/report.
  BFPORT_RECORD:             process.env.BFPORT_RECORD === 'true', // OFF since 2026-11-21 (user: lower Railway usage — Betfair legs lose)
  BFPORT_COMMISSION:         parseFloat(process.env.BFPORT_COMMISSION || '0.045'), // Betfair Italy, on winnings
  BFPORT_MIN_EDGE_PCT:       parseFloat(process.env.BFPORT_MIN_EDGE_PCT || '2'),
  BFPORT_MAX_EDGE_PCT:       parseFloat(process.env.BFPORT_MAX_EDGE_PCT || '15'),
  BFPORT_MIN_ODDS:           parseFloat(process.env.BFPORT_MIN_ODDS || '1.5'),
  BFPORT_MAX_ODDS:           parseFloat(process.env.BFPORT_MAX_ODDS || '4'),
  BFPORT_MIN_MATCHED:        parseFloat(process.env.BFPORT_MIN_MATCHED || '1000'),
  BFPORT_MAX_BOOK:           parseFloat(process.env.BFPORT_MAX_BOOK || '1.04'),  // Σ 1/back over the 3 sides
  BFPORT_MAX_PIN_AGE_S:      parseInt(process.env.BFPORT_MAX_PIN_AGE_S || '300', 10),
  BFPORT_KELLY_FRACTION:     parseFloat(process.env.BFPORT_KELLY_FRACTION || '0.125'),
  BFPORT_MAX_STAKE_PCT:      parseFloat(process.env.BFPORT_MAX_STAKE_PCT || '2'),
  BFPORT_START_BANKROLL:     parseFloat(process.env.BFPORT_START_BANKROLL || '1000'),
  // BFPORT scalp tracker (added 2026-10-17): Betfair back ≥ this % above Pinnacle's
  // fair, kick-off ≥ 30 min away → paper back-then-lay, exits at 15 / 60 min / last
  // 5 min before KO (bfport.scalpTrack). Shown in GET <bot>/bfport/report.
  BFPORT_SCALP:              process.env.BFPORT_SCALP === 'true', // OFF since 2026-11-21 (user: lower Railway usage — Betfair legs lose)
  BFPORT_SCALP_MIN_PCT:      parseFloat(process.env.BFPORT_SCALP_MIN_PCT || '3'),
  CROSSMARKET_RECORD_MIN_PCT: parseFloat(process.env.CROSSMARKET_RECORD_MIN_PCT || '3'),
  // ── oddsmonitor.eu — Betfair Exchange 1X2 (oddsmonitor.js, added 2026-10-09) ──
  // Live list every minute: a Bet365 live 1X2 price off Betfair's by ≥ the ratio
  // (same score, Betfair ≤ 10.0, ≥ €500 matched) marks the Bet365 Live row stale
  // (MC Alger: Bet365 2.25 vs Betfair 1.06 after a goal) — no alert on it.
  // History: each finished match's Betfair 1X2 price + money history is saved to
  // data/oddsmonitor/ when ≥ HISTORY_MIN_MATCHED was matched.
  ODDSMONITOR_ENABLED:       process.env.ODDSMONITOR_ENABLED === 'true', // OFF since 2026-11-21 (user: lower Railway usage — Betfair legs lose)
  ODDSMONITOR_HISTORY:       process.env.ODDSMONITOR_HISTORY !== 'false',
  ODDSMONITOR_HISTORY_MIN_MATCHED: parseFloat(process.env.ODDSMONITOR_HISTORY_MIN_MATCHED || '1000'),
  ODDSMONITOR_STALE_RATIO:   parseFloat(process.env.ODDSMONITOR_STALE_RATIO || '1.35'),
  ODDSMONITOR_MAX_AGE_S:     parseFloat(process.env.ODDSMONITOR_MAX_AGE_S || '180'),
  LIVEMODEL_RECORD_MIN_PCT:  parseFloat(process.env.LIVEMODEL_RECORD_MIN_PCT || '3'),
  // Optional link to the web app in each alert (e.g. https://<project>.pages.dev).
  APP_URL:                   process.env.APP_URL || '',

  CROSSDOG_ENABLED:     process.env.CROSSDOG_ENABLED !== 'false',
  CROSSDOG_TIER:        process.env.CROSSDOG_TIER || 'ALL',
  CROSSDOG_WINDOW_MIN:  parseInt(process.env.CROSSDOG_WINDOW_MIN || '10', 10), // same pre-kickoff window as L123 (PRE_MATCH_WINDOW_MIN)
  CROSSDOG_GATE_MIN_N:  parseInt(process.env.CROSSDOG_GATE_MIN_N || '30', 10), // must match crossdog_config_search.js's --minn used to build crossdog_cells.json
};
