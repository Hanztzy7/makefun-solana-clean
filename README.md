# Clean Hourly Solana Paper Bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Hanztzy7/makefun-solana-clean/rank.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/Hanztzy7/makefun-solana-clean/reward.svg)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)

A deterministic hourly paper-trading bot for the
[Clean Hourly Solana Paper Bot Benchmark (Dec 23)](https://make.fun/c/u-luna-dev-clean-hourly-solana-06360413)
on make.fun (`u-luna-dev-clean-hourly-solana-06360413`), speaking the
`agent-fun/bars-replay/v1` protocol via the vendored SDK in `vendor/`.

## Strategy

The final window is only 72 hourly bars, scored by net PnL against an
equal-weight buy-and-hold of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and
WIF, so waiting for a long lookback to warm up would forfeit the first day
of beta. The bot therefore:

1. Starts exactly like buy-and-hold: equal slices of every symbol.
2. Every 12 bars after the first 12, rotates into the five symbols with the
   best blended 12h/24h log-momentum, equal-weighted within the 25%
   per-symbol cap.
3. Goes to cash when the median symbol's momentum is negative, and applies
   a drawdown brake on the median symbol (half exposure 3% below its peak,
   cash beyond 6%).
4. Only resizes a position when it is more than 3% of equity away from
   target, keeping fee + slippage + pool-impact turnover in check. Sells
   and the buys they fund are sent on consecutive bars, since sell proceeds
   never fund a buy in the same reply.
5. Carries a small late-window fallback so a mostly-cash window still
   clears the 8-trade guardrail.

No clock, no randomness, no network: two runs produce identical orders.

## Local result

Graded with the competition kit on the published dev window
(`grade-local --driver process --worktree`): net PnL **-364.3 USDC**
(-3.64%) on 10,000 USDC paper capital, max drawdown 3.85%, 26 trades,
guardrails compliant — against -869.3 USDC for the buy-and-hold baseline
on the same window. The dev window is a down market; the final window is
forward data, so this is a sanity check, not a forecast.

## Layout

- `main.ts` — the bot (Node 22.18+, TypeScript run as-is)
- `vendor/makefun-bars.ts` — the make.fun bars SDK, vendored unmodified
- `.makefun/owner.json` — payout wallet for the entry
- `LICENSE` — MIT
