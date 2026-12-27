# Hourly Solana Trading Bot Sprint (Dec 26) — "tide gauge"

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/JaMorantGoat/hourly-solana-trading-dec26/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/JaMorantGoat/hourly-solana-trading-dec26/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Entry for the make.fun bounty
[Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
(slug `u-anhtan7d123-hourly-solana-trading-bb48c7e2`).

TypeScript bot for the house `solana-bars-1h` / `agent-fun/bars-replay/v1`
replay: hourly bars across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, long-only, ranked by Net PnL on the final 72-hour forward window,
with a prize only for beating the equal-weight buy-and-hold baseline
(guardrails: at least 8 trades, max drawdown at most 25%).

## Strategy

See the header of `main.ts` for the full rules. In short:

1. **Opening sleeve.** 45% of equity into the whole universe on the first
   tradable bar, tilted to SOL/WETH/JITOSOL — participate in a rising
   window without being buy-and-hold. With a warm-up of 13+ bars the bot
   skips the sleeve and rotates straight to its signal target.
2. **Patient 12-bar rotation.** Volatility-adjusted 6/12/24-bar momentum
   (EMA(12) distance as a small tie-breaker) ranks the universe; the
   top 4, plus any held name still in the top 6, are held with
   defensive-tilted inverse-volatility weights capped at 24.5% per
   name. No-trade bands are asymmetric: 6% of equity to add (slow to
   re-risk), only 3% to trim (fast to de-risk).
3. **Tide-gauge exposure.** Exposure is a clipped linear function of
   the median 12-bar return and breadth, de-risking about three times
   as fast as it re-risks (18% floor, 98% cap). A severe confirmed
   downtrend (median 12-bar return below -1.75%) retreats to the two
   strongest defensive names at 25% exposure.
4. **Rare brakes.** A median 6-bar crash below -3% cuts every position
   to 60% of its size between rotations; a 10% portfolio drawdown
   scales rotation exposure by 0.6. Non-positive closes are skipped so
   a bad pool print cannot poison the volatility/momentum math, and a
   rotation with no priced symbols holds instead of liquidating into
   a data gap.

Everything is deterministic: no clock, environment or randomness,
stable tie-breaking, sorted order emission — two runs give
byte-identical action logs.

## Layout

- `main.ts` — the bot (entrypoint; runs as `node main.ts`, Node >= 22.18).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim.
- `.makefun/owner.json` — wallet claim file for the GitHub entry route.
- `LICENSE` — MIT.

## Local testing

Graded locally with the official kit CLI (`grade-local`, process
driver) on the published 136-bar dev window, and checked with an
independent simulator (next-open fills, 15 bps cost per side;
calibrated to the grader: same 45 trades and near-identical
PnL/drawdown on the first version) over 22 rolling 72-hour windows of
the dev data and its sign-flipped mirror. The dev window is a broad
downtrend (buy-and-hold -869.34 USDC by the same grader), so
parameters were chosen for balance across the real and mirrored
windows — margin over buy-and-hold in both directions — rather than
for the dev score alone; neighbouring parameter values were checked
to behave similarly, so the design does not sit on a tuned cliff.

Iteration log (grade-local, dev window): first version net PnL
-489.62 USDC, max drawdown 5.53%, 45 trades → asymmetric 6%/3% bands
and severe-retreat threshold -1.75%: -216.50, 3.67%, 39 trades →
tide-gauge base 0.62 / down slope 15: -183.99, 2.91%, 40 trades →
opening sleeve 45%, EMA weight 0.10, crash brake cut to 60%:
-154.13, 2.91%, 40 trades. In the simulator the final parameters beat
buy-and-hold in 27 of 44 rolling/mirrored 72-hour windows with a
median margin of about +175 USDC.
